import { Framework } from '@midwayjs/bullmq';
import {
  App,
  Config,
  ILogger,
  Inject,
  Logger,
  Provide,
  Scope,
  ScopeEnum,
} from '@midwayjs/core';
import { Application } from '@midwayjs/koa';
import * as fs from 'fs/promises';
import * as path from 'path';
import type { Job, Streamer } from '../entity';
import {
  JOB_STATUS,
  Platform,
  PlatformError,
  StreamStatus,
} from '../interface';
import { BilibiliSubmissionService } from './bilibili-submission.service';
import { BilibiliSubmissionRhythmService } from './bilibili-submission-rhythm.service';
import { DanmakuManager } from './danmaku.service';
import { JobService } from './job.service';
import { LiveSessionService } from './live-session.service';
import { PlatformService } from './platform.service';
import {
  Recording,
  RecordingEndEvent,
  RecordingInputOptions,
  RecordingResumeState,
} from './recording';
import { StreamerService } from './streamer.service';
import { TranscriptSchedulerService } from './transcript-scheduler.service';
import {
  normalizeAutoDeleteSettings,
  resolveRecordingQuality,
  resolveVideoSegmentSeconds,
} from '../utils/record-settings';
import {
  sanitizeStreamUrl,
  sanitizeUrlQueriesInText,
} from '../utils/sensitive-url';
import {
  probeMediaFile,
  salvageCorruptMatroskaSegment,
} from '../utils/media-probe';
import {
  formatUtcCanonicalSegmentFilename,
  isGenerationSegmentFilename,
  parseVideoSegmentTimestamp,
} from '../utils/video-segment-time';

type RecordingStartResult =
  | { kind: 'started'; jobId: string }
  | { kind: 'busy'; jobId?: string; recordingId?: string }
  | { kind: 'offline'; status: StreamStatus }
  | { kind: 'missing' }
  | { kind: 'disabled' };

/**
 * 录制管理器（单例）
 */
@Provide()
@Scope(ScopeEnum.Singleton)
export class RecorderManager {
  @App()
  app: Application;

  @Config('streamerhelper.appRole')
  private appRole: 'backend' | 'media-worker';

  @Config('streamerhelper.recorder')
  private recorderConfig: {
    segmentDuration?: number;
    heartbeatInterval: number;
    heartbeatTimeout: number;
    maxRecordingTime: number;
  };

  @Inject()
  jobService: JobService;

  @Inject()
  danmakuManager: DanmakuManager;

  @Inject()
  streamerService: StreamerService;

  @Inject()
  submissionService: BilibiliSubmissionService;

  @Inject()
  rhythmService: BilibiliSubmissionRhythmService;

  @Inject()
  platformService: PlatformService;

  @Inject()
  bullFramework: Framework;

  @Inject()
  transcriptScheduler: TranscriptSchedulerService;

  @Inject()
  liveSessionService?: LiveSessionService;

  @Logger()
  private logger: ILogger;

  @Logger('ffmpegExitLogger')
  private ffmpegExitLogger: ILogger;

  private recordings = new Map<string, Recording>();
  private readonly starting = new Set<string>();

  private getRecordingKey(platform: Platform, streamerId: string): string {
    return `recording:${platform}:${streamerId}`;
  }

  /**
   * 轮询、手动启动和重试共用入口。先同步占位，再异步探测、建任务。
   */
  async startIfLive(
    platform: Platform,
    streamerId: string,
    options: {
      streamer?: Pick<Streamer, 'name' | 'roomId' | 'recordSettings'>;
      retry?: Pick<Job, 'streamerName' | 'roomId'>;
    } = {}
  ): Promise<RecordingStartResult> {
    if (this.appRole === 'media-worker') return { kind: 'disabled' };
    const key = this.getRecordingKey(platform, streamerId);
    const owner = this.recordings.get(key);
    if (owner) {
      return {
        kind: 'busy',
        jobId: owner.jobId,
        recordingId: owner.getStatus() === 'recording' ? owner.id : undefined,
      };
    }
    if (this.starting.has(key)) return { kind: 'busy' };

    this.starting.add(key);
    try {
      const active = await this.jobService.findActiveJobForStreamer(
        streamerId,
        platform
      );

      // 优先处理进程重启保留的可续接 RECORDING 任务
      if (
        active &&
        active.status === JOB_STATUS.RECORDING &&
        active.metadata?.interruptedByStartupAt
      ) {
        const resumeOutcome = await this.tryResumeOrSettleStartupJob(
          active,
          platform,
          streamerId,
          options
        );
        if (resumeOutcome.handled) {
          return resumeOutcome.result;
        }
      } else if (
        active &&
        !(await this.jobService.reclaimOrphanedRecording(
          active,
          this.recorderConfig.heartbeatTimeout * 1000
        ))
      ) {
        return { kind: 'busy', jobId: active.jobId };
      }

      const status = await this.platformService.checkLiveStatus(
        platform,
        streamerId
      );
      if (!status.isLive) {
        await this.compensatePendingAutoSubmissionIfOffline(
          platform,
          streamerId
        ).catch(() => undefined);
        return { kind: 'offline', status };
      }
      const streamer =
        options.streamer ??
        (await this.streamerService.findByStreamerId(streamerId));
      if (!streamer && !options.retry) return { kind: 'missing' };

      const requestedQuality = resolveRecordingQuality(
        streamer?.recordSettings?.quality
      );
      const resolved = await this.platformService.resolveStream(
        platform,
        streamerId,
        requestedQuality
      );
      const roomId = options.retry?.roomId ?? streamer?.roomId;
      const streamUrl = sanitizeStreamUrl(resolved.url);
      const segmentTime = resolveVideoSegmentSeconds(
        this.recorderConfig?.segmentDuration
      );
      const quality = {
        requestedQuality,
        effectiveQuality: resolved.effectiveQuality,
        qualityApplied: resolved.qualityApplied,
        qualityNote: resolved.note,
      };
      const job = await this.jobService.create(
        {
          streamerId,
          streamerName:
            options.retry?.streamerName ?? streamer?.name ?? streamerId,
          roomName: status.title,
          roomId,
          platform,
          streamUrl,
          danmakuUrl: '',
          status: JOB_STATUS.PENDING,
          metadata: {
            stream_url: streamUrl,
            danmaku_url: '',
            platformSessionKey: status.platformSessionKey,
            platformLiveStartedAtMs: status.startTime,
            videoSegmentTargetMs: segmentTime * 1000,
            ...quality,
            autoDelete: normalizeAutoDeleteSettings(
              streamer?.recordSettings?.autoDelete
            ),
          },
        },
        {
          platformSessionKey: status.platformSessionKey,
          platformLiveStartedAtMs: status.startTime,
        }
      );

      try {
        await this.startRecording(platform, streamerId, {
          id: job.id,
          jobId: job.jobId,
          platform,
          streamerId,
          streamUrl: resolved.url,
          streamHeaders: resolved.headers,
          danmakuUrl: '',
          roomId,
          outputDir: path.join(process.cwd(), 'temp', job.id),
          segmentTime,
          detectHighlights: streamer?.recordSettings?.detectHighlights === true,
          ...quality,
        });
      } catch (error) {
        const message = sanitizeUrlQueriesInText(
          error instanceof Error ? error.message : String(error)
        );
        await this.jobService.updateStatus(job.id, JOB_STATUS.FAILED, message);
        throw error;
      }
      return { kind: 'started', jobId: job.jobId };
    } finally {
      this.starting.delete(key);
    }
  }

  private async startRecording(
    platform: Platform,
    streamerId: string,
    options: RecordingInputOptions
  ): Promise<Recording> {
    const key = this.getRecordingKey(platform, streamerId);

    if (this.recordings.has(key)) {
      throw new Error(`Recording already exists for ${platform}:${streamerId}`);
    }

    this.logger.info('Starting recording', {
      id: options.id,
      jobId: options.jobId,
      platform,
      streamerId,
    });

    const recording = new Recording({
      ...options,
      resolveDanmakuUrl:
        options.resolveDanmakuUrl ??
        (typeof this.platformService?.getDanmakuUrl === 'function'
          ? () => this.platformService.getDanmakuUrl(platform, streamerId)
          : undefined),
      services: {
        jobService: this.jobService,
        danmakuManager: this.danmakuManager,
        bullFramework: this.bullFramework,
        app: this.app,
        transcriptScheduler: this.transcriptScheduler,
      },
      logger: this.logger,
      ffmpegFailureLogger: this.ffmpegExitLogger,
      recordingConfig: {
        heartbeatInterval: this.recorderConfig.heartbeatInterval * 1000,
        heartbeatTimeout: this.recorderConfig.heartbeatTimeout * 1000,
        maxRecordingTime: this.recorderConfig.maxRecordingTime * 1000,
      },
      refreshStream: async () =>
        await this.platformService.resolveStream(
          platform,
          streamerId,
          options.requestedQuality
        ),
      checkLiveStatus: async () =>
        await this.platformService.checkLiveStatus(platform, streamerId),
    });

    this.recordings.set(key, recording);

    recording.onceEnd(async (data: RecordingEndEvent) => {
      this.logger.info('Recording ended', {
        id: recording.id,
        platform,
        streamerId,
        reason: data.reason,
        error: data.error,
        videoSegments: data.videoSegments,
        danmakuSegments: data.danmakuSegments,
      });

      if (this.recordings.get(key) === recording) {
        this.recordings.delete(key);
      }

      await this.triggerAutoSubmission(options, data);
      await this.scheduleStorageDeletion(options.id, options.jobId);
    });

    void recording.start();

    try {
      await recording.waitUntilStarted();
    } catch (error) {
      if (this.recordings.get(key) === recording) {
        this.recordings.delete(key);
      }
      throw error;
    }

    this.logger.info('Recording started', {
      id: options.id,
      platform,
      streamerId,
      activeRecordings: this.recordings.size,
    });

    return recording;
  }

  async stopRecording(platform: Platform, streamerId: string): Promise<void> {
    const key = this.getRecordingKey(platform, streamerId);
    const recording = this.recordings.get(key);

    if (!recording) {
      this.logger.warn('Recording not found', { platform, streamerId });
      return;
    }

    this.logger.info('Stopping recording', {
      id: recording.id,
      platform,
      streamerId,
    });

    await this.jobService.updateStatus(recording.id, JOB_STATUS.STOPPING);
    if (typeof (recording as any).requestStop === 'function') {
      (recording as any).requestStop();
    }

    this.logger.info('Recording stop requested', {
      id: recording.id,
      platform,
      streamerId,
    });
  }

  getRecording(platform: Platform, streamerId: string): Recording | undefined {
    const key = this.getRecordingKey(platform, streamerId);
    return this.recordings.get(key);
  }

  isRecording(platform: Platform, streamerId: string): boolean {
    const key = this.getRecordingKey(platform, streamerId);
    return this.recordings.has(key);
  }

  getActiveRecordings(): Recording[] {
    return Array.from(this.recordings.values());
  }

  getActiveCount(): number {
    return this.recordings.size;
  }

  getActiveRecordingsInfo(): Array<ReturnType<Recording['getInfo']>> {
    return Array.from(this.recordings.values()).map(r => r.getInfo());
  }

  /**
   * 进程优雅停机时挂起所有在录任务：停止子进程并冲刷检查点，保持数据库 RECORDING 状态以便新进程续接。
   */
  async suspendAllForShutdown(timeoutMs = 6000): Promise<void> {
    if (this.recordings.size === 0) {
      return;
    }
    this.logger.info('Suspending active recordings for process shutdown', {
      count: this.recordings.size,
      timeoutMs,
    });
    const entries = Array.from(this.recordings.entries());
    const settledKeys = new Set<string>();
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.allSettled(
        entries.map(async ([key, rec]) => {
          if (typeof (rec as any).suspendForShutdown !== 'function') {
            settledKeys.add(key);
            return;
          }
          await (rec as any).suspendForShutdown();
          settledKeys.add(key);
        })
      ),
      new Promise<void>(resolve => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });

    for (const key of settledKeys) {
      this.recordings.delete(key);
    }
  }

  /**
   * 崩溃/重启后统一对账旧 CSV、磁盘遗留分片与已上传记录（不依赖额外时间轴表）：
   * - 补救并入队尚未归档/尚未上传的封口分片；
   * - 通过持久化 archivedSegmentMap + 规范 _NNNNNN 序号保证重复恢复幂等；
   * - 将不可恢复坏片移至 quarantine/<jobId> 并返回未解决缺失标记以阻止伪造完整结算。
   */
  private async reconcileStartupDiskSegments(
    active: Job,
    videoDir: string
  ): Promise<{
    maxGeneration: number;
    archivedSegmentMap: Record<string, string>;
    segmentDurationsMs: Record<string, number>;
    expectedVideoKeys: string[];
    nextSegmentIndex: number;
    mediaEndUs: number;
    newlyEnqueuedCount: number;
    hasUnresolvedLocalSegments: boolean;
  }> {
    const uploadedVideoKeys = (active.metadata?.uploadedSegments || []).filter(
      (k: string) => typeof k === 'string' && k.includes('/video/')
    );
    const uploadedSet = new Set<string>(uploadedVideoKeys);
    const cp = active.metadata?.restartCheckpoint || {};
    const archivedMap: Record<string, string> = {
      ...(active.metadata?.archivedSegmentMap || {}),
      ...(cp.archivedSegmentMap || {}),
    };
    const segmentDurationsMs: Record<string, number> = {
      ...(active.metadata?.segmentDurationsMs || {}),
    };

    const existingKeyBySegIdx = new Map<number, string>();
    let maxParsedSegIdx = -1;
    for (const s3Key of [
      ...uploadedSet,
      ...Object.values(archivedMap).filter(
        k => typeof k === 'string' && k.includes('/video/')
      ),
    ]) {
      const base = path.posix.basename(s3Key);
      const seqMatch = base.match(/^segment_\d{8}_\d{6}_(\d{6})\.mkv$/);
      if (seqMatch) {
        const idx = Number(seqMatch[1]);
        if (Number.isFinite(idx)) {
          if (!existingKeyBySegIdx.has(idx)) {
            existingKeyBySegIdx.set(idx, s3Key);
          }
          if (idx > maxParsedSegIdx) {
            maxParsedSegIdx = idx;
          }
        }
      } else if (base && !archivedMap[base]) {
        archivedMap[base] = s3Key;
      }
    }

    const expectedKeySet = new Set<string>([
      ...uploadedSet,
      ...Object.values(archivedMap).filter(
        k => typeof k === 'string' && k.includes('/video/')
      ),
    ]);

    const recordedDurationSumMs = Object.values(segmentDurationsMs).reduce(
      (sum, v) => sum + (Number.isFinite(v) && v > 0 ? v : 0),
      0
    );

    let nextSegmentIndex = Math.max(
      maxParsedSegIdx + 1,
      Number(active.segmentCount || 0),
      expectedKeySet.size,
      Number(cp.nextSegmentIndex || 0)
    );
    let mediaEndUs = Math.max(
      recordedDurationSumMs * 1000,
      Number(active.duration || 0) * 1000,
      Number(cp.mediaEndUs || 0)
    );

    let maxGeneration = Math.max(0, Number(cp.listGeneration || 0));
    let newlyEnqueuedCount = 0;
    let hasUnresolvedLocalSegments = false;

    let entries: string[] = [];
    try {
      entries = await fs.readdir(videoDir);
    } catch {
      const missingUploaded = [...expectedKeySet].some(k => !uploadedSet.has(k));
      const expectedTotal = Math.max(
        Number(active.metadata?.totalSegments || 0),
        Number(active.segmentCount || 0)
      );
      if (missingUploaded || uploadedSet.size < expectedTotal) {
        hasUnresolvedLocalSegments = true;
      }
      return {
        maxGeneration,
        archivedSegmentMap: archivedMap,
        segmentDurationsMs,
        expectedVideoKeys: Array.from(expectedKeySet),
        nextSegmentIndex,
        mediaEndUs,
        newlyEnqueuedCount: 0,
        hasUnresolvedLocalSegments,
      };
    }

    const csvFiles: Array<{ genOrder: number; name: string }> = [];
    const mkvFilesOnDisk = new Set<string>();

    for (const entry of entries) {
      const listMatch = entry.match(/^list(?:-(\d+))?\.csv$/);
      if (listMatch) {
        const genOrder = listMatch[1] ? Number(listMatch[1]) : 0;
        const gen = genOrder + 1;
        if (Number.isFinite(gen) && gen > maxGeneration) {
          maxGeneration = gen;
        }
        csvFiles.push({ genOrder, name: entry });
      } else if (entry.endsWith('.mkv') && !entry.endsWith('.salvaged.mkv')) {
        mkvFilesOnDisk.add(entry);
        const segMatch = entry.match(/^segment_g(\d+)_(\d+)\.mkv$/);
        if (segMatch) {
          const gen = Number(segMatch[1]);
          if (Number.isFinite(gen) && gen > maxGeneration) {
            maxGeneration = gen;
          }
        }
      }
    }

    csvFiles.sort((a, b) => a.genOrder - b.genOrder);
    const csvRows: Array<{ filename: string; durationSec: number }> = [];
    const csvListedNames = new Set<string>();

    for (const csv of csvFiles) {
      const content = await fs
        .readFile(path.join(videoDir, csv.name), 'utf8')
        .catch(() => '');
      for (const rawLine of content.split(/\r?\n/)) {
        const trimmed = rawLine.trim();
        if (!trimmed) continue;
        const parts = trimmed.split(',');
        if (parts.length < 3) continue;
        const filename = parts[0]?.trim();
        const startSec = Number(parts[1]);
        const endSec = Number(parts[2]);
        const durationSec = endSec - startSec;
        if (
          filename &&
          filename.endsWith('.mkv') &&
          Number.isFinite(durationSec) &&
          durationSec > 0 &&
          !csvListedNames.has(filename)
        ) {
          csvListedNames.add(filename);
          csvRows.push({ filename, durationSec });
        }
      }
    }

    const uploadQueue = this.bullFramework?.getQueue?.('upload');
    const enqueuedKeysThisPass = new Set<string>();

    const archiveOrRequeueLocalFile = async (
      filename: string,
      hintDurationSec: number,
      isCsvClosed: boolean,
      deterministicCsvIndex?: number
    ) => {
      if (
        !archivedMap[filename] &&
        deterministicCsvIndex !== undefined &&
        existingKeyBySegIdx.has(deterministicCsvIndex)
      ) {
        archivedMap[filename] = existingKeyBySegIdx.get(deterministicCsvIndex)!;
      }
      const existingKey = archivedMap[filename];
      if (existingKey && uploadedSet.has(existingKey)) {
        expectedKeySet.add(existingKey);
        return;
      }

      const localPath = path.join(videoDir, filename);
      let st = await fs.stat(localPath).catch(() => null);
      if (!st || st.size <= 0) {
        if (st && st.size === 0 && !isCsvClosed) {
          await fs.unlink(localPath).catch(() => undefined);
          return;
        }
        if (isCsvClosed || existingKey) {
          hasUnresolvedLocalSegments = true;
        }
        return;
      }

      let effectiveDurationSec = hintDurationSec;
      const probe = await probeMediaFile(localPath);
      if (
        probe.status === 'probe_unavailable' &&
        !probe.error?.startsWith('ENOENT:')
      ) {
        hasUnresolvedLocalSegments = true;
        return;
      }
      if (probe.status === 'corrupt') {
        const salvagedPath = `${localPath}.salvaged.mkv`;
        const salvage = await salvageCorruptMatroskaSegment(
          localPath,
          salvagedPath
        );
        if (salvage.salvaged && salvage.probe?.durationMs) {
          await fs.rename(salvagedPath, localPath);
          st = await fs.stat(localPath);
          effectiveDurationSec = salvage.probe.durationMs / 1000;
        } else {
          const quarantineDir = path.join(
            process.cwd(),
            'quarantine',
            active.id
          );
          await fs.mkdir(quarantineDir, { recursive: true });
          await fs.rename(localPath, path.join(quarantineDir, filename));
          if (isCsvClosed) {
            hasUnresolvedLocalSegments = true;
          }
          return;
        }
      } else if (
        (!Number.isFinite(effectiveDurationSec) || effectiveDurationSec <= 0) &&
        probe.durationMs
      ) {
        effectiveDurationSec = probe.durationMs / 1000;
      }

      if (!Number.isFinite(effectiveDurationSec) || effectiveDurationSec <= 0) {
        effectiveDurationSec = 1;
      }

      const durationMs = Math.max(1, Math.round(effectiveDurationSec * 1000));
      let s3Key = existingKey;
      const startTimeOffsetMs = Math.round(mediaEndUs / 1000);

      if (!s3Key) {
        const segIdx = nextSegmentIndex++;
        mediaEndUs += durationMs * 1000;
        const parsedTs = parseVideoSegmentTimestamp(filename);
        const ts =
          parsedTs ??
          (st.birthtimeMs > 0
            ? Math.round(st.birthtimeMs)
            : Math.max(0, Math.round(st.mtimeMs - durationMs)));
        const archiveFilename = isGenerationSegmentFilename(filename)
          ? formatUtcCanonicalSegmentFilename(ts, segIdx)
          : filename;
        s3Key = `raw/${active.id}/video/${archiveFilename}`;
        archivedMap[filename] = s3Key;
      }

      expectedKeySet.add(s3Key);
      if (!segmentDurationsMs[s3Key]) {
        segmentDurationsMs[s3Key] = durationMs;
      }

      if (!existingKey) {
        await this.jobService
          .addSegment?.(active.id, durationMs)
          ?.catch?.(() => undefined);
      }

      if (uploadQueue) {
        await uploadQueue.addJobToQueue(
          {
            id: active.id,
            s3Key,
            localPath,
            contentType: 'video/x-matroska',
            startTimeOffsetMs,
            durationMs,
          },
          { attempts: 2 }
        );
        enqueuedKeysThisPass.add(s3Key);
        newlyEnqueuedCount += 1;
      } else {
        hasUnresolvedLocalSegments = true;
      }
    };

    for (let csvIdx = 0; csvIdx < csvRows.length; csvIdx++) {
      const row = csvRows[csvIdx];
      await archiveOrRequeueLocalFile(
        row.filename,
        row.durationSec,
        true,
        csvIdx
      );
    }

    for (const diskFile of Array.from(mkvFilesOnDisk).sort()) {
      if (csvListedNames.has(diskFile)) continue;
      await archiveOrRequeueLocalFile(diskFile, 0, false);
    }

    for (const key of expectedKeySet) {
      if (!uploadedSet.has(key) && !enqueuedKeysThisPass.has(key)) {
        hasUnresolvedLocalSegments = true;
      }
    }

    if (
      Object.keys(archivedMap).length > 0 ||
      Object.keys(segmentDurationsMs).length > 0
    ) {
      await this.jobService
        .updateMetadata(active.id, {
          archivedSegmentMap: archivedMap,
          segmentDurationsMs,
          totalSegments: Math.max(
            Number(active.metadata?.totalSegments || 0),
            expectedKeySet.size
          ),
        })
        .catch(() => undefined);
    }

    return {
      maxGeneration,
      archivedSegmentMap: archivedMap,
      segmentDurationsMs,
      expectedVideoKeys: Array.from(expectedKeySet),
      nextSegmentIndex,
      mediaEndUs,
      newlyEnqueuedCount,
      hasUnresolvedLocalSegments,
    };
  }

  private async settleInterruptedOfflineJob(active: Job): Promise<void> {
    const outputDir = path.join(process.cwd(), 'temp', active.id);
    const videoDir = path.join(outputDir, 'video');
    const reconciled = await this.reconcileStartupDiskSegments(
      active,
      videoDir
    );

    let refreshedJob: Job | null = active;
    if (reconciled.newlyEnqueuedCount > 0) {
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        refreshedJob =
          (await this.jobService.findById(active.id)) ?? refreshedJob;
        const uploadedNow = new Set(
          (refreshedJob?.metadata?.uploadedSegments || []).filter(
            (k: string) => typeof k === 'string' && k.includes('/video/')
          )
        );
        const failedNow = refreshedJob?.metadata?.failedVideoSegments || [];
        const allCovered = reconciled.expectedVideoKeys.every(k =>
          uploadedNow.has(k)
        );
        if (allCovered || failedNow.length > 0) {
          break;
        }
        await new Promise(r => setTimeout(r, 250));
      }
    } else {
      refreshedJob = (await this.jobService.findById(active.id)) ?? active;
    }

    const uploadedVideo = (
      refreshedJob?.metadata?.uploadedSegments || []
    ).filter((k: string) => typeof k === 'string' && k.includes('/video/'));
    const uploadedSet = new Set<string>(uploadedVideo);
    const failedVideo = refreshedJob?.metadata?.failedVideoSegments || [];
    const expectedKeys = new Set<string>(reconciled.expectedVideoKeys);
    const expectedCount = Math.max(
      expectedKeys.size,
      Number(refreshedJob?.metadata?.totalSegments || 0),
      Number(refreshedJob?.segmentCount || 0)
    );

    const isComplete =
      expectedKeys.size > 0 &&
      uploadedSet.size >= expectedCount &&
      !reconciled.hasUnresolvedLocalSegments &&
      failedVideo.length === 0 &&
      [...expectedKeys].every(key => uploadedSet.has(key));

    await this.jobService.updateMetadata(active.id, {
      interruptedByStartupAt: null,
      restartCheckpoint: null,
      archivedSegmentMap: reconciled.archivedSegmentMap,
      segmentDurationsMs: reconciled.segmentDurationsMs,
      totalSegments: Math.max(expectedCount, uploadedSet.size),
      endReason: isComplete ? 'completed' : 'failed',
      videoSettled: isComplete,
      danmakuSettled: isComplete,
    });

    if (isComplete) {
      await this.jobService.updateStatus(active.id, JOB_STATUS.COMPLETED);
      await this.triggerAutoSubmission(
        {
          id: active.id,
          jobId: active.jobId,
          platform: active.platform as Platform,
          streamerId: active.streamerId,
          streamUrl: active.streamUrl || '',
          roomId: active.roomId,
          outputDir,
        },
        {
          reason: 'completed',
          videoSegments: uploadedSet.size,
          danmakuSegments: (
            refreshedJob?.metadata?.uploadedDanmakuSegments || []
          ).length,
        }
      );
    } else {
      await this.jobService.updateStatus(
        active.id,
        JOB_STATUS.FAILED,
        'Application restarted before recording completed'
      );
    }
    await this.scheduleStorageDeletion(active.id, active.jobId);
  }

  private async tryResumeOrSettleStartupJob(
    active: Job,
    platform: Platform,
    streamerId: string,
    options: {
      streamer?: Pick<Streamer, 'name' | 'roomId' | 'recordSettings'>;
      retry?: Pick<Job, 'streamerName' | 'roomId'>;
    }
  ): Promise<
    { handled: true; result: RecordingStartResult } | { handled: false }
  > {
    let status: StreamStatus;
    try {
      status = await this.platformService.checkLiveStatus(platform, streamerId);
    } catch (error) {
      const pErr = error as Partial<PlatformError> | undefined;
      if (
        pErr?.isCooldown ||
        pErr?.code === 'DOUYIN_BACKOFF' ||
        pErr?.code === 'DOUYIN_CAPTCHA_REQUIRED'
      ) {
        return {
          handled: true,
          result: { kind: 'busy', jobId: active.jobId },
        };
      }
      throw error;
    }

    if (!status.isLive) {
      await this.settleInterruptedOfflineJob(active);
      return {
        handled: true,
        result: { kind: 'offline', status },
      };
    }

    let prevSessionKey = active.metadata?.platformSessionKey;
    if (!prevSessionKey && this.liveSessionService) {
      const ctx = await this.liveSessionService
        .getSessionContextByJob(active)
        .catch(() => null);
      prevSessionKey = ctx?.session?.platformSessionKey || undefined;
    }
    if (
      prevSessionKey &&
      status.platformSessionKey &&
      prevSessionKey !== status.platformSessionKey
    ) {
      await this.settleInterruptedOfflineJob(active);
      return { handled: false };
    }

    const streamer =
      options.streamer ??
      (await this.streamerService.findByStreamerId(streamerId));
    const requestedQuality = resolveRecordingQuality(
      streamer?.recordSettings?.quality ?? active.metadata?.requestedQuality
    );
    const resolved = await this.platformService.resolveStream(
      platform,
      streamerId,
      requestedQuality
    );

    const outputDir = path.join(process.cwd(), 'temp', active.id);
    const videoDir = path.join(outputDir, 'video');
    const reconciled = await this.reconcileStartupDiskSegments(
      active,
      videoDir
    );

    const uploadedDanmakuKeys = active.metadata?.uploadedDanmakuSegments || [];
    const cp = active.metadata?.restartCheckpoint || {};

    const initialSegmentCount = reconciled.nextSegmentIndex;
    const initialMediaEndUs = reconciled.mediaEndUs;
    const initialListGeneration = Math.max(
      1,
      Number(cp.listGeneration || 0),
      reconciled.maxGeneration
    );

    const targetMs = Number(active.metadata?.videoSegmentTargetMs || 0);
    const segmentTime =
      targetMs >= 5000 && targetMs <= 20000
        ? Math.round(targetMs / 1000)
        : resolveVideoSegmentSeconds(this.recorderConfig?.segmentDuration);

    const resumeState: RecordingResumeState = {
      initialSegmentCount,
      initialMediaEndUs,
      initialVideoSegments: reconciled.expectedVideoKeys,
      initialDanmakuSegments: uploadedDanmakuKeys,
      initialListGeneration,
      originalStartTimeMs: active.startTime
        ? new Date(active.startTime).getTime()
        : active.createdAt
        ? new Date(active.createdAt).getTime()
        : Date.now(),
      knownLocalSegments: Object.keys(reconciled.archivedSegmentMap),
      archivedSegmentMap: reconciled.archivedSegmentMap,
      segmentDurationsMs: reconciled.segmentDurationsMs,
      hasUnresolvedLocalSegments: reconciled.hasUnresolvedLocalSegments,
    };

    const roomId = options.retry?.roomId ?? streamer?.roomId ?? active.roomId;
    await this.startRecording(platform, streamerId, {
      id: active.id,
      jobId: active.jobId,
      platform,
      streamerId,
      streamUrl: resolved.url,
      streamHeaders: resolved.headers,
      danmakuUrl: '',
      roomId,
      outputDir,
      segmentTime,
      detectHighlights: streamer?.recordSettings?.detectHighlights === true,
      requestedQuality,
      effectiveQuality: resolved.effectiveQuality,
      qualityApplied: resolved.qualityApplied,
      qualityNote: resolved.note,
      resumeState,
    });

    this.logger.info('Resumed interrupted recording job in-place', {
      id: active.id,
      jobId: active.jobId,
      platform,
      streamerId,
      initialSegmentCount,
      initialListGeneration,
    });

    return {
      handled: true,
      result: { kind: 'started', jobId: active.jobId },
    };
  }

  private async compensatePendingAutoSubmissionIfOffline(
    platform: Platform,
    streamerId: string
  ): Promise<void> {
    if (typeof (this.jobService as any).findRecentStreamerJobs !== 'function') {
      return;
    }
    const recent: Job[] = await (this.jobService as any).findRecentStreamerJobs(
      streamerId,
      platform,
      3
    );
    for (const candidate of recent) {
      if (!candidate.metadata?.pendingAutoSubmissionCheck) {
        continue;
      }
      if (
        candidate.status === JOB_STATUS.CANCELLED ||
        candidate.metadata?.endReason === 'cancelled' ||
        candidate.metadata?.videoSettled !== true
      ) {
        await this.jobService.updateMetadata(candidate.id, {
          pendingAutoSubmissionCheck: false,
        });
        continue;
      }
      await this.jobService.updateMetadata(candidate.id, {
        pendingAutoSubmissionCheck: false,
        confirmedOfflineAfterDrop: true,
      });
      const uploadedVideo = (
        candidate.metadata?.uploadedSegments || []
      ).filter((k: string) => typeof k === 'string' && k.includes('/video/'));
      if (uploadedVideo.length > 0) {
        await this.triggerAutoSubmission(
          {
            id: candidate.id,
            jobId: candidate.jobId,
            platform,
            streamerId,
            streamUrl: candidate.streamUrl || '',
            roomId: candidate.roomId,
            outputDir: path.join(process.cwd(), 'temp', candidate.id),
          },
          {
            reason: 'completed',
            videoSegments: uploadedVideo.length,
            danmakuSegments: (
              candidate.metadata?.uploadedDanmakuSegments || []
            ).length,
          }
        );
      }
    }
  }

  async stopAll(): Promise<void> {
    this.logger.info('Stopping all recordings', {
      count: this.recordings.size,
    });

    const promises = Array.from(this.recordings.values()).map(recording =>
      this.stopRecording(recording.platform, recording.streamerId)
    );

    await Promise.all(promises);
  }

  private async triggerAutoSubmission(
    options: RecordingInputOptions,
    endData: RecordingEndEvent
  ): Promise<void> {
    try {
      const job = await this.jobService.findById(options.id);
      if (!job) {
        this.logger.warn('Job not found for auto submission', {
          jobId: options.jobId,
        });
        return;
      }
      if (
        job.status === JOB_STATUS.CANCELLED ||
        job.metadata?.endReason === 'cancelled' ||
        endData.reason === 'cancelled'
      ) {
        this.logger.info('Job was cancelled, skipping auto submission', {
          jobId: options.jobId,
          reason: endData.reason,
        });
        return;
      }

      if (endData.reason !== 'completed' && endData.reason !== 'max_duration') {
        const isRecoverableDropEnd =
          endData.reason === 'heartbeat_timeout' ||
          endData.reason === 'ffmpeg_error' ||
          endData.reason === 'stream_refresh_failed';
        let salvagedOfflineEnd = false;

        if (
          isRecoverableDropEnd &&
          job.metadata?.videoSettled === true &&
          endData.videoSegments >= 6
        ) {
          try {
            const liveCheck = await this.platformService.checkLiveStatus?.(
              options.platform,
              options.streamerId
            );
            if (liveCheck && !liveCheck.isLive) {
              salvagedOfflineEnd = true;
              await this.jobService
                .updateMetadata(options.id, {
                  confirmedOfflineAfterDrop: true,
                  pendingAutoSubmissionCheck: false,
                })
                .catch(() => undefined);
              this.logger.info(
                'Confirmed streamer is offline after stream-drop exit; salvaging VOD auto-submission',
                {
                  jobId: options.jobId,
                  reason: endData.reason,
                  videoSegments: endData.videoSegments,
                }
              );
            }
          } catch (probeErr) {
            const pErr = probeErr as Partial<PlatformError> | undefined;
            if (
              pErr?.isCooldown ||
              pErr?.code === 'DOUYIN_BACKOFF' ||
              pErr?.code === 'DOUYIN_CAPTCHA_REQUIRED'
            ) {
              await this.jobService
                .updateMetadata(options.id, {
                  pendingAutoSubmissionCheck: true,
                })
                .catch(() => undefined);
            }
          }
        }

        if (!salvagedOfflineEnd) {
          this.logger.info(
            'Recording did not finish normally, skipping submission',
            {
              jobId: options.jobId,
              reason: endData.reason,
            }
          );
          return;
        }
      }

      const uploadedSegments = job.metadata?.uploadedSegments || [];
      const failedVideoSegments = job.metadata?.failedVideoSegments || [];
      const videoSegments = uploadedSegments.filter((key: string) =>
        key.includes('/video/')
      );
      const expectedVideoSegments = job.metadata?.totalSegments || 0;

      if (videoSegments.length === 0) {
        this.logger.info('No video segments uploaded, skipping submission', {
          jobId: options.jobId,
          reason: endData.reason,
        });
        return;
      }

      if (
        failedVideoSegments.length > 0 ||
        (expectedVideoSegments > 0 &&
          videoSegments.length !== expectedVideoSegments)
      ) {
        this.logger.warn('Video uploads are incomplete, skipping submission', {
          jobId: options.jobId,
          expectedVideoSegments,
          uploadedVideoSegments: videoSegments.length,
          failedVideoSegments: failedVideoSegments.length,
        });
        return;
      }

      const streamer = await this.streamerService.findByStreamerId(
        options.streamerId
      );

      if (!streamer) {
        this.logger.warn('Streamer not found for auto submission', {
          streamerId: options.streamerId,
          jobId: options.jobId,
        });
        return;
      }

      if (streamer?.uploadSettings?.autoUpload === false) {
        this.logger.info('Auto upload disabled', {
          streamerId: options.streamerId,
        });
        return;
      }

      const uploadSettings = streamer.uploadSettings || {};

      if (uploadSettings.rhythm?.mode === 'segmented') {
        await this.rhythmService.flushJob(options.id);
        this.logger.info('Segmented submission flushed after recording ended', {
          jobId: options.jobId,
          reason: endData.reason,
          segmentCount: videoSegments.length,
        });
        return;
      }

      const submission = await this.submissionService.createSubmission({
        jobId: options.jobId,
        title: uploadSettings.title,
        description: uploadSettings.description,
        tags: uploadSettings.tags || [],
        humanType2: uploadSettings.humanType2,
        burnInSubtitles: uploadSettings.burnInSubtitles,
      });

      const submissionQueue = this.bullFramework.getQueue(
        'bilibili-submission'
      );
      const shouldEnqueue =
        !submission.status || submission.status === 'pending';
      if (submissionQueue && shouldEnqueue) {
        await submissionQueue.addJobToQueue(
          {
            submissionId: submission.id,
          },
          {
            attempts: submission.bvid ? 6 : 3,
            backoff: { type: 'exponential', delay: 60_000 },
          }
        );
      }

      this.logger.info('Auto submission triggered', {
        jobId: options.jobId,
        submissionId: submission.id,
        reason: endData.reason,
        segmentCount: videoSegments.length,
      });
    } catch (error) {
      this.logger.error('Failed to trigger auto submission', {
        jobId: options.jobId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async scheduleStorageDeletion(
    id: string,
    jobId: string
  ): Promise<void> {
    try {
      const job = await this.jobService.findById(id);
      const autoDelete = normalizeAutoDeleteSettings(job?.metadata?.autoDelete);

      if (!job || !autoDelete?.enabled || job.metadata?.storageDeleted) {
        return;
      }

      const queue = this.bullFramework.getQueue('storage-delete');
      if (!queue) {
        this.logger.warn('Storage delete queue not found', { id, jobId });
        return;
      }

      const delayMs = autoDelete.delayMinutes! * 60 * 1000;
      const scheduledAt = new Date(Date.now() + delayMs).toISOString();

      await queue.addJobToQueue(
        {
          id,
          reason: 'scheduled',
        },
        {
          delay: delayMs,
        }
      );
      await this.jobService.updateMetadata(id, {
        autoDelete,
        storageDeleteScheduledAt: scheduledAt,
        storageDeleteDelayMinutes: autoDelete.delayMinutes,
      });

      this.logger.info('Storage delete scheduled', {
        id,
        jobId,
        delayMinutes: autoDelete.delayMinutes,
        scheduledAt,
      });
    } catch (error) {
      this.logger.error('Failed to schedule storage delete', {
        id,
        jobId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
