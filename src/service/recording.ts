import { Framework } from '@midwayjs/bullmq';
import { ILogger } from '@midwayjs/core';
import { Application } from '@midwayjs/koa';
import chokidar, { FSWatcher } from 'chokidar';
import { EventEmitter } from 'events';
import { createReadStream } from 'fs';
import * as fs from 'fs/promises';
import { throttle } from 'lodash';
import * as path from 'path';
import {
  JOB_STATUS,
  JobStatus,
  Platform,
  PlatformError,
  RecordingQuality,
  ResolvedStream,
  SegmentInfo,
  StreamStatus,
} from '../interface';
import {
  hasMatroskaEbmlHeader,
  inspectVideoPacketGaps,
  probeMediaFile,
  salvageCorruptMatroskaSegment,
} from '../utils/media-probe';
import { resolveVideoSegmentSeconds } from '../utils/record-settings';
import {
  sanitizeStreamUrl,
  sanitizeUrlQueriesInText,
} from '../utils/sensitive-url';
import {
  formatUtcCanonicalSegmentFilename,
  isGenerationSegmentFilename,
  parseVideoSegmentTimestamp,
} from '../utils/video-segment-time';
import { DanmakuManager } from './danmaku.service';
import { FFmpegExitEvent, FFmpegService } from './ffmpeg.service';
import { HighlightService } from './highlight.service';
import { JobService } from './job.service';
import { TranscriptSchedulerService } from './transcript-scheduler.service';

/**
 * 录制续接状态（进程重启后原地续接同一 Job）
 */
export interface RecordingResumeState {
  initialSegmentCount: number;
  initialMediaEndUs: number;
  initialVideoSegments: string[];
  initialDanmakuSegments: string[];
  initialListGeneration: number;
  originalStartTimeMs?: number;
  knownLocalSegments?: string[];
  archivedSegmentMap?: Record<string, string>;
  segmentDurationsMs?: Record<string, number>;
  hasUnresolvedLocalSegments?: boolean;
}

/**
 * 录制选项（由调用方提供）
 */
export interface RecordingInputOptions {
  id: string; // Job 实体 ID
  jobId: string; // Job 显示 ID (UUID)
  platform: Platform;
  streamerId: string;
  streamUrl: string;
  /** Ephemeral platform headers; never persist them in job metadata. */
  streamHeaders?: Record<string, string>;
  danmakuUrl?: string;
  resolveDanmakuUrl?: () => Promise<string>;
  roomId: string;
  outputDir: string;
  segmentTime?: number;
  detectHighlights?: boolean;
  requestedQuality?: RecordingQuality;
  effectiveQuality?: RecordingQuality;
  qualityApplied?: boolean;
  qualityNote?: string;
  refreshStream?: () => Promise<ResolvedStream>;
  checkLiveStatus?: () => Promise<StreamStatus>;
  resumeState?: RecordingResumeState;
}

/**
 * 录制器配置
 */
export interface RecordingConfig {
  heartbeatInterval: number; // 毫秒
  heartbeatTimeout: number; // 毫秒
  maxRecordingTime: number; // 毫秒
}

/**
 * 完整的录制选项（由 RecorderManager 补充服务依赖）
 */
export interface RecordingOptions extends RecordingInputOptions {
  services: {
    jobService: JobService;
    danmakuManager: DanmakuManager;
    bullFramework: Framework;
    app: Application;
    transcriptScheduler?: TranscriptSchedulerService;
  };
  logger: ILogger;
  ffmpegFailureLogger?: ILogger;
  recordingConfig?: Partial<RecordingConfig>;
}

export type RecordingStatus =
  | 'starting'
  | 'recording'
  | 'stopping'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type RecordingEndReason =
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'heartbeat_timeout'
  | 'ffmpeg_error'
  | 'stream_refresh_failed'
  | 'max_duration';

type FFmpegRecoveryReason =
  | 'ffmpeg_exit'
  | 'heartbeat_timeout'
  | 'stream_refresh_failed';

export interface RecordingEndEvent {
  reason: RecordingEndReason;
  error?: string;
  videoSegments: number;
  danmakuSegments: number;
}

interface UploadSettlementSummary {
  expectedVideoSegments: number;
  uploadedVideoSegments: number;
  failedVideoSegments: number;
  expectedDanmakuSegments: number;
  uploadedDanmakuSegments: number;
  failedDanmakuSegments: number;
  videoSettled?: boolean;
  danmakuSettled?: boolean;
  settled: boolean;
  timedOut: boolean;
}

/**
 * Recording 类 - 管理单个录制任务的完整生命周期
 */
export class Recording extends EventEmitter {
  static readonly EVENT_END = 'end' as const;
  private static readonly FFMPEG_RESTART_DELAYS_MS = [
    2000, 5000, 10000, 30000, 60000, 120000, 180000, 300000, 300000, 300000,
    300000, 300000,
  ];
  private static readonly MAX_FFMPEG_RESTART_ATTEMPTS =
    Recording.FFMPEG_RESTART_DELAYS_MS.length;
  private static readonly MAX_COOLDOWN_WAIT_ATTEMPTS = 12;
  private static readonly MAX_TOTAL_RECOVERY_WINDOW_MS = 20 * 60 * 1000;

  emitEnd(event: RecordingEndEvent): boolean {
    return this.emit(Recording.EVENT_END, event);
  }

  onEnd(listener: (event: RecordingEndEvent) => void): this {
    return this.on(Recording.EVENT_END, listener);
  }

  onceEnd(listener: (event: RecordingEndEvent) => void): this {
    return this.once(Recording.EVENT_END, listener);
  }

  // ========== 只读属性 ==========
  readonly id: string;
  readonly jobId: string;
  readonly platform: Platform;
  readonly streamerId: string;
  streamUrl: string;
  private streamHeaders?: Record<string, string>;
  danmakuUrl: string;
  private readonly resolveDanmakuUrl?: () => Promise<string>;
  readonly roomId: string;
  readonly outputDir: string;
  readonly segmentTime: number;
  private readonly detectHighlights: boolean;
  readonly requestedQuality?: RecordingQuality;
  effectiveQuality?: RecordingQuality;
  qualityApplied?: boolean;
  qualityNote?: string;
  readonly videoDir: string;
  readonly danmakuDir: string;
  readonly startTime: number;

  // ========== 服务依赖 ==========
  private jobService: JobService;
  private danmakuManager: DanmakuManager;
  private highlightService: HighlightService | null = null;
  private bullFramework: Framework;
  private app: Application;
  private transcriptScheduler?: TranscriptSchedulerService;

  private logger: ILogger;
  private ffmpegFailureLogger?: ILogger;

  private pathsConfig: {
    segmentTime: number;
    videoDir: string;
    danmakuDir: string;
    listFilePath: string;
  };

  // ========== 状态 ==========
  private status: RecordingStatus = 'starting';
  private isStopping = false;
  private isSuspendingForShutdown = false;
  private readonly isResumedJob: boolean;

  // ========== FFmpeg 服务 ==========
  private ffmpeg: FFmpegService;

  // ========== 录制统计 ==========
  private segmentCount = 0;
  private lastSegmentTime = 0;
  private videoSegments: string[] = [];
  private danmakuSegments: string[] = [];

  // ========== 分片监听相关 ==========
  private listFileWatcher: FSWatcher | null = null;
  private knownSegments = new Set<string>();
  private archivedSegmentMap = new Map<string, string>();
  private segmentDurationsMs: Record<string, number> = {};
  private hasUnresolvedResumeSegments = false;
  private listReadChain: Promise<void> = Promise.resolve();
  private listOffset = 0;
  private listGeneration = 0;
  private activeRunGeneration = 0;
  private segmentArchiveError: string | null = null;
  private corruptedSegments: Array<{
    filename: string;
    durationMs: number;
    reason: string;
    at: string;
  }> = [];

  // ========== 弹幕相关 ==========
  private danmakuService: Awaited<ReturnType<DanmakuManager['start']>> | null =
    null;
  private danmakuSidecarGeneration = 0;
  private danmakuResolveTimer: NodeJS.Timeout | null = null;
  private hadRestartSinceLastSegment = false;
  // CSV 使用微秒精度。每次只对累计边界取整，FFmpeg 重启不重置媒体轴。
  private mediaEndUs = 0;
  private metadataWriteChain: Promise<void> = Promise.resolve();

  // ========== 事件监听器 ==========
  private ffmpegExitHandler: ((event: FFmpegExitEvent) => void) | null = null;
  private ffmpegStreamExpiredHandler: ((reason: string) => void) | null = null;
  private highlightEndedHandler: ((event: any) => void) | null = null;
  private danmakuSegmentHandler: ((segment: any) => void) | null = null;
  private danmakuMessageHandler: ((message: any) => void) | null = null;
  private danmakuErrorHandler: ((error: Error) => void) | null = null;

  // ========== 心跳相关 ==========
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private maxDurationTimer: NodeJS.Timeout | null = null;
  private ffmpegRestartTimer: NodeJS.Timeout | null = null;
  private lastFFmpegOutputTime = 0;
  private lastFFmpegFrame = 0;
  private lastFFmpegMediaTime = 0;
  private nextStatusCheckAt = 0;
  private statusCheckInFlight = false;
  private ffmpegRestartAttempts = 0;
  private cooldownWaitAttempts = 0;
  private recoveryWindowStartedAt = 0;
  private currentGenValidSegments = 0;
  private currentGenValidDurationMs = 0;
  private streamRecoveryInFlight: Promise<void> | null = null;
  private streamRecoveryStateUpdate: Promise<void> = Promise.resolve();
  private streamRecoveryGeneration = 0;
  private isStreamRecoveryPendingOutput = false;
  private failureReason: string | null = null;
  private recordingFailed = false;
  private throttledUpdateHeartbeat: (() => void) & { cancel(): void };

  // ========== 录制器配置 ==========
  private readonly recordingConfig: RecordingConfig;
  private readonly refreshStream?: () => Promise<ResolvedStream>;
  private readonly checkLiveStatus?: () => Promise<StreamStatus>;
  private readonly startedPromise: Promise<void>;
  private resolveStarted!: () => void;
  private rejectStarted!: (error: Error) => void;
  private startupSettled = false;

  constructor(options: RecordingOptions) {
    super();

    this.id = options.id;
    this.jobId = options.jobId;
    this.platform = options.platform;
    this.streamerId = options.streamerId;
    this.streamUrl = options.streamUrl;
    this.streamHeaders = options.streamHeaders;
    this.danmakuUrl = options.danmakuUrl || '';
    this.resolveDanmakuUrl = options.resolveDanmakuUrl;
    this.roomId = options.roomId;
    this.outputDir = options.outputDir;
    this.segmentTime = resolveVideoSegmentSeconds(options.segmentTime);
    this.detectHighlights = options.detectHighlights === true;
    this.requestedQuality = options.requestedQuality;
    this.effectiveQuality = options.effectiveQuality;
    this.qualityApplied = options.qualityApplied;
    this.qualityNote = options.qualityNote;
    this.refreshStream = options.refreshStream;
    this.checkLiveStatus = options.checkLiveStatus;
    this.videoDir = path.join(this.outputDir, 'video');
    this.danmakuDir = path.join(this.outputDir, 'danmaku');
    this.isResumedJob = Boolean(options.resumeState);
    this.startTime = options.resumeState?.originalStartTimeMs || Date.now();
    if (options.resumeState) {
      this.segmentCount = Math.max(0, options.resumeState.initialSegmentCount);
      this.mediaEndUs = Math.max(0, options.resumeState.initialMediaEndUs);
      this.videoSegments = [...options.resumeState.initialVideoSegments];
      this.danmakuSegments = [...options.resumeState.initialDanmakuSegments];
      this.listGeneration = Math.max(
        0,
        options.resumeState.initialListGeneration
      );
      this.hadRestartSinceLastSegment = this.segmentCount > 0;
      this.hasUnresolvedResumeSegments = Boolean(
        options.resumeState.hasUnresolvedLocalSegments
      );
      for (const known of options.resumeState.knownLocalSegments || []) {
        this.knownSegments.add(known);
      }
      for (const [localName, s3Key] of Object.entries(
        options.resumeState.archivedSegmentMap || {}
      )) {
        if (localName && typeof s3Key === 'string') {
          this.archivedSegmentMap.set(localName, s3Key);
          this.knownSegments.add(localName);
        }
      }
      if (options.resumeState.segmentDurationsMs) {
        this.segmentDurationsMs = { ...options.resumeState.segmentDurationsMs };
      }
    }

    this.jobService = options.services.jobService;
    this.danmakuManager = options.services.danmakuManager;
    this.bullFramework = options.services.bullFramework;
    this.app = options.services.app;
    this.transcriptScheduler = options.services.transcriptScheduler;

    this.pathsConfig = {
      segmentTime: this.segmentTime,
      videoDir: this.videoDir,
      danmakuDir: this.danmakuDir,
      listFilePath: path.join(this.videoDir, 'list.csv'),
    };

    const defaultConfig: RecordingConfig = {
      heartbeatInterval: 3000,
      heartbeatTimeout: 10000,
      maxRecordingTime: 24 * 60 * 60 * 1000,
    };
    this.recordingConfig = { ...defaultConfig, ...options.recordingConfig };

    this.logger = options.logger;
    this.ffmpegFailureLogger = options.ffmpegFailureLogger;

    this.ffmpeg = new FFmpegService();

    this.startedPromise = new Promise((resolve, reject) => {
      this.resolveStarted = () => {
        if (this.startupSettled) {
          return;
        }
        this.startupSettled = true;
        resolve();
      };
      this.rejectStarted = (error: Error) => {
        if (this.startupSettled) {
          return;
        }
        this.startupSettled = true;
        reject(error);
      };
    });

    this.throttledUpdateHeartbeat = throttle(
      () => this.updateHeartbeatMetadata(),
      3000,
      { leading: true, trailing: true }
    );
  }

  /**
   * 启动录制
   */
  async start(): Promise<void> {
    this.logger.info('Starting recording', {
      id: this.id,
      jobId: this.jobId,
      platform: this.platform,
      streamerId: this.streamerId,
      requestedQuality: this.requestedQuality,
      effectiveQuality: this.effectiveQuality,
    });

    try {
      await fs.mkdir(this.videoDir, { recursive: true });
      await fs.mkdir(this.danmakuDir, { recursive: true });

      // 原 Job 续接时严禁清空历史分片数组与开始时间
      await this.jobService.updateStatus(this.id, JOB_STATUS.RECORDING);
      const baseMetadata: Record<string, any> = {
        stream_url: sanitizeStreamUrl(this.streamUrl),
        danmaku_url: this.danmakuUrl ? sanitizeStreamUrl(this.danmakuUrl) : '',
        requestedQuality: this.requestedQuality,
        effectiveQuality: this.effectiveQuality,
        qualityApplied: this.qualityApplied,
        qualityNote: this.qualityNote,
        ffmpegRequestedQuality: this.effectiveQuality ?? this.requestedQuality,
      };
      if (this.isResumedJob) {
        baseMetadata.interruptedByStartupAt = null;
        baseMetadata.restartCheckpoint = null;
        baseMetadata.resumedCount =
          ((await this.jobService.findById(this.id))?.metadata?.resumedCount ||
            0) + 1;
      } else {
        baseMetadata.totalSegments = 0;
        baseMetadata.uploadedSegments = [];
        baseMetadata.failedVideoSegments = [];
        baseMetadata.uploadedDanmakuSegments = [];
        baseMetadata.failedDanmakuSegments = [];
      }
      await this.jobService.updateMetadata(this.id, baseMetadata);

      if (this.detectHighlights) {
        const container = this.app.getApplicationContext();
        this.highlightService = await container.getAsync(HighlightService);
        this.highlightService.start(this.id, this.segmentTime);
        this.logger.debug('Highlight detector started', { id: this.id });
      }

      this.setupFFmpegHandlers();
      this.lastFFmpegOutputTime = Date.now();

      const completionPromise = this.waitForCompletion();
      this.startHeartbeatCheck();

      await this.startFFmpegProcess();
      this.setupEventHandlers();

      // FFmpeg 录制主链路就绪后立即释放启动信号，并异步启动弹幕旁路
      this.status = 'recording';
      void this.startDanmakuSidecar(this.danmakuSidecarGeneration);
      this.resolveStarted();

      const endReason = await completionPromise;
      if (this.isSuspendingForShutdown) {
        return;
      }

      await this.stop(endReason);

      this.emitEnd({
        reason: this.segmentArchiveError ? 'failed' : endReason,
        videoSegments: this.videoSegments.length,
        danmakuSegments: this.danmakuSegments.length,
      });
    } catch (error) {
      const message = sanitizeUrlQueriesInText(
        error instanceof Error ? error.message : String(error)
      );
      this.rejectStarted(new Error(message));
      this.logger.error('Recording failed', {
        id: this.id,
        error: message,
      });
      this.recordingFailed = true;
      this.failureReason = message;

      await this.stop('failed');

      this.emitEnd({
        reason: 'failed',
        error: this.failureReason || undefined,
        videoSegments: this.videoSegments.length,
        danmakuSegments: this.danmakuSegments.length,
      });
    }
  }

  /**
   * 停止录制
   */
  async stop(reason: RecordingEndReason): Promise<void> {
    if (this.isStopping) {
      return;
    }

    this.isStopping = true;
    this.streamRecoveryGeneration += 1;
    this.danmakuSidecarGeneration += 1;
    this.logger.info('Stopping recording', { id: this.id, reason });

    if (this.heartbeatTimer) {
      clearTimeout(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.maxDurationTimer) {
      clearTimeout(this.maxDurationTimer);
      this.maxDurationTimer = null;
    }
    if (this.ffmpegRestartTimer) {
      clearTimeout(this.ffmpegRestartTimer);
      this.ffmpegRestartTimer = null;
    }
    if (this.danmakuResolveTimer) {
      clearTimeout(this.danmakuResolveTimer);
      this.danmakuResolveTimer = null;
    }

    let ffmpegStopConfirmed = true;
    try {
      await this.ffmpeg.stop();
    } catch (stopErr) {
      ffmpegStopConfirmed = false;
      this.segmentArchiveError = sanitizeUrlQueriesInText(
        `FFmpeg exit not confirmed during stop: ${
          stopErr instanceof Error ? stopErr.message : String(stopErr)
        }`
      );
      this.logger.error(this.segmentArchiveError, { id: this.id });
    }
    if (ffmpegStopConfirmed && !this.ffmpeg.hasUnexitedProcess()) {
      await this.finishSegmentWatcher();
    }
    await this.metadataWriteChain.catch(() => undefined);
    if (this.segmentArchiveError) {
      this.failureReason = this.segmentArchiveError;
      this.recordingFailed = true;
      reason = 'failed';
    }

    void this.stopDanmaku();
    this.highlightService?.stop();
    this.cleanup();

    await this.jobService.updateMetadata(this.id, {
      totalSegments: this.videoSegments.length,
      segmentDurationsMs: { ...this.segmentDurationsMs },
    });
    await this.jobService.updateStatus(this.id, JOB_STATUS.PROCESSING);

    const uploadSummary = await this.waitForUploadsToSettle();
    if (uploadSummary.failedVideoSegments > 0 && !this.failureReason) {
      this.failureReason =
        'One or more video segment upload jobs failed after recording stopped';
      this.recordingFailed = true;
    }
    if (uploadSummary.timedOut) {
      this.failureReason =
        this.failureReason ||
        'Timed out waiting for video upload jobs to settle after recording stopped';
      this.recordingFailed = true;
    }
    if (uploadSummary.failedDanmakuSegments > 0) {
      this.logger.warn(
        'Danmaku segment upload(s) failed; settling video recording independently without failing job',
        {
          id: this.id,
          failedDanmakuSegments: uploadSummary.failedDanmakuSegments,
        }
      );
    }

    const videoSettled =
      !this.segmentArchiveError &&
      !this.hasUnresolvedResumeSegments &&
      !this.ffmpeg.hasUnexitedProcess() &&
      (uploadSummary.videoSettled ??
        (!uploadSummary.timedOut &&
          uploadSummary.failedVideoSegments === 0 &&
          uploadSummary.uploadedVideoSegments >=
            uploadSummary.expectedVideoSegments));
    const danmakuSettled =
      uploadSummary.danmakuSettled ??
      (uploadSummary.failedDanmakuSegments === 0 &&
        uploadSummary.uploadedDanmakuSegments >=
          uploadSummary.expectedDanmakuSegments);

    const finalStatus = this.getFinalStatus(reason, uploadSummary);
    await this.jobService
      .updateMetadata(this.id, {
        endReason: reason,
        videoSettled,
        danmakuSettled,
      })
      .catch(() => undefined);
    await this.jobService.updateStatus(
      this.id,
      finalStatus,
      this.failureReason || undefined
    );

    this.status = finalStatus as RecordingStatus;
    this.logger.info('Recording stopped', {
      id: this.id,
      reason,
      finalStatus,
      videoSegments: this.videoSegments.length,
      danmakuSegments: this.danmakuSegments.length,
      uploadSummary,
    });

    if (
      this.shouldLogAbnormalRecorderExit(reason, finalStatus, uploadSummary)
    ) {
      this.logAbnormalRecorderExit(reason, finalStatus, uploadSummary);
    }

    const hasFailedVideoUploads = uploadSummary.failedVideoSegments > 0;

    if (videoSettled && uploadSummary.settled && !hasFailedVideoUploads) {
      await this.scheduleCleanup(
        uploadSummary.danmakuSettled !== false ? this.outputDir : this.videoDir
      );
    } else {
      this.logger.warn(
        'Skipping cleanup because video uploads are not fully successful',
        {
          id: this.id,
          uploadSummary,
        }
      );
    }
  }

  getStatus(): RecordingStatus {
    return this.status;
  }

  isRecovering(): boolean {
    return Boolean(
      this.ffmpegRestartTimer ||
        this.streamRecoveryInFlight ||
        this.isStreamRecoveryPendingOutput
    );
  }

  requestStop(): void {
    if (this.isStopping) {
      return;
    }
    this.streamRecoveryGeneration += 1;
    if (this.ffmpegRestartTimer) {
      clearTimeout(this.ffmpegRestartTimer);
      this.ffmpegRestartTimer = null;
    }
    if (this.heartbeatTimer) {
      clearTimeout(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.resolveEndReason?.('cancelled');
  }

  /**
   * 进程优雅停机挂起：停止当前 FFmpeg 并冲刷已封口分片与检查点，
   * 保持数据库 Job 为 RECORDING 以便新进程启动后原地续接同一 Job。
   */
  async suspendForShutdown(): Promise<void> {
    if (this.isStopping) {
      return;
    }
    this.isSuspendingForShutdown = true;
    this.isStopping = true;
    this.streamRecoveryGeneration += 1;
    this.danmakuSidecarGeneration += 1;

    if (this.heartbeatTimer) {
      clearTimeout(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.maxDurationTimer) {
      clearTimeout(this.maxDurationTimer);
      this.maxDurationTimer = null;
    }
    if (this.ffmpegRestartTimer) {
      clearTimeout(this.ffmpegRestartTimer);
      this.ffmpegRestartTimer = null;
    }
    if (this.danmakuResolveTimer) {
      clearTimeout(this.danmakuResolveTimer);
      this.danmakuResolveTimer = null;
    }

    let ffmpegExitConfirmed = true;
    try {
      await this.ffmpeg.stop();
    } catch (stopErr) {
      ffmpegExitConfirmed = false;
      this.logger.error(
        'FFmpeg exit not confirmed during shutdown suspend; skipping tail sweep',
        {
          id: this.id,
          error: stopErr instanceof Error ? stopErr.message : String(stopErr),
        }
      );
    }
    if (ffmpegExitConfirmed && !this.ffmpeg.hasUnexitedProcess()) {
      await this.finishSegmentWatcher().catch(() => undefined);
    }
    await this.metadataWriteChain.catch(() => undefined);
    await this.stopDanmaku().catch(() => undefined);
    this.highlightService?.stop();
    this.cleanup();

    const archivedMapObj = Object.fromEntries(this.archivedSegmentMap);
    await this.jobService
      .updateMetadata(this.id, {
        totalSegments: this.videoSegments.length,
        recordedSegments: this.segmentCount,
        lastFFmpegOutputTime: Date.now(),
        archivedSegmentMap: archivedMapObj,
        segmentDurationsMs: { ...this.segmentDurationsMs },
        restartCheckpoint: {
          pausedAt: new Date().toISOString(),
          nextSegmentIndex: this.segmentCount,
          mediaEndUs: this.mediaEndUs,
          listGeneration: this.listGeneration,
          knownLocalSegments: Object.keys(archivedMapObj).slice(-512),
          archivedSegmentMap: archivedMapObj,
        },
      })
      .catch(() => undefined);

    this.resolveEndReason?.('cancelled');
    if (!ffmpegExitConfirmed || this.ffmpeg.hasUnexitedProcess()) {
      throw new Error('FFmpeg exit not confirmed during suspendForShutdown');
    }
  }

  waitUntilStarted(): Promise<void> {
    return this.startedPromise;
  }

  getInfo() {
    return {
      id: this.id,
      jobId: this.jobId,
      platform: this.platform,
      streamerId: this.streamerId,
      status: this.status,
      startTime: this.startTime,
      duration: Date.now() - this.startTime,
      videoSegments: this.videoSegments.length,
      danmakuSegments: this.danmakuSegments.length,
    };
  }

  // ========== 私有方法 ==========

  private setupFFmpegHandlers(): void {
    this.ffmpegExitHandler = (event: FFmpegExitEvent) => {
      this.handleFFmpegExit(event);
    };
    this.ffmpeg.on(FFmpegService.EVENT_EXIT, this.ffmpegExitHandler);

    this.ffmpegStreamExpiredHandler = (reason: string) => {
      this.handleFFmpegStreamExpired(reason);
    };
    this.ffmpeg.on(
      FFmpegService.EVENT_STREAM_EXPIRED,
      this.ffmpegStreamExpiredHandler
    );
  }

  private handleFFmpegStreamExpired(reason: string): void {
    if (this.isStopping) {
      return;
    }
    void this.runStreamRecovery(async generation => {
      if (this.isStreamRecoveryCancelled(generation)) {
        return;
      }
      this.logger.warn('Stream playlist expired/404, fast-switching source', {
        id: this.id,
        platform: this.platform,
        streamerId: this.streamerId,
        reason,
      });
      await this.ffmpeg.stop();
      if (
        this.isStreamRecoveryCancelled(generation) ||
        this.ffmpeg.hasUnexitedProcess()
      ) {
        if (this.ffmpeg.hasUnexitedProcess()) {
          this.scheduleFFmpegRestart(
            { code: null, signal: null, isNatural: false },
            'ffmpeg_exit',
            'FFmpeg exit still pending after playlist expiry'
          );
        }
        return;
      }
      await this.processListChanges().catch(() => undefined);
      if (this.isStreamRecoveryCancelled(generation)) {
        return;
      }
      this.scheduleFFmpegRestart(
        { code: null, signal: null, isNatural: false },
        'ffmpeg_exit',
        reason
      );
    });
  }

  private handleFFmpegExit(event: FFmpegExitEvent): void {
    if (event.isNatural) {
      void this.runStreamRecovery(generation =>
        this.finalizeNaturalFFmpegExit(event, generation)
      );
    } else if (this.isStopping) {
      this.logger.info('FFmpeg process exited - stopped by user', {
        id: this.id,
        code: event.code,
        signal: event.signal,
      });
    } else {
      void this.runStreamRecovery(async generation => {
        if (this.isStreamRecoveryCancelled(generation)) {
          return;
        }
        await this.processListChanges().catch(err => {
          this.logger.error('Failed to process remaining segments', {
            id: this.id,
            error: err instanceof Error ? err.message : String(err),
          });
        });
        if (this.isStreamRecoveryCancelled(generation)) {
          return;
        }
        this.scheduleFFmpegRestart(event, 'ffmpeg_exit');
      });
    }
  }

  private async finalizeNaturalFFmpegExit(
    event: FFmpegExitEvent,
    recoveryGeneration: number
  ): Promise<void> {
    if (this.isStreamRecoveryCancelled(recoveryGeneration)) {
      return;
    }
    try {
      await this.processListChanges();
    } catch (error) {
      if (this.isStreamRecoveryCancelled(recoveryGeneration)) {
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error('Failed to process remaining segments', {
        id: this.id,
        error: message,
      });
      this.recordingFailed = true;
      this.failureReason = `Failed to flush final segments after stream ended: ${message}`;
      this.resolveEndReason?.('failed');
      return;
    }
    if (this.isStreamRecoveryCancelled(recoveryGeneration)) {
      return;
    }

    this.logger.info('FFmpeg process exited naturally', {
      id: this.id,
      code: event.code,
      signal: event.signal,
    });

    if (
      await this.continueRecordingAfterNaturalExit(event, recoveryGeneration)
    ) {
      return;
    }
    if (this.isStreamRecoveryCancelled(recoveryGeneration)) {
      return;
    }

    this.logger.info('FFmpeg process exited - stream ended', {
      id: this.id,
      code: event.code,
      signal: event.signal,
    });
    this.resolveEndReason?.('completed');
  }

  private async continueRecordingAfterNaturalExit(
    event: FFmpegExitEvent,
    recoveryGeneration: number
  ): Promise<boolean> {
    if (
      this.isStreamRecoveryCancelled(recoveryGeneration) ||
      !this.refreshStream
    ) {
      return false;
    }

    this.isStreamRecoveryPendingOutput = true;
    this.persistStreamRecoveryState({
      streamRecoveryInProgress: true,
      streamRecoveryAttempt: Math.min(
        this.ffmpegRestartAttempts + 1,
        Recording.MAX_FFMPEG_RESTART_ATTEMPTS
      ),
      streamRecoveryReason: 'ffmpeg_exit',
      streamRecoveryLastAt: new Date().toISOString(),
      streamRecoveryNextRetryAt: '',
      streamRecoveryLastError: '',
    });

    const liveStatus = await this.safeCheckLiveStatus();
    if (this.isStreamRecoveryCancelled(recoveryGeneration)) {
      return true;
    }
    if (liveStatus && !liveStatus.isLive) {
      this.isStreamRecoveryPendingOutput = false;
      this.persistStreamRecoveryState({
        streamRecoveryInProgress: false,
        streamRecoveryAttempt: this.ffmpegRestartAttempts,
        streamRecoveryReason: 'ffmpeg_exit',
        streamRecoveryLastAt: new Date().toISOString(),
        streamRecoveryNextRetryAt: '',
        streamRecoveryLastError: '',
      });
      this.logger.info('Natural FFmpeg exit confirmed stream is offline', {
        id: this.id,
        platform: this.platform,
        streamerId: this.streamerId,
        roomId: liveStatus.roomId,
      });
      return false;
    }

    if (liveStatus?.isLive) {
      this.logger.info(
        'Natural FFmpeg exit while stream is still live, refreshing stream URL',
        {
          id: this.id,
          platform: this.platform,
          streamerId: this.streamerId,
          title: liveStatus.title,
        }
      );
    }

    this.scheduleFFmpegRestart(
      {
        code: event.code,
        signal: event.signal,
        isNatural: false,
      },
      'ffmpeg_exit'
    );
    return true;
  }

  private async safeCheckLiveStatus(): Promise<StreamStatus | null> {
    if (!this.checkLiveStatus) {
      return null;
    }

    try {
      return await this.checkLiveStatus();
    } catch (error) {
      this.logger.warn('Failed to check live status after FFmpeg exit', {
        id: this.id,
        platform: this.platform,
        streamerId: this.streamerId,
        error: sanitizeUrlQueriesInText(
          error instanceof Error ? error.message : String(error)
        ),
      });
      return null;
    }
  }

  private isOfflineStreamError(error: unknown): boolean {
    const code = (error as { code?: unknown })?.code;
    return code === 'STREAM_OFFLINE';
  }

  private extractCooldownDelayMs(error: unknown): number | null {
    const pErr = error as Partial<PlatformError> | undefined;
    const code = typeof pErr?.code === 'string' ? pErr.code : '';
    const isCooldown =
      Boolean(pErr?.isCooldown) ||
      code === 'DOUYIN_BACKOFF' ||
      code === 'DOUYIN_CAPTCHA_REQUIRED';
    if (!isCooldown) {
      return null;
    }
    const now = Date.now();
    if (typeof pErr?.retryAt === 'number' && Number.isFinite(pErr.retryAt)) {
      const remaining = pErr.retryAt - now;
      if (remaining > 0) {
        return Math.min(300_000, Math.max(1000, Math.round(remaining)));
      }
    }
    if (
      typeof pErr?.retryAfterMs === 'number' &&
      Number.isFinite(pErr.retryAfterMs) &&
      pErr.retryAfterMs > 0
    ) {
      return Math.min(300_000, Math.max(1000, Math.round(pErr.retryAfterMs)));
    }
    const msg = error instanceof Error ? error.message : String(error ?? '');
    const secMatch = msg.match(/retry in\s+(\d+)\s+seconds/i);
    if (secMatch) {
      return Math.min(300_000, Math.max(1000, Number(secMatch[1]) * 1000));
    }
    return 15_000;
  }

  private async startFFmpegProcess(): Promise<void> {
    this.startSegmentWatcher();
    this.currentGenValidSegments = 0;
    this.currentGenValidDurationMs = 0;
    this.lastFFmpegFrame = 0;
    this.lastFFmpegMediaTime = 0;
    this.resetHeartbeatTimer();
    await this.ffmpeg.start({
      streamUrl: this.streamUrl,
      headers: this.streamHeaders,
      outputDir: this.videoDir,
      segmentTime: this.segmentTime,
      listFilePath: this.pathsConfig.listFilePath,
      platform: this.platform,
      roomId: this.roomId,
      requestedQuality: this.requestedQuality,
      effectiveQuality: this.effectiveQuality,
      logger: this.logger,
      failureLogger: this.ffmpegFailureLogger,
      id: this.id,
      runGeneration: this.activeRunGeneration,
      onOutput: message => {
        this.handleFFmpegOutput(message);
      },
    });
  }

  private scheduleFFmpegRestart(
    event: FFmpegExitEvent,
    reason: FFmpegRecoveryReason,
    lastError = '',
    cooldownDelayOverrideMs?: number | null
  ): void {
    if (this.ffmpegRestartTimer || this.isStopping) {
      return;
    }

    const now = Date.now();
    if (this.recoveryWindowStartedAt === 0) {
      this.recoveryWindowStartedAt = now;
    } else if (
      now - this.recoveryWindowStartedAt >
      Recording.MAX_TOTAL_RECOVERY_WINDOW_MS
    ) {
      this.ffmpegRestartAttempts = Recording.MAX_FFMPEG_RESTART_ATTEMPTS + 1;
      this.finishAfterRecoveryLimit(event, reason);
      return;
    }

    const safeLastError = sanitizeUrlQueriesInText(lastError);
    let delayMs: number;
    const isCooldownWait =
      typeof cooldownDelayOverrideMs === 'number' &&
      Number.isFinite(cooldownDelayOverrideMs) &&
      cooldownDelayOverrideMs > 0;

    if (isCooldownWait) {
      this.cooldownWaitAttempts += 1;
      if (this.cooldownWaitAttempts > Recording.MAX_COOLDOWN_WAIT_ATTEMPTS) {
        this.ffmpegRestartAttempts = Math.max(
          this.ffmpegRestartAttempts + 1,
          Recording.MAX_FFMPEG_RESTART_ATTEMPTS + 1
        );
        this.finishAfterRecoveryLimit(event, reason);
        return;
      }
      const jitterMs = 400 + Math.floor(Math.random() * 600);
      delayMs = Math.round(cooldownDelayOverrideMs!) + jitterMs;
    } else {
      this.ffmpegRestartAttempts += 1;
      if (this.ffmpegRestartAttempts > Recording.MAX_FFMPEG_RESTART_ATTEMPTS) {
        this.finishAfterRecoveryLimit(event, reason);
        return;
      }
      delayMs =
        Recording.FFMPEG_RESTART_DELAYS_MS[this.ffmpegRestartAttempts - 1];
    }

    const nextRetryAt = new Date(now + delayMs).toISOString();

    if (this.heartbeatTimer) {
      clearTimeout(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }

    this.isStreamRecoveryPendingOutput = true;
    this.persistStreamRecoveryState({
      streamRecoveryInProgress: true,
      streamRecoveryAttempt: this.ffmpegRestartAttempts,
      streamRecoveryCooldownAttempt: this.cooldownWaitAttempts,
      streamRecoveryReason: reason,
      streamRecoveryLastAt: new Date(now).toISOString(),
      streamRecoveryNextRetryAt: nextRetryAt,
      streamRecoveryLastError: safeLastError,
    });

    this.logger.warn('FFmpeg stream interrupted, scheduling recovery', {
      id: this.id,
      code: event.code,
      signal: event.signal,
      attempt: this.ffmpegRestartAttempts,
      cooldownAttempt: this.cooldownWaitAttempts,
      isCooldownWait,
      maxAttempts: Recording.MAX_FFMPEG_RESTART_ATTEMPTS,
      delayMs,
      reason,
      lastError: safeLastError,
    });

    this.ffmpegRestartTimer = setTimeout(() => {
      this.ffmpegRestartTimer = null;
      void this.runStreamRecovery(generation =>
        this.restartFFmpegProcess(reason, generation)
      );
    }, delayMs);
  }

  private async restartFFmpegProcess(
    reason: FFmpegRecoveryReason,
    recoveryGeneration: number
  ): Promise<void> {
    if (this.isStreamRecoveryCancelled(recoveryGeneration)) {
      return;
    }

    try {
      if (this.ffmpeg.hasUnexitedProcess()) {
        await this.ffmpeg.stop();
        if (this.ffmpeg.hasUnexitedProcess()) {
          throw new Error('Previous FFmpeg process has not exited yet');
        }
      }
      await this.refreshStreamUrl();
      if (this.isStreamRecoveryCancelled(recoveryGeneration)) {
        return;
      }
      await this.finishSegmentWatcher();
      if (this.isStreamRecoveryCancelled(recoveryGeneration)) {
        return;
      }
      this.hadRestartSinceLastSegment = true;
      await this.startFFmpegProcess();
      if (this.isStreamRecoveryCancelled(recoveryGeneration)) {
        return;
      }
      this.persistStreamRecoveryState({
        streamRecoveryInProgress: true,
        streamRecoveryAttempt: this.ffmpegRestartAttempts,
        streamRecoveryReason: reason,
        streamRecoveryLastAt: new Date().toISOString(),
        streamRecoveryNextRetryAt: '',
        streamRecoveryLastError: '',
      });
      this.logger.info('FFmpeg restarted, waiting for output', {
        id: this.id,
        attempt: this.ffmpegRestartAttempts,
        maxAttempts: Recording.MAX_FFMPEG_RESTART_ATTEMPTS,
        reason,
        streamUrl: sanitizeStreamUrl(this.streamUrl),
      });
    } catch (error) {
      if (this.isStreamRecoveryCancelled(recoveryGeneration)) {
        return;
      }
      if (this.isOfflineStreamError(error)) {
        this.logger.info('Stream refresh reports stream is offline', {
          id: this.id,
          platform: this.platform,
          streamerId: this.streamerId,
          reason,
          error: sanitizeUrlQueriesInText(
            error instanceof Error ? error.message : String(error)
          ),
        });
        this.persistStreamRecoveryState({
          streamRecoveryInProgress: false,
          streamRecoveryAttempt: this.ffmpegRestartAttempts,
          streamRecoveryReason: reason,
          streamRecoveryLastAt: new Date().toISOString(),
          streamRecoveryNextRetryAt: '',
          streamRecoveryLastError: '',
        });
        this.isStreamRecoveryPendingOutput = false;
        this.resolveEndReason?.('completed');
        return;
      }

      this.logger.error('Failed to restart FFmpeg', {
        id: this.id,
        attempt: this.ffmpegRestartAttempts,
        cooldownAttempt: this.cooldownWaitAttempts,
        maxAttempts: Recording.MAX_FFMPEG_RESTART_ATTEMPTS,
        reason,
        error: sanitizeUrlQueriesInText(
          error instanceof Error ? error.message : String(error)
        ),
      });

      const cooldownDelayMs = this.extractCooldownDelayMs(error);
      if (cooldownDelayMs && this.ffmpegRestartAttempts > 0) {
        this.ffmpegRestartAttempts -= 1;
      }
      this.scheduleFFmpegRestart(
        {
          code: null,
          signal: null,
          isNatural: false,
        },
        'stream_refresh_failed',
        error instanceof Error ? error.message : String(error),
        cooldownDelayMs
      );
    }
  }

  private finishAfterRecoveryLimit(
    event: FFmpegExitEvent,
    reason: FFmpegRecoveryReason
  ): void {
    const attempts = this.ffmpegRestartAttempts - 1;
    const endReason = this.getRecoveryLimitEndReason(reason);
    const failureReason = this.getRecoveryLimitFailureReason(reason, attempts);

    this.recordingFailed = true;
    this.failureReason = this.failureReason || failureReason;
    this.isStreamRecoveryPendingOutput = false;

    this.logger.warn('FFmpeg recovery limit reached, stopping recording', {
      id: this.id,
      attempts,
      code: event.code,
      signal: event.signal,
      reason,
      endReason,
      failureReason: this.failureReason,
    });
    this.persistStreamRecoveryState({
      streamRecoveryInProgress: false,
      streamRecoveryAttempt: attempts,
      streamRecoveryReason: reason,
      streamRecoveryLastAt: new Date().toISOString(),
      streamRecoveryNextRetryAt: '',
      streamRecoveryLastError: failureReason,
    });
    this.resolveEndReason?.(endReason);
  }

  private getRecoveryLimitEndReason(
    reason: FFmpegRecoveryReason
  ): RecordingEndReason {
    if (reason === 'heartbeat_timeout') {
      return 'heartbeat_timeout';
    }
    if (reason === 'stream_refresh_failed') {
      return 'stream_refresh_failed';
    }
    return 'ffmpeg_error';
  }

  private getRecoveryLimitFailureReason(
    reason: FFmpegRecoveryReason,
    attempts: number
  ): string {
    if (reason === 'heartbeat_timeout') {
      return `FFmpeg heartbeat timed out and stream recovery failed after ${attempts} attempts`;
    }
    if (reason === 'stream_refresh_failed') {
      return `Stream URL refresh failed after ${attempts} recovery attempts; live status could not be confirmed`;
    }
    return `FFmpeg exited unexpectedly and stream recovery failed after ${attempts} attempts`;
  }

  private async refreshStreamUrl(): Promise<void> {
    if (!this.refreshStream) {
      return;
    }

    const resolved = await this.refreshStream();
    this.streamUrl = resolved.url;
    this.streamHeaders = resolved.headers;
    this.effectiveQuality = resolved.effectiveQuality;
    this.qualityApplied = resolved.qualityApplied;
    this.qualityNote = resolved.note;

    await this.jobService.updateMetadata(this.id, {
      stream_url: sanitizeStreamUrl(resolved.url),
      effectiveQuality: resolved.effectiveQuality,
      qualityApplied: resolved.qualityApplied,
      qualityNote: resolved.note,
      ffmpegRequestedQuality:
        resolved.effectiveQuality ?? this.requestedQuality,
    });
  }

  private startSegmentWatcher(): void {
    if (this.listGeneration > 0) {
      this.pathsConfig.listFilePath = path.join(
        this.videoDir,
        `list-${this.listGeneration}.csv`
      );
    } else {
      this.pathsConfig.listFilePath = path.join(this.videoDir, 'list.csv');
    }
    this.listGeneration++;
    this.activeRunGeneration = this.listGeneration;
    this.listOffset = 0;
    const watcher = chokidar.watch(this.pathsConfig.listFilePath, {
      ignoreInitial: false,
      persistent: true,
    });
    this.listFileWatcher = watcher;

    const onList = () => {
      if (watcher !== this.listFileWatcher) return;
      this.processListChanges().catch(err => {
        this.logger.warn('Failed to process list changes', {
          id: this.id,
          error: err.message,
        });
      });
    };
    watcher.on('add', onList);
    watcher.on('change', onList);
    watcher.on('error', err => {
      this.logger.warn('Segment watcher error', {
        id: this.id,
        error: String(err),
      });
    });
  }

  private async finishSegmentWatcher(): Promise<void> {
    const watcher = this.listFileWatcher;
    const finishedGen = this.activeRunGeneration;
    if (!watcher) return;
    try {
      try {
        await watcher.close();
      } finally {
        await this.processListChanges(true);
        await this.reconcileExitedGenerationOrphans(finishedGen);
      }
    } catch (error) {
      this.segmentArchiveError = `Failed to flush video segment list: ${String(
        error
      )}`;
      this.logger.error(this.segmentArchiveError, { id: this.id });
    } finally {
      if (this.listFileWatcher === watcher) {
        this.listFileWatcher = null;
      }
    }
  }

  private getExternalQuarantineDir(): string {
    return path.join(process.cwd(), 'quarantine', this.id);
  }

  private async reconcileExitedGenerationOrphans(
    exitedGen: number
  ): Promise<void> {
    if (
      !exitedGen ||
      exitedGen < 1 ||
      this.ffmpeg.isRunning() ||
      this.ffmpeg.hasUnexitedProcess()
    ) {
      return;
    }
    const genPrefix = `segment_g${String(exitedGen).padStart(4, '0')}_`;
    let entries: string[] = [];
    try {
      entries = await fs.readdir(this.videoDir);
    } catch {
      return;
    }

    for (const entry of entries.sort()) {
      if (
        !entry.startsWith(genPrefix) ||
        !entry.endsWith('.mkv') ||
        entry.endsWith('.salvaged.mkv') ||
        this.knownSegments.has(entry)
      ) {
        continue;
      }
      const fullPath = path.join(this.videoDir, entry);
      const st = await fs.stat(fullPath).catch(() => null);
      if (!st) continue;

      if (st.size === 0) {
        this.knownSegments.add(entry);
        await fs.unlink(fullPath).catch(() => undefined);
        this.logger.debug(
          'Removed 0-byte orphan segment from exited generation',
          {
            id: this.id,
            filename: entry,
          }
        );
        continue;
      }

      const salvagedPath = path.join(this.videoDir, `${entry}.salvaged.mkv`);
      const salvage = await salvageCorruptMatroskaSegment(
        fullPath,
        salvagedPath
      );
      if (salvage.salvaged && salvage.probe?.durationMs) {
        try {
          await fs.rename(salvagedPath, fullPath);
        } catch (renameErr) {
          this.segmentArchiveError = sanitizeUrlQueriesInText(
            `Failed to replace salvaged orphan segment ${entry}: ${String(
              renameErr
            )}`
          );
          this.logger.error(this.segmentArchiveError, { id: this.id });
          continue;
        }
        this.knownSegments.add(entry);
        this.logger.warn(
          'Rescued unlisted orphan tail segment after FFmpeg exit',
          {
            id: this.id,
            filename: entry,
            durationMs: salvage.probe.durationMs,
          }
        );
        await this.handleNewSegment(
          entry,
          salvage.probe.durationMs / 1000,
          false
        );
      } else {
        const quarantineDir = this.getExternalQuarantineDir();
        try {
          await fs.mkdir(quarantineDir, { recursive: true });
          await fs.rename(fullPath, path.join(quarantineDir, entry));
          this.knownSegments.add(entry);
        } catch (quarantineErr) {
          this.segmentArchiveError = sanitizeUrlQueriesInText(
            `Failed to move corrupted orphan segment ${entry} to external quarantine: ${String(
              quarantineErr
            )}`
          );
          this.logger.error(this.segmentArchiveError, { id: this.id });
          continue;
        }
        this.hadRestartSinceLastSegment = true;
        this.recordCorruptedSegment(entry, 0, 'unlisted_unrecoverable_tail');
      }
    }
  }

  private recordCorruptedSegment(
    filename: string,
    durationMs: number,
    reason: string
  ): void {
    this.corruptedSegments.push({
      filename,
      durationMs,
      reason,
      at: new Date().toISOString(),
    });
    this.logger.warn('Quarantined corrupted video segment', {
      id: this.id,
      filename,
      durationMs,
      reason,
    });
    void this.jobService
      .updateMetadata(this.id, {
        corruptedSegments: this.corruptedSegments.slice(-50),
      })
      .catch(() => undefined);
  }

  private processListChanges(final = false): Promise<void> {
    const next = this.listReadChain.then(() => this.readClosedSegments(final));
    this.listReadChain = next.catch(() => undefined);
    return next;
  }

  private async readClosedSegments(final: boolean): Promise<void> {
    const stream = createReadStream(this.pathsConfig.listFilePath, {
      start: this.listOffset,
      encoding: 'utf8',
    });
    let partial = '';
    try {
      for await (const chunk of stream) {
        const lines = (partial + chunk).split('\n');
        partial = lines.pop()!;
        for (const line of lines) {
          const [filename, start, end] = line.trim().split(',');
          const duration = Number(end) - Number(start);
          if (
            !filename.endsWith('.mkv') ||
            path.basename(filename) !== filename ||
            !Number.isFinite(duration) ||
            duration <= 0
          ) {
            this.segmentArchiveError = 'Invalid FFmpeg segment list row';
            this.logger.error(this.segmentArchiveError, { id: this.id });
          } else if (!this.knownSegments.has(filename)) {
            this.knownSegments.add(filename);
            await this.handleNewSegment(
              filename,
              duration,
              !final && this.ffmpeg.isRunning()
            );
          }
          this.listOffset += Buffer.byteLength(line) + 1;
        }
      }
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code !== 'ENOENT' ||
        this.listOffset
      ) {
        throw error;
      }
    }
    if (final && partial.trim()) {
      throw new Error('Incomplete final FFmpeg segment list row');
    }
  }

  private async handleNewSegment(
    filename: string,
    durationSeconds: number,
    live = true
  ): Promise<void> {
    const localPath = path.join(this.videoDir, filename);
    const hadRestart = this.hadRestartSinceLastSegment;

    try {
      const startTimeOffsetMs = Math.round(this.mediaEndUs / 1000);
      if (Number.isFinite(durationSeconds) && durationSeconds > 0) {
        this.mediaEndUs += Math.round(durationSeconds * 1_000_000);
      }

      let stats = await fs.stat(localPath);
      if (stats.size <= 0 || durationSeconds <= 0) {
        throw new Error('Closed video segment is empty or has no duration');
      }

      let effectiveDurationSeconds = durationSeconds;
      const estimatedMs = Math.round(durationSeconds * 1000);
      const isGenFile = isGenerationSegmentFilename(filename);
      const shouldInspectIntegrity =
        isGenFile ||
        (stats.size >= 64 &&
          (estimatedMs < 6000 ||
            estimatedMs > 13500 ||
            !live ||
            hadRestart) &&
          (await hasMatroskaEbmlHeader(localPath)));

      if (shouldInspectIntegrity) {
        const needsProbe =
          !live ||
          hadRestart ||
          estimatedMs < 6000 ||
          estimatedMs > 13500 ||
          this.currentGenValidSegments === 0;
        if (needsProbe) {
          const probe = await probeMediaFile(localPath);
          if (
            probe.status === 'probe_unavailable' &&
            !probe.error?.startsWith('ENOENT:')
          ) {
            throw new Error(
              `Transient media probe failure for ${filename}: ${
                probe.error || 'probe_unavailable'
              }`
            );
          }
          if (probe.status === 'corrupt') {
            const salvagedPath = `${localPath}.salvaged.mkv`;
            const salvage = await salvageCorruptMatroskaSegment(
              localPath,
              salvagedPath
            );
            if (salvage.salvaged && salvage.probe?.durationMs) {
              await fs.rename(salvagedPath, localPath);
              stats = await fs.stat(localPath);
              effectiveDurationSeconds = salvage.probe.durationMs / 1000;
              this.mediaEndUs += Math.round(
                (effectiveDurationSeconds - durationSeconds) * 1_000_000
              );
              this.logger.warn('Salvaged corrupted video segment in-place', {
                id: this.id,
                filename,
                salvagedDurationMs: salvage.probe.durationMs,
              });
            } else {
              const quarantineDir = this.getExternalQuarantineDir();
              await fs.mkdir(quarantineDir, { recursive: true });
              await fs.rename(localPath, path.join(quarantineDir, filename));
              this.hadRestartSinceLastSegment = true;
              this.recordCorruptedSegment(
                filename,
                estimatedMs,
                probe.error || 'missing_valid_video_track'
              );
              return;
            }
          } else if (probe.status === 'ok' && estimatedMs > 13500) {
            const gapCheck = await inspectVideoPacketGaps(localPath);
            if (gapCheck && gapCheck.maxVideoGapMs > 2500) {
              this.logger.warn(
                'Detected internal video DTS/PTS jump inside segment',
                {
                  id: this.id,
                  filename,
                  csvDurationMs: estimatedMs,
                  maxVideoGapMs: gapCheck.maxVideoGapMs,
                }
              );
            }
          }
        }
      }

      const durationMs = Math.max(
        1,
        Math.round(this.mediaEndUs / 1000) - startTimeOffsetMs
      );
      const segmentIndex = this.segmentCount++;
      this.hadRestartSinceLastSegment = false;

      this.logger.debug('New video segment detected', {
        id: this.id,
        filename,
        duration: durationMs,
      });

      const parsedTs = parseVideoSegmentTimestamp(filename);
      const birthtimeMs =
        typeof stats.birthtimeMs === 'number' && stats.birthtimeMs > 0
          ? Math.round(stats.birthtimeMs)
          : 0;
      const mtimeStartMs =
        typeof stats.mtimeMs === 'number' && stats.mtimeMs > 0
          ? Math.max(0, Math.round(stats.mtimeMs - durationMs))
          : Date.now() - durationMs;
      const timestamp =
        parsedTs ?? (birthtimeMs > 0 ? birthtimeMs : mtimeStartMs);

      const existingMappedKey = this.archivedSegmentMap.get(filename);
      const archiveFilename = isGenFile
        ? formatUtcCanonicalSegmentFilename(timestamp, segmentIndex)
        : filename;
      const s3Key =
        existingMappedKey || `raw/${this.id}/video/${archiveFilename}`;
      this.archivedSegmentMap.set(filename, s3Key);
      this.segmentDurationsMs[s3Key] = durationMs;

      const segmentInfo: SegmentInfo = {
        id: this.id,
        timestamp,
        type: 'video',
        localPath,
        s3Key,
        size: stats.size,
        duration: durationMs,
      };

      this.lastSegmentTime = timestamp;
      if (live && !this.isStopping) {
        this.lastFFmpegOutputTime = Date.now();
        this.currentGenValidSegments += 1;
        this.currentGenValidDurationMs += durationMs;
        const minStableMs = Math.min(
          8000,
          Math.max(4000, this.segmentTime * 800)
        );
        if (
          this.currentGenValidDurationMs >= minStableMs ||
          (this.currentGenValidSegments >= 2 &&
            this.currentGenValidDurationMs >= 5000)
        ) {
          this.markStreamRecovered();
        }
        this.resetHeartbeatTimer();
      }

      const snapshotMap = Object.fromEntries(this.archivedSegmentMap);
      const snapshotDurations = { ...this.segmentDurationsMs };
      this.queueSegmentWrite(filename, async () => {
        await this.jobService.updateMetadata(this.id, {
          archivedSegmentMap: snapshotMap,
          segmentDurationsMs: snapshotDurations,
        });
      });

      const uploadQueue = this.bullFramework.getQueue('upload');
      if (!uploadQueue) throw new Error('Video upload queue unavailable');
      await uploadQueue.addJobToQueue(
        {
          id: this.id,
          s3Key: segmentInfo.s3Key,
          localPath: segmentInfo.localPath,
          contentType: 'video/x-matroska',
          startTimeOffsetMs,
          durationMs,
        },
        { attempts: 2 }
      );
      this.logger.debug('Upload job added', {
        id: this.id,
        s3Key: segmentInfo.s3Key,
      });

      if (this.transcriptScheduler) {
        await this.transcriptScheduler
          .scheduleForVideoSegment({
            id: this.id,
            videoS3Key: segmentInfo.s3Key,
            localVideoPath: segmentInfo.localPath,
            startTimeOffsetMs,
          })
          .catch(error => {
            this.logger.error('Failed to schedule live transcript job', {
              id: this.id,
              s3Key: segmentInfo.s3Key,
              error: error instanceof Error ? error.message : String(error),
            });
          });
      }

      this.videoSegments.push(segmentInfo.s3Key);
      this.queueSegmentWrite(filename, () =>
        this.jobService.addSegment(this.id, durationMs)
      );

      this.logger.debug('Video segment processed', {
        id: this.id,
        filename,
        s3Key,
        size: stats.size,
        duration: durationMs,
        segmentCount: this.segmentCount,
      });

      this.emit('segment', segmentInfo);
    } catch (error) {
      this.segmentArchiveError = sanitizeUrlQueriesInText(
        `Failed to archive video segment ${filename}: ${String(error)}`
      );
      this.logger.error('Failed to handle new segment', {
        id: this.id,
        filename,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private queueSegmentWrite(
    filename: string,
    write: () => Promise<void>
  ): void {
    this.metadataWriteChain = this.metadataWriteChain
      .then(write)
      .catch(error => {
        this.segmentArchiveError = sanitizeUrlQueriesInText(
          `Failed to persist video segment ${filename}: ${String(error)}`
        );
        this.logger.error(this.segmentArchiveError, { id: this.id });
      });
  }

  private async startDanmakuSidecar(generation: number): Promise<void> {
    if (this.isStopping || generation !== this.danmakuSidecarGeneration) {
      return;
    }

    try {
      let resolvedUrl = this.danmakuUrl;
      if (!resolvedUrl && this.resolveDanmakuUrl) {
        resolvedUrl = await Promise.race([
          this.resolveDanmakuUrl(),
          new Promise<string>((_, reject) => {
            const t = setTimeout(
              () => reject(new Error('Danmaku URL resolution timed out')),
              10_000
            );
            t.unref?.();
            this.danmakuResolveTimer = t;
          }),
        ]).finally(() => {
          if (this.danmakuResolveTimer) {
            clearTimeout(this.danmakuResolveTimer);
            this.danmakuResolveTimer = null;
          }
        });
      }

      if (this.isStopping || generation !== this.danmakuSidecarGeneration) {
        return;
      }

      this.danmakuUrl = resolvedUrl || '';
      if (!this.danmakuUrl) {
        this.logger.debug('Danmaku recording skipped: no danmaku URL', {
          id: this.id,
          platform: this.platform,
        });
        return;
      }

      const started = await this.danmakuManager.start(this.danmakuUrl, {
        id: this.id,
        platform: this.platform,
        roomId: this.roomId,
        outputDir: this.danmakuDir,
        segmentTime: 10,
        format: 'jsonl',
      });

      if (this.isStopping || generation !== this.danmakuSidecarGeneration) {
        await this.danmakuManager.stop(this.id).catch(() => undefined);
        return;
      }

      this.danmakuService = started;
      this.attachDanmakuEventHandlers();
      this.logger.debug('Danmaku sidecar started', { id: this.id });
    } catch (error) {
      this.logger.warn(
        'Danmaku sidecar failed to start; continuing video recording',
        {
          id: this.id,
          error: sanitizeUrlQueriesInText(
            error instanceof Error ? error.message : String(error)
          ),
        }
      );
    }
  }

  private async stopDanmaku(): Promise<void> {
    if (this.danmakuService) {
      try {
        await this.danmakuManager.stop(this.id);
        this.logger.debug('Danmaku recording stopped', { id: this.id });
      } catch (error) {
        this.logger.error('Failed to stop danmaku recording', {
          id: this.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      this.danmakuService = null;
    }
  }

  private async handleFFmpegOutput(message?: string): Promise<void> {
    if (this.isStopping) return;
    if (message) {
      this.captureMediaMetadata(message);
    }

    if (this.hasFFmpegMediaProgress(message)) {
      this.lastFFmpegOutputTime = Date.now();
      this.throttledUpdateHeartbeat();
      this.resetHeartbeatTimer();
    }

    const now = Date.now();
    if (this.statusCheckInFlight || now < this.nextStatusCheckAt) {
      return;
    }
    this.statusCheckInFlight = true;
    this.nextStatusCheckAt = now + this.recordingConfig.heartbeatInterval;
    try {
      const status = await this.readRecordingStatus();
      if (status === JOB_STATUS.STOPPING || status === JOB_STATUS.CANCELLED) {
        this.resolveEndReason?.('cancelled');
      }
    } finally {
      this.statusCheckInFlight = false;
    }
  }

  private async readRecordingStatus(): Promise<JobStatus | null | undefined> {
    try {
      if (this.jobService.findStatusById) {
        return await this.jobService.findStatusById(this.id);
      }
      return (await this.jobService.findById(this.id))?.status ?? null;
    } catch (error) {
      this.logger.warn('Failed to read recording status, will retry', {
        id: this.id,
        error: error instanceof Error ? error.name : 'unknown',
      });
      return undefined;
    }
  }

  private hasFFmpegMediaProgress(message?: string): boolean {
    if (!message) {
      return false;
    }

    const previousFrame = this.lastFFmpegFrame;
    const previousTime = this.lastFFmpegMediaTime;
    for (const match of message.matchAll(/(?:^|\s)frame=\s*(\d+)/gi)) {
      this.lastFFmpegFrame = Math.max(this.lastFFmpegFrame, Number(match[1]));
    }
    for (const match of message.matchAll(
      /(?:^|\s)time=\s*(\d{1,2}):(\d{2}):(\d{2}(?:\.\d+)?)/gi
    )) {
      const seconds =
        Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
      this.lastFFmpegMediaTime = Math.max(this.lastFFmpegMediaTime, seconds);
    }
    return (
      this.lastFFmpegFrame > previousFrame ||
      this.lastFFmpegMediaTime > previousTime
    );
  }

  private startHeartbeatCheck(): void {
    const elapsedSinceOriginalStart = Math.max(0, Date.now() - this.startTime);
    const remainingMaxMs = Math.max(
      60_000,
      this.recordingConfig.maxRecordingTime - elapsedSinceOriginalStart
    );
    this.maxDurationTimer = setTimeout(() => {
      this.logger.warn('Recording max duration reached');
      this.resolveEndReason?.('max_duration');
    }, remainingMaxMs);

    this.resetHeartbeatTimer();
  }

  private resetHeartbeatTimer(): void {
    if (this.isStopping) return;
    if (this.heartbeatTimer) {
      clearTimeout(this.heartbeatTimer);
    }

    const heartbeatTimer = setTimeout(async () => {
      const status = await this.readRecordingStatus();
      if (this.heartbeatTimer !== heartbeatTimer || this.isStopping) {
        return;
      }

      if (status === undefined) {
        this.resetHeartbeatTimer();
        return;
      }

      if (status === null) {
        this.logger.error('Job not found');
        this.resolveEndReason?.('failed');
        return;
      }

      if (status === JOB_STATUS.CANCELLED || status === JOB_STATUS.STOPPING) {
        this.resolveEndReason?.('cancelled');
        return;
      }

      if (status === JOB_STATUS.FAILED || this.recordingFailed) {
        this.resolveEndReason?.('failed');
        return;
      }

      if (this.streamRecoveryInFlight) {
        this.resetHeartbeatTimer();
        return;
      }

      await this.runStreamRecovery(generation =>
        this.recoverAfterHeartbeatTimeout(generation, heartbeatTimer)
      );
    }, this.recordingConfig.heartbeatTimeout);
    this.heartbeatTimer = heartbeatTimer;
  }

  private async recoverAfterHeartbeatTimeout(
    recoveryGeneration: number,
    heartbeatTimer: NodeJS.Timeout
  ): Promise<void> {
    const stale = () =>
      this.heartbeatTimer !== heartbeatTimer ||
      this.isStreamRecoveryCancelled(recoveryGeneration);
    if (stale()) {
      return;
    }
    const nextAttempt = Math.min(
      this.ffmpegRestartAttempts + 1,
      Recording.MAX_FFMPEG_RESTART_ATTEMPTS
    );

    try {
      this.isStreamRecoveryPendingOutput = true;
      await this.persistStreamRecoveryState({
        streamRecoveryInProgress: true,
        streamRecoveryAttempt: nextAttempt,
        streamRecoveryReason: 'heartbeat_timeout',
        streamRecoveryLastAt: new Date().toISOString(),
        streamRecoveryNextRetryAt: '',
        streamRecoveryLastError: '',
      });
      if (stale()) {
        return;
      }

      const liveStatus = await this.safeCheckLiveStatus();
      if (stale()) {
        return;
      }
      if (liveStatus && !liveStatus.isLive) {
        this.logger.info('Heartbeat timeout confirmed stream is offline', {
          id: this.id,
          platform: this.platform,
          streamerId: this.streamerId,
          roomId: liveStatus.roomId,
        });
        this.persistStreamRecoveryState({
          streamRecoveryInProgress: false,
          streamRecoveryAttempt: this.ffmpegRestartAttempts,
          streamRecoveryReason: 'heartbeat_timeout',
          streamRecoveryLastAt: new Date().toISOString(),
          streamRecoveryLastError: '',
        });
        this.isStreamRecoveryPendingOutput = false;
        this.resolveEndReason?.('completed');
        return;
      }

      try {
        await this.processListChanges();
      } catch (error) {
        this.logger.warn('Failed to flush segments before stream recovery', {
          id: this.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      if (stale() || !this.isStreamRecoveryPendingOutput) {
        return;
      }

      this.logger.warn('FFmpeg heartbeat timeout, recovering stream', {
        id: this.id,
        platform: this.platform,
        streamerId: this.streamerId,
        attempt: nextAttempt,
        maxAttempts: Recording.MAX_FFMPEG_RESTART_ATTEMPTS,
      });

      await this.ffmpeg.stop();
      if (this.isStreamRecoveryCancelled(recoveryGeneration)) {
        return;
      }
      this.scheduleFFmpegRestart(
        {
          code: null,
          signal: null,
          isNatural: false,
        },
        'heartbeat_timeout'
      );
    } catch (error) {
      if (this.isStreamRecoveryCancelled(recoveryGeneration)) {
        return;
      }
      this.logger.error('Failed to handle FFmpeg heartbeat timeout', {
        id: this.id,
        error: error instanceof Error ? error.message : String(error),
      });
      this.scheduleFFmpegRestart(
        {
          code: null,
          signal: null,
          isNatural: false,
        },
        'heartbeat_timeout'
      );
    }
  }

  private runStreamRecovery(
    operation: (generation: number) => Promise<void>
  ): Promise<void> {
    if (this.isStopping) {
      return Promise.resolve();
    }
    if (this.streamRecoveryInFlight) {
      return this.streamRecoveryInFlight;
    }

    const generation = this.streamRecoveryGeneration;
    const tracked = Promise.resolve()
      .then(() => operation(generation))
      .finally(() => {
        if (this.streamRecoveryInFlight === tracked) {
          this.streamRecoveryInFlight = null;
        }
      });
    this.streamRecoveryInFlight = tracked;
    return tracked;
  }

  private isStreamRecoveryCancelled(generation: number): boolean {
    return this.isStopping || generation !== this.streamRecoveryGeneration;
  }

  private markStreamRecovered(): void {
    if (!this.isStreamRecoveryPendingOutput) {
      return;
    }

    this.isStreamRecoveryPendingOutput = false;
    this.ffmpegRestartAttempts = 0;
    this.cooldownWaitAttempts = 0;
    this.recoveryWindowStartedAt = 0;
    this.persistStreamRecoveryState({
      streamRecoveryInProgress: false,
      streamRecoveryAttempt: 0,
      streamRecoveryCooldownAttempt: 0,
      streamRecoveryReason: '',
      streamRecoveryLastAt: new Date().toISOString(),
      streamRecoveryNextRetryAt: '',
      streamRecoveryLastError: '',
      lastFFmpegOutputTime: this.lastFFmpegOutputTime,
    });
  }

  private persistStreamRecoveryState(
    metadata: Record<string, any>
  ): Promise<void> {
    return this.queueStreamRecoveryStateUpdate(metadata).catch(error => {
      this.logger.error('Failed to update stream recovery metadata', {
        id: this.id,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  private queueStreamRecoveryStateUpdate(
    metadata: Record<string, any>
  ): Promise<void> {
    const update = this.streamRecoveryStateUpdate
      .catch(() => undefined)
      .then(() => this.jobService.updateMetadata(this.id, metadata));
    this.streamRecoveryStateUpdate = update;
    return update;
  }

  private resolveEndReason: ((reason: RecordingEndReason) => void) | null =
    null;

  private updateHeartbeatMetadata(): void {
    this.jobService
      .updateMetadata(this.id, {
        lastFFmpegOutputTime: this.lastFFmpegOutputTime,
        recordedSegments: this.segmentCount,
        lastSegmentTime: this.lastSegmentTime,
      })
      .catch(err => {
        this.logger.error('Failed to update heartbeat metadata', {
          id: this.id,
          error: err instanceof Error ? err.message : String(err),
        });
      });
  }

  private captureMediaMetadata(message: string): void {
    const videoStreamMatch = message.match(
      /Video:\s*([^,\s]+).*?(\d{2,5}x\d{2,5})(?:[^,\n]*,\s*(\d+)\s*kb\/s)?/i
    );

    if (!videoStreamMatch) {
      return;
    }

    const [, codec, resolution, bitrate] = videoStreamMatch;
    this.jobService
      .updateMetadata(this.id, {
        codec,
        resolution,
        bitrate: bitrate ? Number(bitrate) : undefined,
      })
      .catch(err => {
        this.logger.error('Failed to update media metadata', {
          id: this.id,
          error: err instanceof Error ? err.message : String(err),
        });
      });
  }

  private waitForCompletion(): Promise<RecordingEndReason> {
    return new Promise(resolve => {
      this.resolveEndReason = (reason: RecordingEndReason) => {
        if (this.heartbeatTimer) {
          clearTimeout(this.heartbeatTimer);
          this.heartbeatTimer = null;
        }
        if (this.maxDurationTimer) {
          clearTimeout(this.maxDurationTimer);
          this.maxDurationTimer = null;
        }
        this.throttledUpdateHeartbeat.cancel();
        this.resolveEndReason = null;
        resolve(reason);
      };
    });
  }

  private setupEventHandlers(): void {
    if (this.highlightService) {
      this.highlightEndedHandler = async (event: any) => {
        try {
          this.logger.info('Highlight detected', {
            id: this.id,
            highlightId: event.highlightId,
          });

          await this.jobService.addHighlight(this.id, event.highlight);
        } catch (error) {
          this.logger.error('Failed to save highlight', {
            id: this.id,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      };
      this.highlightService.on('highlight:ended', this.highlightEndedHandler);
    }

    this.attachDanmakuEventHandlers();
  }

  private attachDanmakuEventHandlers(): void {
    if (!this.danmakuService || this.danmakuSegmentHandler) {
      return;
    }

    this.danmakuSegmentHandler = async (segment: any) => {
      try {
        const segmentFilename =
          typeof segment.s3Key === 'string'
            ? path.basename(segment.s3Key)
            : path.basename(segment.localPath || `${Date.now()}.jsonl`);
        const segmentId = segmentFilename.replace(/\.[^.]+$/, '');
        const s3Key =
          typeof segment.s3Key === 'string'
            ? segment.s3Key
            : `danmaku/${this.id}/${segmentFilename}`;

        this.logger.debug('Danmaku segment completed', {
          id: this.id,
          segmentId,
        });

        const danmakuUploadQueue =
          this.bullFramework.getQueue('danmaku-upload');
        if (danmakuUploadQueue) {
          await danmakuUploadQueue.addJobToQueue(
            {
              id: this.id,
              segmentId,
              s3Key,
              localPath: segment.localPath,
            },
            {
              attempts: 2,
            }
          );
        }

        this.danmakuSegments.push(s3Key);
      } catch (error) {
        this.logger.error('Failed to process danmaku segment', {
          id: this.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    };
    this.danmakuService.on('segment', this.danmakuSegmentHandler);

    this.danmakuMessageHandler = (message: any) => {
      const relativeTimestamp = Date.now() - this.startTime;
      this.highlightService?.handleDanmaku(message, relativeTimestamp);
    };
    this.danmakuService.on('message', this.danmakuMessageHandler);

    this.danmakuErrorHandler = (error: Error) => {
      this.logger.error('Danmaku error', {
        id: this.id,
        error: error.message,
      });
    };
    this.danmakuService.on('error', this.danmakuErrorHandler);
  }

  private async scheduleCleanup(targetPath = this.outputDir): Promise<void> {
    const cleanupQueue = this.bullFramework.getQueue('cleanup');
    if (!cleanupQueue) {
      this.logger.warn('Cleanup queue not found', { id: this.id });
      return;
    }

    try {
      await cleanupQueue.addJobToQueue(
        {
          id: this.id,
          localPath: targetPath,
        },
        {
          delay: 10 * 60 * 1000,
        }
      );

      this.logger.info('Cleanup job scheduled', {
        id: this.id,
        delayMs: 10 * 60 * 1000,
        videoSegments: this.videoSegments.length,
        danmakuSegments: this.danmakuSegments.length,
      });
    } catch (error) {
      this.logger.error('Failed to schedule cleanup', {
        id: this.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private cleanup(): void {
    if (this.ffmpegExitHandler) {
      this.ffmpeg.off(FFmpegService.EVENT_EXIT, this.ffmpegExitHandler);
      this.ffmpegExitHandler = null;
    }
    if (this.ffmpegStreamExpiredHandler) {
      this.ffmpeg.off(
        FFmpegService.EVENT_STREAM_EXPIRED,
        this.ffmpegStreamExpiredHandler
      );
      this.ffmpegStreamExpiredHandler = null;
    }

    if (this.highlightService && this.highlightEndedHandler) {
      this.highlightService.off('highlight:ended', this.highlightEndedHandler);
      this.highlightEndedHandler = null;
    }

    if (this.danmakuService) {
      if (this.danmakuSegmentHandler) {
        this.danmakuService.off('segment', this.danmakuSegmentHandler);
        this.danmakuSegmentHandler = null;
      }
      if (this.danmakuMessageHandler) {
        this.danmakuService.off('message', this.danmakuMessageHandler);
        this.danmakuMessageHandler = null;
      }
      if (this.danmakuErrorHandler) {
        this.danmakuService.off('error', this.danmakuErrorHandler);
        this.danmakuErrorHandler = null;
      }
    }
  }

  private async waitForUploadsToSettle(): Promise<UploadSettlementSummary> {
    const timeoutMs = 10 * 60 * 1000;
    const pollIntervalMs = 2000;
    const startedAt = Date.now();
    let lastProgressLogAt = 0;

    while (true) {
      const currentJob = await this.jobService.findById(this.id);
      if (!currentJob) {
        return {
          expectedVideoSegments: this.videoSegments.length,
          uploadedVideoSegments: 0,
          failedVideoSegments: this.videoSegments.length,
          expectedDanmakuSegments: this.danmakuSegments.length,
          uploadedDanmakuSegments: 0,
          failedDanmakuSegments: this.danmakuSegments.length,
          videoSettled: false,
          danmakuSettled: false,
          settled: false,
          timedOut: true,
        };
      }

      const uploadedVideoSegments = (
        currentJob.metadata?.uploadedSegments || []
      ).filter((k: string) => typeof k === 'string' && k.includes('/video/'));
      const failedVideoSegments =
        currentJob.metadata?.failedVideoSegments || [];
      const uploadedDanmakuSegments =
        currentJob.metadata?.uploadedDanmakuSegments || [];
      const failedDanmakuSegments =
        currentJob.metadata?.failedDanmakuSegments || [];

      const expectedVideoSet = new Set(this.videoSegments);
      const uploadedVideoSet = new Set(uploadedVideoSegments);
      const failedVideoSet = new Set(failedVideoSegments);
      let coveredExpectedVideo = 0;
      let failedExpectedVideo = 0;
      for (const expectedKey of expectedVideoSet) {
        if (uploadedVideoSet.has(expectedKey)) {
          coveredExpectedVideo += 1;
        } else if (failedVideoSet.has(expectedKey)) {
          failedExpectedVideo += 1;
        }
      }
      const effectiveFailedVideoCount = Math.max(
        failedVideoSegments.length,
        failedExpectedVideo
      );

      const videoTerminal =
        coveredExpectedVideo + failedExpectedVideo >= expectedVideoSet.size;

      const videoSettled =
        !this.hasUnresolvedResumeSegments &&
        !this.ffmpeg.hasUnexitedProcess() &&
        coveredExpectedVideo >= expectedVideoSet.size &&
        effectiveFailedVideoCount === 0;
      const danmakuSettled =
        uploadedDanmakuSegments.length >= this.danmakuSegments.length &&
        failedDanmakuSegments.length === 0;

      const summary: UploadSettlementSummary = {
        expectedVideoSegments: expectedVideoSet.size,
        uploadedVideoSegments: coveredExpectedVideo,
        failedVideoSegments: effectiveFailedVideoCount,
        expectedDanmakuSegments: this.danmakuSegments.length,
        uploadedDanmakuSegments: uploadedDanmakuSegments.length,
        failedDanmakuSegments: failedDanmakuSegments.length,
        videoSettled,
        danmakuSettled,
        settled: videoTerminal,
        timedOut: false,
      };

      if (videoTerminal) {
        return summary;
      }

      if (Date.now() - startedAt >= timeoutMs) {
        return {
          ...summary,
          timedOut: true,
        };
      }

      if (Date.now() - lastProgressLogAt >= 30000) {
        this.logger.info('Waiting for upload jobs to settle', {
          id: this.id,
          summary,
        });
        lastProgressLogAt = Date.now();
      }

      await new Promise(resolve => setTimeout(resolve, pollIntervalMs));
    }
  }

  private getFinalStatus(
    reason: RecordingEndReason,
    uploadSummary?: UploadSettlementSummary
  ): JOB_STATUS {
    if (reason === 'cancelled') return JOB_STATUS.CANCELLED;
    if (
      !this.failureReason &&
      (reason === 'heartbeat_timeout' || reason === 'ffmpeg_error')
    ) {
      this.failureReason =
        reason === 'heartbeat_timeout'
          ? 'FFmpeg heartbeat timed out while recording'
          : 'FFmpeg exited unexpectedly and retry limit was reached';
    }
    if (!this.failureReason && reason === 'stream_refresh_failed') {
      this.failureReason =
        'Stream URL refresh failed and live status could not be confirmed';
    }
    if (
      reason === 'failed' ||
      reason === 'heartbeat_timeout' ||
      reason === 'ffmpeg_error' ||
      reason === 'stream_refresh_failed' ||
      this.recordingFailed ||
      uploadSummary?.timedOut ||
      (uploadSummary?.failedVideoSegments || 0) > 0
    ) {
      return JOB_STATUS.FAILED;
    }
    return JOB_STATUS.COMPLETED;
  }

  private shouldLogAbnormalRecorderExit(
    reason: RecordingEndReason,
    finalStatus: JOB_STATUS,
    uploadSummary: UploadSettlementSummary
  ): boolean {
    return (
      finalStatus === JOB_STATUS.FAILED ||
      reason === 'failed' ||
      reason === 'heartbeat_timeout' ||
      reason === 'ffmpeg_error' ||
      reason === 'stream_refresh_failed' ||
      reason === 'max_duration' ||
      uploadSummary.timedOut
    );
  }

  private logAbnormalRecorderExit(
    reason: RecordingEndReason,
    finalStatus: JOB_STATUS,
    uploadSummary: UploadSettlementSummary
  ): void {
    const endTime = Date.now();

    this.ffmpegFailureLogger?.error('Recorder abnormal exit', {
      id: this.id,
      jobId: this.jobId,
      platform: this.platform,
      streamerId: this.streamerId,
      roomId: this.roomId,
      reason,
      finalStatus,
      failureReason: this.failureReason,
      recordingFailed: this.recordingFailed,
      status: this.status,
      startTime: this.startTime,
      endTime,
      durationMs: endTime - this.startTime,
      streamUrl: sanitizeStreamUrl(this.streamUrl),
      danmakuUrl: this.danmakuUrl ? sanitizeStreamUrl(this.danmakuUrl) : '',
      requestedQuality: this.requestedQuality,
      effectiveQuality: this.effectiveQuality,
      qualityApplied: this.qualityApplied,
      qualityNote: this.qualityNote,
      outputDir: this.outputDir,
      videoDir: this.videoDir,
      danmakuDir: this.danmakuDir,
      listFilePath: this.pathsConfig.listFilePath,
      ffmpegRestartAttempts: this.ffmpegRestartAttempts,
      lastFFmpegOutputTime: this.lastFFmpegOutputTime,
      segmentCount: this.segmentCount,
      videoSegments: this.videoSegments.length,
      danmakuSegments: this.danmakuSegments.length,
      uploadSummary,
    });
  }
}
