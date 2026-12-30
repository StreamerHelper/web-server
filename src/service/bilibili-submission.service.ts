import { mergeAndVerifyVideoSegments } from '../utils/media-probe';
import { videoDurationByMetadata } from '../utils/video-segments';
import {
  ILogger,
  Inject,
  Logger,
  Provide,
  Scope,
  ScopeEnum,
} from '@midwayjs/core';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import {
  BilibiliSubmissionEntity,
  PartStatus,
  SubmissionPart,
  SubmissionStatus,
} from '../entity/bilibili-submission.entity';
import { BilibiliSubmissionRepository } from '../repository/bilibili-submission.repository';
import {
  hasUploadReceipt,
  requireUnsubmittedVod,
  SubmissionPlan,
  SubmissionRequestError,
} from '../utils/submission-dispatch';
import { BilibiliCredentialRepository } from '../repository/bilibili-credential.repository';
import {
  BilibiliUploadOptions,
  BilibiliUploadedPart,
  BilibiliUploadService,
  VideoPart,
} from './bilibili-upload.service';
import { FFmpegService } from './ffmpeg.service';
import { StorageService } from './storage.service';
import {
  downloadVideoSegment,
  EmptyVideoSegmentError,
} from '../utils/video-file';
import { JobService } from './job.service';
import type { Job } from '../entity/job.entity';
import {
  LEGACY_SEGMENT_DURATION_MS,
  orderJobSegmentKeys,
  planSubmissionChunks,
} from '../utils/submission-segments';
import {
  JobLiveSessionSummary,
  LiveSessionContext,
  LiveSessionService,
} from './live-session.service';
import { CoverGeneratorService } from './cover-generator.service';
import { SubmissionTemplateService } from './submission-template.service';
import { StreamerService } from './streamer.service';
import { buildPlatformRoomUrl } from '../utils/platform-room-url';
import { BilibiliCollectionBinding, JOB_STATUS } from '../interface';
import { BilibiliSeasonService } from './bilibili-season.service';
import { BilibiliPartitionService } from './bilibili-partition.service';
import { TranscriptMessage, TranscriptSegmentInfo } from '../interface/data';
import {
  formatTranscriptMessages,
  sanitizeSubtitleText,
  SUBTITLE_BURN_IN_FORCE_STYLE,
} from '../utils/transcript-format';
import {
  formatDateTimeInTimeZone,
  parseVideoSegmentDate,
} from '../utils/video-segment-time';

const PART_DURATION_SECONDS = 3600;
const BILIBILI_COPYRIGHT_REPRINT = 2;
const REGENERATE_RESTORE_TIMEOUT_MS = 12000;
const DEFAULT_MAX_MERGED_PART_FILE_SIZE_BYTES = 8 * 1024 * 1024 * 1024;

interface MergedPartFile {
  filePath: string;
  duration: number;
  fileSize: number;
}

export interface CreateSubmissionInput {
  jobId: string;
  liveSessionId?: string;
  /**
   * 默认启用（true）：以真实直播场次为维度聚合多段断续录播为多 P，
   * 若同场次已有稿件则自动将新录播作为新分 P 追加到同一稿件下。
   */
  mergeIntoSession?: boolean;
  parts?: SubmissionPart[];
  title?: string;
  description?: string;
  tags?: string[];
  humanType2?: number;
  burnInSubtitles?: boolean;
  cover?: string;
  copyright?: number;
  source?: string;
  dynamic?: string;
  collection?: BilibiliCollectionBinding;
}

/**
 * B站投稿服务（单账号开源版 + 同场 LiveSession 多 P 合并与失败安全重试）
 */
@Provide()
@Scope(ScopeEnum.Singleton)
export class BilibiliSubmissionService {
  @Logger()
  private logger: ILogger;

  @Inject()
  private submissionRepository: BilibiliSubmissionRepository;

  @Inject()
  private uploadService: BilibiliUploadService;

  @Inject()
  private storageService: StorageService;

  @Inject()
  private jobService: JobService;

  @Inject()
  private streamerService: StreamerService;

  @Inject()
  private submissionTemplateService: SubmissionTemplateService;

  @Inject()
  private bilibiliSeasonService: BilibiliSeasonService;

  @Inject()
  private bilibiliPartitionService: BilibiliPartitionService;

  @Inject()
  private credentialRepository?: BilibiliCredentialRepository;

  @Inject()
  private liveSessionService?: LiveSessionService;

  @Inject()
  private coverGeneratorService?: CoverGeneratorService;

  async createSubmission(
    input: CreateSubmissionInput
  ): Promise<BilibiliSubmissionEntity> {
    return (await this.planSubmission(input)).submission;
  }

  /** 保留本次实际新增的分 P 数量，不能靠旧稿的状态判断是否新入队。 */
  async planSubmission(input: CreateSubmissionInput): Promise<SubmissionPlan> {
    const job = await this.jobService.findByJobId(input.jobId);
    if (!job) {
      throw new Error(`Job not found: ${input.jobId}`);
    }

    const shouldMergeIntoSession = input.mergeIntoSession !== false;

    let explicitCtx: LiveSessionContext | null = null;
    if (shouldMergeIntoSession && input.liveSessionId) {
      explicitCtx =
        (await this.liveSessionService?.getSessionContextById(
          input.liveSessionId
        )) || null;
      if (
        !explicitCtx ||
        !explicitCtx.orderedJobs.some(
          item => item.job.id === job.id || item.job.jobId === job.jobId
        )
      ) {
        throw new Error(
          `[SESSION_JOB_MISMATCH] Specified liveSessionId (${input.liveSessionId}) does not contain job ${job.jobId}`
        );
      }
    }

    const sessionCtx = shouldMergeIntoSession
      ? explicitCtx ||
        (await this.liveSessionService?.getSessionContextByJob(job)) ||
        null
      : null;

    const streamer = await this.streamerService.findByStreamerId(
      job.streamerId
    );
    const streamerName = job.streamerName || streamer?.name;
    const uploadSettings = streamer?.uploadSettings || {};
    const burnInSubtitles = Boolean(
      input.burnInSubtitles ?? uploadSettings.burnInSubtitles
    );

    const siblingJobIds = sessionCtx
      ? sessionCtx.orderedJobs.map(item => item.job.jobId)
      : [];
    const existingSessionSubmission =
      sessionCtx &&
      typeof this.submissionRepository.findPrimaryVodSubmissionForSession ===
        'function'
        ? await this.submissionRepository.findPrimaryVodSubmissionForSession(
            sessionCtx.session.id,
            siblingJobIds
          )
        : null;

    if (sessionCtx && existingSessionSubmission) {
      const candidateParts = input.parts
        ? this.normalizeSubmissionParts(input.parts).map(part =>
            this.buildSubmissionPart(
              part.s3Keys,
              part.index,
              PartStatus.PENDING,
              part.rhythmIntervalMinutes,
              {
                ...part,
                jobId: part.jobId || job.jobId,
                liveSessionPartIndex:
                  part.liveSessionPartIndex ?? sessionCtx.targetPartIndex,
                burnInSubtitles: part.burnInSubtitles ?? burnInSubtitles,
              }
            )
          )
        : await this.planSessionCandidateParts(
            sessionCtx,
            job.jobId,
            burnInSubtitles,
            existingSessionSubmission.parts
          );

      const appended =
        typeof this.submissionRepository.appendPartsAtomically === 'function'
          ? await this.submissionRepository.appendPartsAtomically(
              existingSessionSubmission.id,
              () => candidateParts
            )
          : {
              submission: existingSessionSubmission,
              addedParts: [],
              shouldEnqueue: false,
            };

      await this.liveSessionService?.linkSubmissionToSession(
        appended.submission.id,
        sessionCtx.session.id,
        'vod'
      );

      this.logger.info(
        'Appended session recording parts to existing submission',
        {
          jobId: input.jobId,
          liveSessionId: sessionCtx.session.id,
          submissionId: appended.submission.id,
          bvid: appended.submission.bvid || null,
          addedParts: appended.addedParts.length,
          totalParts: appended.submission.totalParts,
        }
      );

      return {
        submission: appended.submission,
        addedPartsCount: appended.addedParts.length,
        shouldEnqueue: appended.shouldEnqueue,
      };
    }

    let plannedParts: SubmissionPart[];
    let totalSegmentsCount = 0;

    if (input.parts) {
      plannedParts = this.normalizeSubmissionParts(input.parts).map(part =>
        this.buildSubmissionPart(
          part.s3Keys,
          part.index,
          part.status,
          part.rhythmIntervalMinutes,
          {
            ...part,
            jobId: part.jobId || job.jobId,
            ...(sessionCtx?.targetPartIndex
              ? {
                  liveSessionPartIndex:
                    part.liveSessionPartIndex ?? sessionCtx.targetPartIndex,
                }
              : {}),
            ...(burnInSubtitles ? { burnInSubtitles: true } : {}),
          }
        )
      );
      totalSegmentsCount = plannedParts.reduce(
        (sum, p) => sum + (p.s3Keys?.length || 0),
        0
      );
    } else if (sessionCtx && sessionCtx.orderedJobs.length > 0) {
      plannedParts = await this.planSessionCandidateParts(
        sessionCtx,
        job.jobId,
        burnInSubtitles
      );
      totalSegmentsCount = plannedParts.reduce(
        (sum, p) => sum + (p.s3Keys?.length || 0),
        0
      );
      if (plannedParts.length === 0) {
        throw new Error(
          'No uploaded video segments found in this live session'
        );
      }
    } else {
      if (
        !job.metadata?.uploadedSegments ||
        job.metadata.uploadedSegments.length === 0
      ) {
        throw new Error('No uploaded segments found for this job');
      }

      const s3Keys = job.metadata.uploadedSegments.filter(key =>
        key.includes('/video/')
      );
      if (s3Keys.length === 0) {
        throw new Error('No video segments found');
      }

      totalSegmentsCount = s3Keys.length;
      const rawParts = await this.planParts(job, s3Keys);
      plannedParts = burnInSubtitles
        ? rawParts.map(part =>
            this.buildSubmissionPart(
              part.s3Keys,
              part.index,
              part.status,
              part.rhythmIntervalMinutes,
              {
                ...part,
                burnInSubtitles: true,
              }
            )
          )
        : rawParts;
    }

    const anchorJob =
      sessionCtx?.orderedJobs.find(item =>
        (item.job.metadata?.uploadedSegments || []).some((k: string) =>
          k.includes('/video/')
        )
      )?.job || job;

    const title = this.submissionTemplateService.resolveTitle(
      input.title ?? uploadSettings.title,
      {
        streamerName,
        roomName: anchorJob.roomName || job.roomName,
        startedAt:
          anchorJob.startTime ||
          sessionCtx?.session.startedAt ||
          job.startTime ||
          job.createdAt,
      }
    );
    const description = input.description ?? uploadSettings.description ?? '';
    const tags = input.tags ?? uploadSettings.tags ?? [];
    const tid = this.submissionTemplateService.resolveTid(undefined);
    const humanType2 = this.bilibiliPartitionService.resolveHumanType2(
      input.humanType2 ?? uploadSettings.humanType2
    );
    const collection = this.resolveCollectionBinding(
      input.collection ?? uploadSettings.collection
    );
    let cover =
      input.cover ??
      anchorJob.coverPath ??
      job.coverPath ??
      streamer?.coverPath ??
      undefined;

    const vodCoverCfg = uploadSettings.coverConfig || null;
    if (
      !input.cover &&
      cover &&
      vodCoverCfg?.titleOverlayEnabled &&
      this.coverGeneratorService
    ) {
      const tmpCoverPath = path.join(
        os.tmpdir(),
        `vod-cover-${anchorJob.id}-${Date.now()}.jpg`
      );
      try {
        const templateCtx = {
          streamerName,
          roomName: anchorJob.roomName || job.roomName,
          startedAt:
            sessionCtx?.session.startedAt || job.startTime || job.createdAt,
        };
        const coverTitle = vodCoverCfg.titleTemplate?.trim()
          ? this.submissionTemplateService.renderTemplate(
              vodCoverCfg.titleTemplate,
              templateCtx
            )
          : title;
        const composed = await this.coverGeneratorService.generateCover({
          coverConfig: vodCoverCfg,
          customCoverS3Key: cover,
          titleText: coverTitle,
          eyebrowText: vodCoverCfg.eyebrowTemplate?.trim()
            ? this.submissionTemplateService.renderTemplate(
                vodCoverCfg.eyebrowTemplate,
                templateCtx
              )
            : undefined,
          outputLocalPath: tmpCoverPath,
        });
        if (composed) {
          const bytes = await fs.readFile(tmpCoverPath);
          const composedKey = `submissions/${
            anchorJob.jobId
          }/cover_${Date.now()}.jpg`;
          await this.storageService.upload(composedKey, bytes, 'image/jpeg');
          cover = composedKey;
        }
      } catch (err) {
        this.logger.warn('Failed to compose VOD cover with title overlay', {
          jobId: anchorJob.jobId,
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        await fs.rm(tmpCoverPath, { force: true }).catch(() => {});
      }
    }

    const source =
      this.normalizeSource(input.source) ||
      buildPlatformRoomUrl(job.platform, job.roomId) ||
      buildPlatformRoomUrl(streamer?.platform, streamer?.roomId);

    const parts = plannedParts;

    this.logger.info('Creating submission', {
      jobId: anchorJob.jobId || input.jobId,
      liveSessionId: sessionCtx?.session.id ?? null,
      totalSegments: totalSegmentsCount,
      totalParts: parts.length,
    });

    const submission = await this.submissionRepository.create({
      jobId: anchorJob.jobId || input.jobId,
      title,
      description,
      tags,
      tid,
      humanType2,
      cover,
      copyright: BILIBILI_COPYRIGHT_REPRINT,
      source,
      dynamic: input.dynamic,
      collectionAutoAdd: collection.autoAdd,
      collectionSeasonId: collection.seasonId,
      collectionSectionId: collection.sectionId,
      collectionSeasonTitle: collection.seasonTitle,
      collectionSectionTitle: collection.sectionTitle,
      status: SubmissionStatus.PENDING,
      parts,
      totalParts: parts.length,
      completedParts: 0,
    });

    if (sessionCtx && submission?.id) {
      await this.liveSessionService?.linkSubmissionToSession(
        submission.id,
        sessionCtx.session.id,
        'vod'
      );
    }

    return { submission, addedPartsCount: parts.length, shouldEnqueue: true };
  }

  /** 仅恢复尚未上传完的原录播。全 P 已上传而无 BV 时，远端可能已收稿，拒绝静默重投。 */
  async planFailedVodRetry(id: string): Promise<SubmissionPlan> {
    const sub = await this.submissionRepository.findById(id);
    if (!sub) {
      throw new SubmissionRequestError('找不到这条投稿记录', 404);
    }
    if (sub.status !== SubmissionStatus.FAILED) {
      throw new SubmissionRequestError(
        '只能重试失败的录播稿件，请刷新投稿状态'
      );
    }
    if (sub.bvid) {
      throw new SubmissionRequestError(
        '稿件已有 B 站回执，请核对原稿，避免重复投稿'
      );
    }
    requireUnsubmittedVod(sub);
    if (!sub.parts?.length || sub.parts.length !== sub.totalParts) {
      throw new SubmissionRequestError('分 P 记录不完整，无法补投');
    }
    const parts = sub.parts.map(part => {
      const uploaded = hasUploadReceipt(part);
      if (!uploaded && !part.s3Keys?.length) {
        throw new SubmissionRequestError(
          `P${part.index} 缺少原始分片，无法补投`
        );
      }
      return {
        ...part,
        status: uploaded ? PartStatus.COMPLETED : PartStatus.PENDING,
        error: undefined,
      };
    });
    const completedParts = parts.filter(
      p => p.status === PartStatus.COMPLETED
    ).length;

    if (this.credentialRepository) {
      const credential = await this.credentialRepository.findValid();
      if (!credential) {
        throw new SubmissionRequestError(
          'B 站账号登录已失效，请先在设置中重新登录 B 站账号'
        );
      }
    }

    if (!(await this.submissionRepository.claimFailedVodRetry(sub, parts))) {
      throw new SubmissionRequestError(
        '投稿状态已更新，请刷新查看进度，勿重复提交'
      );
    }
    return {
      submission: {
        ...sub,
        status: SubmissionStatus.PENDING,
        parts,
        completedParts,
        lastError: null,
      },
      addedPartsCount: 0,
      shouldEnqueue: true,
    };
  }

  /**
   * 扫描所属真实直播场次内尚未纳入稿件的新完成录播段，并追加为新分 P
   */
  async syncSessionSubmissionParts(
    submissionId: string
  ): Promise<SubmissionPlan> {
    const submission = await this.submissionRepository.findById(submissionId);
    if (!submission) {
      throw new Error(`Submission not found: ${submissionId}`);
    }

    const fallbackMap = new Map([[submission.id, submission.jobId]]);
    const sessionSummaries =
      await this.liveSessionService?.getSessionSummariesBySubmissionIds(
        [submission.id],
        fallbackMap
      );
    const sessionSummary = sessionSummaries?.get(submission.id);
    const sessionCtx = sessionSummary
      ? await this.liveSessionService?.getSessionContextById(sessionSummary.id)
      : await this.liveSessionService?.getSessionContextByJob(submission.jobId);

    if (!sessionCtx) {
      return { submission, addedPartsCount: 0, shouldEnqueue: false };
    }

    const burnInSubtitles = Boolean(
      (submission.parts || []).some(p => p.burnInSubtitles)
    );
    const candidateParts = await this.planSessionCandidateParts(
      sessionCtx,
      undefined,
      burnInSubtitles,
      submission.parts
    );

    const appended = await this.submissionRepository.appendPartsAtomically(
      submission.id,
      () => candidateParts
    );
    await this.liveSessionService?.linkSubmissionToSession(
      submission.id,
      sessionCtx.session.id,
      'vod'
    );

    return {
      submission: appended.submission,
      addedPartsCount: appended.addedParts.length,
      shouldEnqueue: appended.shouldEnqueue,
    };
  }

  private extractJobUuidFromS3Key(s3Key?: string): string | null {
    if (!s3Key) return null;
    const match = s3Key.match(/^raw\/([^/]+)\/video\//);
    return match?.[1] || null;
  }

  private hasMultipleSourceJobPrefixes(s3Keys: string[]): boolean {
    const prefixes = new Set<string>();
    for (const key of s3Keys) {
      const jid = this.extractJobUuidFromS3Key(key);
      if (jid) {
        prefixes.add(jid);
        if (prefixes.size > 1) {
          return true;
        }
      }
    }
    return false;
  }

  private isJobEligibleForAutoSessionInclusion(segJob: Job): boolean {
    if (
      segJob.status === JOB_STATUS.CANCELLED ||
      segJob.metadata?.endReason === 'cancelled'
    ) {
      return false;
    }
    if (segJob.status === JOB_STATUS.COMPLETED) {
      return segJob.metadata?.videoSettled !== false;
    }
    if (segJob.status === JOB_STATUS.FAILED) {
      const endReason = String(segJob.metadata?.endReason || '');
      const eligibleDropReason =
        endReason === 'heartbeat_timeout' ||
        endReason === 'ffmpeg_error' ||
        endReason === 'stream_refresh_failed';
      return (
        segJob.metadata?.videoSettled === true &&
        Boolean(segJob.metadata?.confirmedOfflineAfterDrop) &&
        eligibleDropReason
      );
    }
    return false;
  }

  private async planSessionCandidateParts(
    sessionCtx: LiveSessionContext,
    explicitTargetJobId?: string,
    burnInSubtitles = false,
    existingParts: SubmissionPart[] = []
  ): Promise<SubmissionPart[]> {
    const planned = new Set(existingParts.flatMap(part => part.s3Keys || []));
    const candidateParts: SubmissionPart[] = [];
    let partIndex = 1;

    for (const {
      job: segJob,
      partIndex: segPartIndex,
    } of sessionCtx.orderedJobs) {
      if (segJob.metadata?.storageDeleted) {
        continue;
      }
      const isTarget = Boolean(
        explicitTargetJobId && segJob.jobId === explicitTargetJobId
      );
      if (!isTarget && !this.isJobEligibleForAutoSessionInclusion(segJob)) {
        continue;
      }

      const rawVideoKeys = (segJob.metadata?.uploadedSegments || []).filter(
        (key: string) => key.includes('/video/') && !planned.has(key)
      );
      if (rawVideoKeys.length === 0) {
        continue;
      }

      const chunks = await planSubmissionChunks(
        segJob,
        rawVideoKeys,
        PART_DURATION_SECONDS * 1000,
        true
      );
      for (const chunk of chunks) {
        candidateParts.push(
          this.buildSubmissionPart(
            chunk.keys,
            partIndex++,
            PartStatus.PENDING,
            undefined,
            {
              jobId: segJob.jobId,
              ...(chunk.sourceJobIds && chunk.sourceJobIds.length > 1
                ? { sourceJobIds: chunk.sourceJobIds, preserveKeyOrder: true }
                : {}),
              duration: chunk.duration,
              liveSessionPartIndex: segPartIndex,
              ...(burnInSubtitles ? { burnInSubtitles: true } : {}),
            }
          )
        );
      }
    }

    return candidateParts;
  }

  private async planParts(
    job: Job,
    s3Keys: string[]
  ): Promise<SubmissionPart[]> {
    const chunks = await planSubmissionChunks(
      job,
      s3Keys,
      PART_DURATION_SECONDS * 1000,
      true
    );
    return chunks.map(({ keys, duration, preserveKeyOrder }, index) =>
      this.buildSubmissionPart(keys, index + 1, PartStatus.PENDING, undefined, {
        duration,
        preserveKeyOrder,
      })
    );
  }

  normalizeSubmissionParts(parts: SubmissionPart[]): SubmissionPart[] {
    return parts.map((part, index) =>
      this.buildSubmissionPart(
        part.s3Keys,
        index + 1,
        part.status,
        part.rhythmIntervalMinutes,
        part
      )
    );
  }

  buildSubmissionPart(
    s3Keys: string[],
    index: number,
    status: PartStatus = PartStatus.PENDING,
    rhythmIntervalMinutes?: number,
    data: Partial<SubmissionPart> = {}
  ): SubmissionPart {
    const shouldPreserveOrder =
      Boolean(data.preserveKeyOrder) ||
      this.hasMultipleSourceJobPrefixes(s3Keys);
    const orderedKeys = shouldPreserveOrder
      ? [...s3Keys]
      : orderJobSegmentKeys(s3Keys);
    const firstKey = orderedKeys[0];
    const lastKey = orderedKeys[orderedKeys.length - 1];
    const startedAt = parseVideoSegmentDate(firstKey);
    const endedAt = parseVideoSegmentDate(lastKey);

    return {
      ...data,
      index,
      title: data.title || this.formatPartTitleFromS3Key(firstKey),
      s3Keys: orderedKeys,
      ...(shouldPreserveOrder ? { preserveKeyOrder: true } : {}),
      status,
      rhythmIntervalMinutes,
      burnInSubtitles: data.burnInSubtitles,
      startedAt: data.startedAt || startedAt?.toISOString(),
      endedAt: data.endedAt || endedAt?.toISOString(),
      duration:
        data.duration ?? orderedKeys.length * LEGACY_SEGMENT_DURATION_MS,
    };
  }

  private applyLocalPartStatus(
    part: SubmissionPart,
    status: PartStatus,
    data: Partial<SubmissionPart> = {}
  ): void {
    Object.assign(part, data, { status });
  }

  private cloneSubmissionParts(parts: SubmissionPart[]): SubmissionPart[] {
    return parts.map(part => ({
      ...part,
      s3Keys: [...(part.s3Keys || [])],
    }));
  }

  private assertAllPlannedPartsUploaded(
    submissionId: string,
    parts: SubmissionPart[]
  ): void {
    if (parts.length === 0) {
      return;
    }

    const incompleteParts = parts.filter(
      part =>
        part.status !== PartStatus.COMPLETED ||
        !part.filename ||
        !part.cid ||
        part.remoteSynced === false
    );
    if (incompleteParts.length > 0) {
      throw new Error(
        `Submission ${submissionId} still has unfinished parts before completion: ${incompleteParts
          .map(part => `P${part.index}:${part.status}`)
          .join(', ')}`
      );
    }
  }

  async processSubmission(
    submissionId: string,
    finalAttempt = true
  ): Promise<void> {
    const submission = await this.submissionRepository.findById(submissionId);
    if (!submission) {
      throw new Error(`Submission not found: ${submissionId}`);
    }
    const job = await this.jobService.findByJobId(submission.jobId);

    this.logger.info('Processing submission', {
      submissionId,
      status: submission.status,
      totalParts: submission.totalParts,
      completedParts: submission.completedParts,
    });

    let tempDir: string | undefined;
    try {
      let result: { bvid: string; avid: number } = {
        bvid: submission.bvid || '',
        avid: Number(submission.avid || 0),
      };
      let parts = this.normalizeSubmissionParts(submission.parts || []);
      const uploadedParts: BilibiliUploadedPart[] = [];
      const hasUnfinishedParts = parts.some(
        part =>
          part.status !== PartStatus.COMPLETED || !part.filename || !part.cid
      );
      const hasUnsyncedRemoteParts = parts.some(
        part => part.remoteSynced === false
      );

      if (
        hasUnfinishedParts ||
        hasUnsyncedRemoteParts ||
        !submission.avid ||
        !submission.bvid
      ) {
        await this.submissionRepository.updateStatus(
          submissionId,
          SubmissionStatus.UPLOADING
        );

        const tempBaseDir = path.join(
          FFmpegService.getTempRootDir(),
          'submissions'
        );
        await fs.mkdir(tempBaseDir, { recursive: true });
        tempDir = await fs.mkdtemp(path.join(tempBaseDir, 'submission-'));

        const durationsByJob = new Map<string, Map<string, number>>();
        let partCursor = 0;
        while (partCursor < parts.length) {
          const part = parts[partCursor];
          const partTitle = this.resolvePartTitle(part);

          if (
            part.status === PartStatus.COMPLETED &&
            part.filename &&
            part.cid
          ) {
            uploadedParts.push({
              title: partTitle,
              filename: part.filename,
              cid: part.cid,
            });
            if (part.title !== partTitle) {
              await this.submissionRepository.updatePartStatus(
                submissionId,
                part.index,
                PartStatus.COMPLETED,
                { title: partTitle }
              );
              this.applyLocalPartStatus(part, PartStatus.COMPLETED, {
                title: partTitle,
              });
            }
            partCursor += 1;
            continue;
          }

          this.logger.info('Processing part', {
            submissionId,
            partIndex: part.index,
            segmentCount: part.s3Keys.length,
          });

          await this.submissionRepository.updatePartStatus(
            submissionId,
            part.index,
            PartStatus.MERGING,
            { title: partTitle }
          );
          this.applyLocalPartStatus(part, PartStatus.MERGING, {
            title: partTitle,
          });

          const partJob =
            part.jobId && part.jobId !== job?.jobId
              ? (await this.jobService.findByJobId(part.jobId)) || job
              : job;
          const referencedJobUuids = new Set<string>();
          if (partJob?.id) {
            referencedJobUuids.add(partJob.id);
          }
          for (const key of part.s3Keys || []) {
            const extractedUuid = this.extractJobUuidFromS3Key(key);
            if (extractedUuid) {
              referencedJobUuids.add(extractedUuid);
            }
          }
          const combinedDurations = new Map<string, number>();
          for (const jUuid of referencedJobUuids) {
            if (!durationsByJob.has(jUuid)) {
              const sourceJob =
                jUuid === partJob?.id
                  ? partJob
                  : jUuid === job?.id
                  ? job
                  : typeof this.jobService?.findById === 'function'
                  ? await this.jobService.findById(jUuid)
                  : null;
              durationsByJob.set(
                jUuid,
                videoDurationByMetadata(sourceJob?.metadata)
              );
            }
            const mapForJob = durationsByJob.get(jUuid);
            if (mapForJob) {
              for (const [k, v] of mapForJob.entries()) {
                combinedDurations.set(k, v);
              }
            }
          }

          let mergedPart = await this.downloadAndMergeSegments(
            part.s3Keys,
            tempDir,
            part.index,
            combinedDurations
          );
          if (part.burnInSubtitles) {
            mergedPart = await this.burnInSubtitlesToMergedPart(
              part,
              mergedPart,
              tempDir,
              partJob,
              combinedDurations
            );
          }
          const mergedFilePath = mergedPart.filePath;
          const splitParts = this.splitMergedPartIfOversized(part, mergedPart);
          if (splitParts) {
            await fs.unlink(mergedFilePath).catch(() => {});
            parts = this.replacePartWithSplitParts(
              parts,
              part.index,
              splitParts
            );
            await this.submissionRepository.updateParts(
              submissionId,
              this.cloneSubmissionParts(parts)
            );
            this.logger.warn(
              'Merged part exceeded size threshold and was split',
              {
                submissionId,
                originalPartIndex: part.index,
                fileSize: mergedPart.fileSize,
                maxFileSize: this.getMaxMergedPartFileSizeBytes(),
                replacementParts: splitParts.length,
              }
            );
            continue;
          }

          await this.submissionRepository.updatePartStatus(
            submissionId,
            part.index,
            PartStatus.UPLOADING,
            {
              duration: mergedPart.duration,
              size: mergedPart.fileSize,
            }
          );
          this.applyLocalPartStatus(part, PartStatus.UPLOADING, {
            duration: mergedPart.duration,
            size: mergedPart.fileSize,
          });

          const videoPart: VideoPart = {
            title: partTitle,
            filename: path.basename(mergedFilePath),
            s3Key: '',
            duration: mergedPart.duration,
            size: mergedPart.fileSize,
          };

          const uploadedPart = await this.uploadService.uploadPartFromLocal(
            mergedFilePath,
            videoPart
          );

          await this.submissionRepository.updatePartStatus(
            submissionId,
            part.index,
            PartStatus.COMPLETED,
            {
              filename: uploadedPart.filename,
              cid: uploadedPart.cid,
              remoteSynced: false,
              title: partTitle,
              duration: mergedPart.duration,
              size: mergedPart.fileSize,
            }
          );
          this.applyLocalPartStatus(part, PartStatus.COMPLETED, {
            filename: uploadedPart.filename,
            cid: uploadedPart.cid,
            remoteSynced: false,
            title: partTitle,
            duration: mergedPart.duration,
            size: mergedPart.fileSize,
          });

          uploadedParts.push({
            title: partTitle,
            filename: uploadedPart.filename,
            cid: uploadedPart.cid,
          });

          await fs.unlink(mergedFilePath).catch(() => {});

          this.logger.info('Part completed', {
            submissionId,
            partIndex: part.index,
            filename: uploadedPart.filename,
            cid: uploadedPart.cid,
          });
          partCursor += 1;
        }

        await this.submissionRepository.updateStatus(
          submissionId,
          SubmissionStatus.SUBMITTING
        );

        const submitOptions: BilibiliUploadOptions = {
          title: submission.title,
          description: submission.description,
          tags: submission.tags,
          tid: submission.tid,
          humanType2: submission.humanType2,
          cover: submission.cover,
          copyright: submission.copyright,
          source: submission.source,
          dynamic: submission.dynamic,
        };

        if (submission.avid && submission.bvid) {
          const editResult = await this.uploadService.editVideoParts(
            Number(submission.avid),
            uploadedParts,
            submitOptions
          );
          result = {
            bvid: editResult.bvid || submission.bvid,
            avid: editResult.avid || Number(submission.avid),
          };
        } else {
          result = await this.uploadService.submitVideoParts(
            uploadedParts,
            submitOptions
          );
        }

        for (const p of parts) {
          if (p.status === PartStatus.COMPLETED && p.filename && p.cid) {
            p.remoteSynced = true;
          }
        }
        if (
          typeof this.submissionRepository.markPartsRemoteSynced === 'function'
        ) {
          await this.submissionRepository.markPartsRemoteSynced(submissionId, {
            cids: uploadedParts
              .map(up => Number(up.cid || 0))
              .filter(n => n > 0),
            indexes: parts.map(p => Number(p.index)),
          });
        }

        await this.submissionRepository.updateUploadedResult(
          submissionId,
          result.bvid,
          result.avid
        );
      } else {
        result = {
          bvid: submission.bvid,
          avid: Number(submission.avid),
        };
      }

      await this.submissionRepository.updateStatus(
        submissionId,
        SubmissionStatus.SUBMITTING
      );
      this.assertAllPlannedPartsUploaded(submissionId, parts);
      await this.addSubmissionToCollectionIfNeeded(
        submission,
        result.avid,
        uploadedParts[0]?.cid ||
          parts.find(part => Number(part.cid || 0) > 0)?.cid
      );
      const refreshed = await this.submissionRepository.findById(submissionId);
      const hasConcurrentlyAppendedParts = Boolean(
        refreshed?.parts &&
          refreshed.parts.length > parts.length &&
          refreshed.parts.some(
            p => p.status !== PartStatus.COMPLETED || !p.filename || !p.cid
          )
      );
      if (hasConcurrentlyAppendedParts) {
        await this.submissionRepository.updateStatus(
          submissionId,
          SubmissionStatus.PENDING
        );
      } else {
        await this.submissionRepository.completeSubmission(submissionId);
      }

      if (tempDir) {
        await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
      }

      this.logger.info('Submission completed', {
        submissionId,
        bvid: result.bvid,
        avid: result.avid,
      });
    } catch (error) {
      const rawErrorMessage =
        error instanceof Error ? error.message : String(error);
      const errorMessage = this.truncateErrorMessage(rawErrorMessage);
      const failureStatus = finalAttempt
        ? SubmissionStatus.FAILED
        : SubmissionStatus.PENDING;

      const reconciled = await this.reconcileArchiveAfterFailure(
        submissionId,
        errorMessage,
        failureStatus
      );

      if (!reconciled) {
        try {
          await this.submissionRepository.updateStatus(
            submissionId,
            failureStatus,
            errorMessage
          );
        } catch (statusError) {
          this.logger.error('Failed to persist submission failure', {
            submissionId,
            error:
              statusError instanceof Error
                ? statusError.message
                : String(statusError),
          });
        }
      }

      if (tempDir) {
        await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
      }

      if (reconciled !== SubmissionStatus.COMPLETED) throw error;
    }
  }

  private async reconcileArchiveAfterFailure(
    submissionId: string,
    errorMessage: string,
    failureStatus: SubmissionStatus
  ): Promise<SubmissionStatus | undefined> {
    const current = await this.submissionRepository.findById(submissionId);
    if (!current) {
      return;
    }
    const avid = Number(current.avid || 0);
    if (!current.bvid && (!Number.isFinite(avid) || avid <= 0)) {
      return;
    }

    const archive = await this.uploadService.getArchiveInfo({
      bvid: current.bvid || undefined,
      avid: Number.isFinite(avid) && avid > 0 ? avid : undefined,
    });
    if (!archive) {
      return;
    }

    const expectedParts = Math.max(
      Number(current.totalParts || 0),
      (current.parts || []).length
    );

    if (expectedParts > 0 && archive.videos >= expectedParts) {
      await this.submissionRepository.completeSubmission(submissionId);
      this.logger.warn(
        'Submission failed locally but bilibili archive is complete; keeping it completed',
        {
          submissionId,
          bvid: archive.bvid,
          localParts: expectedParts,
          remoteParts: archive.videos,
          notify: false,
          error: errorMessage,
        }
      );
      return SubmissionStatus.COMPLETED;
    }

    const message = this.truncateErrorMessage(
      `B站稿件 ${archive.bvid} 已存在，线上 ${archive.videos}/${
        expectedParts || '?'
      } 个分P；本次失败：${errorMessage}`
    );
    await this.submissionRepository.updateStatus(
      submissionId,
      failureStatus,
      message
    );
    this.logger.warn(
      'Submission failed locally and bilibili archive has fewer parts',
      {
        submissionId,
        bvid: archive.bvid,
        localParts: expectedParts,
        remoteParts: archive.videos,
        notify: false,
      }
    );
    return failureStatus;
  }

  private truncateErrorMessage(message: string): string {
    return message.length > 1990 ? `${message.slice(0, 1990)}…` : message;
  }

  private async burnInSubtitlesToMergedPart(
    part: SubmissionPart,
    mergedPart: MergedPartFile,
    tempDir: string,
    job: any,
    durationsMap: Map<string, number> = new Map()
  ): Promise<MergedPartFile> {
    const orderedJobGroups: Array<{ jobUuid: string | null; keys: string[] }> =
      [];
    for (const key of part.s3Keys || []) {
      const jUuid = this.extractJobUuidFromS3Key(key);
      const last = orderedJobGroups[orderedJobGroups.length - 1];
      if (!last || last.jobUuid !== jUuid) {
        orderedJobGroups.push({ jobUuid: jUuid, keys: [key] });
      } else {
        last.keys.push(key);
      }
    }

    let messages: TranscriptMessage[] = [];
    let subtitleOffsetMs = 0;

    if (orderedJobGroups.length <= 1) {
      const singleJob =
        orderedJobGroups[0]?.jobUuid &&
        orderedJobGroups[0].jobUuid !== job?.id &&
        typeof this.jobService?.findById === 'function'
          ? (await this.jobService.findById(orderedJobGroups[0].jobUuid)) || job
          : job;
      const transcriptIndex = singleJob?.metadata?.transcriptIndex;
      if (!transcriptIndex?.segments?.length) {
        throw new Error(
          `Subtitle burn-in requested for P${part.index}, but no transcript data is available.`
        );
      }
      const selectedSegments = this.selectTranscriptSegmentsForPart(
        transcriptIndex.segments,
        part.s3Keys
      );
      if (selectedSegments.length === 0) {
        throw new Error(
          `Subtitle burn-in requested for P${part.index}, but no transcript segments match the video part.`
        );
      }
      messages = await this.collectTranscriptMessages(selectedSegments);
      subtitleOffsetMs = Math.min(
        ...selectedSegments.map(segment => segment.startTime)
      );
    } else {
      let cumulativePartOffsetMs = 0;
      for (const group of orderedJobGroups) {
        const groupJob =
          group.jobUuid && group.jobUuid === job?.id
            ? job
            : group.jobUuid && typeof this.jobService?.findById === 'function'
            ? await this.jobService.findById(group.jobUuid)
            : null;
        const groupDurationMs = group.keys.reduce(
          (sum, k) => sum + (durationsMap.get(k) ?? LEGACY_SEGMENT_DURATION_MS),
          0
        );
        const transcriptIndex = groupJob?.metadata?.transcriptIndex;
        if (transcriptIndex?.segments?.length) {
          const selected = this.selectTranscriptSegmentsForPart(
            transcriptIndex.segments,
            group.keys
          );
          if (selected.length > 0) {
            const groupBaseMs = Math.min(...selected.map(s => s.startTime));
            const rawMsgs = await this.collectTranscriptMessages(selected);
            for (const msg of rawMsgs) {
              const relStart = Math.max(0, msg.timestamp - groupBaseMs);
              messages.push({
                ...msg,
                timestamp: cumulativePartOffsetMs + relStart,
              });
            }
          }
        }
        cumulativePartOffsetMs += groupDurationMs;
      }
      messages.sort((a, b) => a.timestamp - b.timestamp);
      subtitleOffsetMs = 0;
    }

    if (messages.length === 0) {
      this.logger.info(
        'No audible speech messages in part; skipping subtitle burn-in',
        { partIndex: part.index }
      );
      return mergedPart;
    }
    const srtContent = formatTranscriptMessages(
      messages,
      'srt',
      subtitleOffsetMs + mergedPart.duration,
      subtitleOffsetMs
    );
    if (!srtContent.trim()) {
      this.logger.info(
        'Sanitized subtitle cues are empty; skipping subtitle burn-in',
        { partIndex: part.index }
      );
      return mergedPart;
    }
    const subtitlePath = path.join(tempDir, `part_${part.index}.srt`);
    const outputPath = path.join(tempDir, `part_${part.index}_subtitled.mkv`);
    await fs.writeFile(subtitlePath, srtContent, 'utf-8');

    this.logger.info('Burning transcript subtitles into merged part', {
      partIndex: part.index,
      messageCount: messages.length,
      subtitleOffsetMs,
      inputPath: mergedPart.filePath,
      outputPath,
    });

    const burnResult = await this.burnSubtitles(
      mergedPart.filePath,
      subtitlePath,
      outputPath
    );
    await fs.unlink(mergedPart.filePath).catch(() => {});
    await fs.unlink(subtitlePath).catch(() => {});

    return {
      filePath: outputPath,
      duration: burnResult.duration,
      fileSize: burnResult.fileSize,
    };
  }

  private selectTranscriptSegmentsForPart(
    transcriptSegments: TranscriptSegmentInfo[],
    videoS3Keys: string[]
  ): TranscriptSegmentInfo[] {
    const videoSegmentIds = new Set(
      videoS3Keys.map(key => path.basename(key).replace(/\.[^.]+$/, ''))
    );

    return transcriptSegments
      .filter(segment => videoSegmentIds.has(segment.segmentId))
      .sort((left, right) => left.startTime - right.startTime);
  }

  private async collectTranscriptMessages(
    segments: TranscriptSegmentInfo[]
  ): Promise<TranscriptMessage[]> {
    const messages: TranscriptMessage[] = [];
    for (const segment of segments) {
      const data = await this.storageService.download(segment.s3Key);
      const lines = data.toString('utf-8').trim().split('\n');
      for (const line of lines) {
        if (!line.trim()) continue;
        const parsed = JSON.parse(line) as TranscriptMessage;
        const cleanText = sanitizeSubtitleText(parsed.text);
        if (!cleanText) continue;
        const chunkOffset =
          typeof (parsed.raw as any)?.chunkStartMs === 'number' &&
          Number.isFinite((parsed.raw as any).chunkStartMs)
            ? Math.max(0, Math.round((parsed.raw as any).chunkStartMs))
            : null;
        messages.push({
          ...parsed,
          text: cleanText,
          timestamp:
            chunkOffset !== null
              ? Math.max(0, Math.round(segment.startTime) + chunkOffset)
              : parsed.timestamp,
        });
      }
    }

    return messages.sort((left, right) => left.timestamp - right.timestamp);
  }

  private async burnSubtitles(
    inputPath: string,
    subtitlePath: string,
    outputPath: string
  ): Promise<{ duration: number; fileSize: number }> {
    const { spawn } = await import('child_process');
    const subtitleFilter = `subtitles='${this.escapeSubtitleFilterPath(
      subtitlePath
    )}':force_style='${SUBTITLE_BURN_IN_FORCE_STYLE}'`;

    return FFmpegService.withProcessSlot(
      () =>
        new Promise((resolve, reject) => {
          const ffmpeg = spawn(
            'ffmpeg',
            FFmpegService.applyThreadCapToArgs([
              '-y',
              '-i',
              inputPath,
              '-vf',
              subtitleFilter,
              '-c:v',
              'libx264',
              '-preset',
              'veryfast',
              '-crf',
              '23',
              '-c:a',
              'copy',
              outputPath,
            ])
          );

          let stderr = '';
          ffmpeg.stderr?.on('data', data => {
            stderr += data.toString();
            this.logger.debug('FFmpeg subtitle burn output', {
              message: data.toString(),
            });
          });

          ffmpeg.on('close', async code => {
            if (code === 0) {
              try {
                const stats = await fs.stat(outputPath);
                const duration = await this.getVideoDuration(outputPath);
                resolve({ duration, fileSize: stats.size });
              } catch (statErr) {
                reject(statErr);
              }
              return;
            }

            reject(
              new Error(
                `FFmpeg subtitle burn failed with code ${code}: ${stderr}`
              )
            );
          });

          ffmpeg.on('error', reject);
        })
    );
  }

  private escapeSubtitleFilterPath(filePath: string): string {
    return filePath
      .replace(/\\/g, '\\\\')
      .replace(/:/g, '\\:')
      .replace(/'/g, "\\'");
  }

  private splitMergedPartIfOversized(
    part: SubmissionPart,
    mergedPart: MergedPartFile
  ): SubmissionPart[] | null {
    const maxFileSize = this.getMaxMergedPartFileSizeBytes();
    if (mergedPart.fileSize <= maxFileSize) {
      return null;
    }

    const shouldPreserveOrder =
      Boolean(part.preserveKeyOrder) ||
      this.hasMultipleSourceJobPrefixes(part.s3Keys || []);
    const s3Keys = shouldPreserveOrder
      ? [...(part.s3Keys || [])]
      : orderJobSegmentKeys(part.s3Keys || []);
    if (s3Keys.length <= 1) {
      throw new Error(
        `Merged part P${part.index} is ${mergedPart.fileSize} bytes, exceeding ${maxFileSize} bytes, but it only contains one source segment and cannot be split further.`
      );
    }

    const splitCount = Math.ceil(mergedPart.fileSize / maxFileSize);
    const segmentsPerSplit = Math.max(1, Math.ceil(s3Keys.length / splitCount));
    if (segmentsPerSplit >= s3Keys.length) {
      throw new Error(
        `Merged part P${part.index} is ${mergedPart.fileSize} bytes, exceeding ${maxFileSize} bytes, but no smaller split can be planned.`
      );
    }

    const splitParts: SubmissionPart[] = [];
    for (let offset = 0; offset < s3Keys.length; offset += segmentsPerSplit) {
      const sliceKeys = s3Keys.slice(offset, offset + segmentsPerSplit);
      const proportionalDuration =
        typeof part.duration === 'number' && part.duration > 0
          ? Math.round((part.duration * sliceKeys.length) / s3Keys.length)
          : undefined;
      splitParts.push(
        this.buildSubmissionPart(
          sliceKeys,
          splitParts.length + 1,
          PartStatus.PENDING,
          part.rhythmIntervalMinutes,
          {
            burnInSubtitles: part.burnInSubtitles,
            jobId: part.jobId,
            sourceJobIds: part.sourceJobIds,
            preserveKeyOrder: shouldPreserveOrder,
            duration: proportionalDuration,
            liveSessionPartIndex: part.liveSessionPartIndex,
          }
        )
      );
    }

    return splitParts;
  }

  private replacePartWithSplitParts(
    parts: SubmissionPart[],
    partIndex: number,
    splitParts: SubmissionPart[]
  ): SubmissionPart[] {
    const sortedParts = [...parts].sort(
      (a, b) => Number(a.index || 0) - Number(b.index || 0)
    );
    const targetIndex = sortedParts.findIndex(part => part.index === partIndex);
    if (targetIndex < 0) {
      return sortedParts;
    }

    const nextParts = [
      ...sortedParts.slice(0, targetIndex),
      ...splitParts,
      ...sortedParts.slice(targetIndex + 1),
    ];

    return nextParts.map((part, index) =>
      this.buildSubmissionPart(
        part.s3Keys,
        index + 1,
        part.status,
        part.rhythmIntervalMinutes,
        {
          ...part,
          index: index + 1,
        }
      )
    );
  }

  private getMaxMergedPartFileSizeBytes(): number {
    const configured = Number(process.env.BILIBILI_MAX_PART_SIZE_BYTES || 0);
    if (Number.isFinite(configured) && configured > 0) {
      return configured;
    }

    return DEFAULT_MAX_MERGED_PART_FILE_SIZE_BYTES;
  }

  async regenerateSubmission(
    submissionId: string
  ): Promise<BilibiliSubmissionEntity> {
    const submission = await this.submissionRepository.findById(submissionId);
    if (!submission) {
      throw new Error(`Submission not found: ${submissionId}`);
    }

    const editableUploadedParts = this.resolveReusableUploadedParts(submission);
    const uploadedParts = this.resolveReusableUploadedParts(submission, {
      omitCid: true,
    });
    const submitOptions = this.buildSubmitOptions(submission);

    await this.submissionRepository.updateStatus(
      submissionId,
      SubmissionStatus.SUBMITTING
    );

    try {
      const result =
        (await this.tryRestoreExistingArchive(
          submission,
          editableUploadedParts,
          submitOptions
        )) ||
        (await this.submitRegeneratedParts(
          uploadedParts,
          submitOptions,
          submission
        ));

      if (!result.bvid || !result.avid) {
        throw new Error('Bilibili returned success without archive id');
      }

      await this.submissionRepository.updateUploadedResult(
        submissionId,
        result.bvid,
        result.avid
      );
      await this.addSubmissionToCollectionIfNeeded(
        submission,
        result.avid,
        uploadedParts[0]?.cid
      );
      await this.submissionRepository.completeSubmission(submissionId);

      const updatedSubmission = await this.submissionRepository.findById(
        submissionId
      );
      if (!updatedSubmission) {
        throw new Error(
          `Submission not found after regenerate: ${submissionId}`
        );
      }

      this.logger.info('Bilibili submission regenerated', {
        submissionId,
        bvid: result.bvid,
        avid: result.avid,
      });

      return updatedSubmission;
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      await this.submissionRepository.updateStatus(
        submissionId,
        SubmissionStatus.FAILED,
        errorMessage
      );
      this.logger.error('Failed to regenerate bilibili submission', {
        submissionId,
        error: errorMessage,
      });
      throw error;
    }
  }

  private resolveCollectionBinding(collection?: BilibiliCollectionBinding): {
    autoAdd: boolean;
    seasonId: number | null;
    sectionId: number | null;
    seasonTitle: string | null;
    sectionTitle: string | null;
  } {
    const seasonId = Number(collection?.seasonId || 0);
    const sectionId = Number(collection?.sectionId || 0);
    const autoAdd = Boolean(
      collection?.autoAdd &&
        Number.isFinite(seasonId) &&
        seasonId > 0 &&
        Number.isFinite(sectionId) &&
        sectionId > 0
    );

    return {
      autoAdd,
      seasonId: autoAdd ? seasonId : null,
      sectionId: autoAdd ? sectionId : null,
      seasonTitle: autoAdd ? collection?.seasonTitle || null : null,
      sectionTitle: autoAdd ? collection?.sectionTitle || null : null,
    };
  }

  private async addSubmissionToCollectionIfNeeded(
    submission: BilibiliSubmissionEntity,
    avid: number,
    cid?: number
  ): Promise<void> {
    if (
      !submission.collectionAutoAdd ||
      !submission.collectionSectionId ||
      !submission.collectionSeasonId
    ) {
      return;
    }

    const collectionInput: {
      aid: number;
      sectionId: number;
      title: string;
      cid?: number;
    } = {
      aid: Number(avid),
      sectionId: Number(submission.collectionSectionId),
      title: submission.title,
    };
    const resolvedCid = Number(cid || 0);
    if (Number.isFinite(resolvedCid) && resolvedCid > 0) {
      collectionInput.cid = resolvedCid;
    }

    try {
      const collectionResult =
        await this.bilibiliSeasonService.addVideoToSeason(collectionInput);

      await this.submissionRepository.updateCollectionResult(
        submission.id,
        collectionResult.episodeId
      );

      this.logger.info('Submission added to bilibili collection', {
        submissionId: submission.id,
        aid: avid,
        seasonId: submission.collectionSeasonId,
        sectionId: submission.collectionSectionId,
        episodeId: collectionResult.episodeId,
        alreadyExists: collectionResult.alreadyExists,
      });
    } catch (error) {
      this.logger.warn(
        'Failed to add submission to bilibili collection; keeping submission completed',
        {
          submissionId: submission.id,
          aid: avid,
          seasonId: submission.collectionSeasonId,
          sectionId: submission.collectionSectionId,
          error: error instanceof Error ? error.message : String(error),
        }
      );
    }
  }

  private buildSubmitOptions(
    submission: BilibiliSubmissionEntity
  ): BilibiliUploadOptions {
    return {
      title: submission.title,
      description: submission.description,
      tags: submission.tags,
      tid: submission.tid,
      humanType2: submission.humanType2,
      cover: submission.cover,
      copyright: submission.copyright,
      source: submission.source,
      dynamic: submission.dynamic,
    };
  }

  private async submitRegeneratedParts(
    uploadedParts: BilibiliUploadedPart[],
    submitOptions: BilibiliUploadOptions,
    submission: BilibiliSubmissionEntity
  ): Promise<{ bvid: string; avid: number }> {
    try {
      return await this.uploadService.submitVideoParts(
        uploadedParts,
        submitOptions
      );
    } catch (error) {
      if (!this.isDuplicateSuccessfulSubmissionError(error)) {
        throw error;
      }

      const recoveryTitle = this.buildRecoverySubmissionTitle(
        submission.title,
        submission.id
      );
      this.logger.warn(
        'Bilibili reported duplicate successful submission, retrying with recovery title',
        {
          submissionId: submission.id,
          originalTitle: submission.title,
          recoveryTitle,
          error: error instanceof Error ? error.message : String(error),
        }
      );

      let recoveryResult: { bvid: string; avid: number };
      try {
        recoveryResult = await this.uploadService.submitVideoParts(
          uploadedParts,
          {
            ...submitOptions,
            title: recoveryTitle,
          }
        );
      } catch (retryError) {
        if (this.isDuplicateSuccessfulSubmissionError(retryError)) {
          throw new Error(
            'B站已将这个上传文件绑定到已删除稿件，禁止通过投稿接口重复生成。已尝试编辑原稿件、filename-only 提交和临时标题提交，均被 B站拦截；需要重新上传源视频，或联系 B站客服恢复原稿件。'
          );
        }
        throw retryError;
      }

      try {
        const editResult = await this.uploadService.editVideoParts(
          recoveryResult.avid,
          uploadedParts,
          submitOptions
        );
        return {
          bvid: editResult.bvid || recoveryResult.bvid,
          avid: editResult.avid || recoveryResult.avid,
        };
      } catch (editError) {
        this.logger.warn(
          'Regenerated submission was created but original title restore failed',
          {
            submissionId: submission.id,
            bvid: recoveryResult.bvid,
            avid: recoveryResult.avid,
            recoveryTitle,
            error:
              editError instanceof Error
                ? editError.message
                : String(editError),
          }
        );
        return recoveryResult;
      }
    }
  }

  private async tryRestoreExistingArchive(
    submission: BilibiliSubmissionEntity,
    uploadedParts: BilibiliUploadedPart[],
    submitOptions: BilibiliUploadOptions
  ): Promise<{ bvid: string; avid: number } | null> {
    const avid = Number(submission.avid || 0);
    if (!Number.isFinite(avid) || avid <= 0) {
      return null;
    }

    try {
      this.logger.info('Trying to restore existing bilibili archive by edit', {
        submissionId: submission.id,
        avid,
        bvid: submission.bvid,
      });
      const result = await this.withTimeout(
        this.uploadService.editVideoParts(avid, uploadedParts, submitOptions),
        REGENERATE_RESTORE_TIMEOUT_MS,
        `Restore existing bilibili archive timed out after ${REGENERATE_RESTORE_TIMEOUT_MS}ms`
      );
      return {
        bvid: result.bvid || submission.bvid || '',
        avid: result.avid || avid,
      };
    } catch (error) {
      this.logger.warn('Failed to restore existing bilibili archive by edit', {
        submissionId: submission.id,
        avid,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  private withTimeout<T>(
    promise: Promise<T>,
    timeoutMs: number,
    timeoutMessage: string
  ): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(timeoutMessage)), timeoutMs);
    });

    return Promise.race([promise, timeout]).finally(() => {
      if (timer) {
        clearTimeout(timer);
      }
    }) as Promise<T>;
  }

  private isDuplicateSuccessfulSubmissionError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    return (
      message.includes('稿件已成功投稿') && message.includes('请勿重新提交')
    );
  }

  private buildRecoverySubmissionTitle(
    title: string,
    submissionId: string
  ): string {
    const now = new Date();
    const suffix = ` 恢复${this.formatCompactDateTime(now)}${submissionId.slice(
      0,
      4
    )}`;
    const maxTitleLength = 80;
    if (title.length + suffix.length <= maxTitleLength) {
      return `${title}${suffix}`;
    }

    return `${title.slice(0, maxTitleLength - suffix.length)}${suffix}`;
  }

  private formatCompactDateTime(date: Date): string {
    const pad = (value: number) => String(value).padStart(2, '0');
    return `${pad(date.getMonth() + 1)}${pad(date.getDate())}${pad(
      date.getHours()
    )}${pad(date.getMinutes())}`;
  }

  private resolveReusableUploadedParts(
    submission: BilibiliSubmissionEntity,
    options: {
      omitCid?: boolean;
    } = {}
  ): BilibiliUploadedPart[] {
    const parts = [...(submission.parts || [])].sort(
      (a, b) => Number(a.index || 0) - Number(b.index || 0)
    );
    if (parts.length === 0) {
      throw new Error('No reusable Bilibili uploaded parts found');
    }

    const missingPartIndexes: number[] = [];
    const uploadedParts = parts.map(part => {
      const filename = part.filename?.trim();
      const cid = Number(part.cid || 0);
      if (!filename || !Number.isFinite(cid) || cid <= 0) {
        missingPartIndexes.push(part.index);
      }

      return {
        title: this.resolvePartTitle(part),
        filename: filename || '',
        cid,
        omitCid: options.omitCid,
      };
    });

    if (missingPartIndexes.length > 0) {
      throw new Error(
        `Missing reusable Bilibili filename or CID for parts: ${missingPartIndexes
          .map(index => `P${index}`)
          .join(', ')}`
      );
    }

    return uploadedParts;
  }

  private normalizeSource(source?: string): string | undefined {
    const trimmed = source?.trim();
    return trimmed ? trimmed : undefined;
  }

  private resolvePartTitle(part: SubmissionPart): string {
    return part.title || this.formatPartTitleFromS3Key(part.s3Keys?.[0]);
  }

  private formatPartTitleFromS3Key(s3Key?: string): string {
    return formatDateTimeInTimeZone(parseVideoSegmentDate(s3Key) || new Date());
  }

  private async downloadAndMergeSegments(
    s3Keys: string[],
    tempDir: string,
    partIndex: number,
    durations: Map<string, number> = new Map()
  ): Promise<MergedPartFile> {
    const segmentFiles: string[] = [];
    const durationsMs: (number | undefined)[] = [];

    for (let i = 0; i < s3Keys.length; i++) {
      const s3Key = s3Keys[i];
      const localPath = path.join(tempDir, `segment_${partIndex}_${i}.mkv`);

      this.logger.debug('Downloading segment', { s3Key, localPath });

      try {
        await downloadVideoSegment(this.storageService, s3Key, localPath);
      } catch (error) {
        if (!(error instanceof EmptyVideoSegmentError)) throw error;
        this.logger.warn('Skipping empty video segment', { s3Key });
        const expectedEmptySegMs = durations.get(s3Key);
        if (
          (typeof expectedEmptySegMs === 'number' && expectedEmptySegMs > 0) ||
          s3Keys.length > 1
        ) {
          throw new Error(
            `FFmpeg merge failed: downloaded empty video segment ${s3Key} in part ${partIndex}`
          );
        }
        continue;
      }
      segmentFiles.push(localPath);
      durationsMs.push(durations.get(s3Key));
    }

    if (segmentFiles.length === 0) {
      throw new Error(`No non-empty video segments for part ${partIndex}`);
    }

    const outputPath = path.join(tempDir, `part_${partIndex}.mkv`);

    this.logger.info('Merging segments', {
      partIndex,
      segmentCount: segmentFiles.length,
      outputPath,
    });

    const mergeResult = await this.mergeSegments(
      segmentFiles,
      outputPath,
      durationsMs
    );

    await Promise.all(segmentFiles.map(f => fs.unlink(f).catch(() => {})));

    return {
      filePath: outputPath,
      duration: mergeResult.duration,
      fileSize: mergeResult.fileSize,
    };
  }

  private async mergeSegments(
    segments: string[],
    outputPath: string,
    durationsMs: (number | undefined)[] = []
  ): Promise<{ duration: number; fileSize: number }> {
    const result = await mergeAndVerifyVideoSegments({
      segments,
      durationsMs,
      outputPath,
      withProcessSlot: fn => FFmpegService.withProcessSlot(fn),
      applyThreadCap: args => FFmpegService.applyThreadCapToArgs(args),
      onWarn: (msg, meta) => this.logger.warn(msg, meta),
    });
    const probedDuration = await this.getVideoDuration(outputPath);
    const effectiveDuration =
      Number.isFinite(probedDuration) && probedDuration > 0
        ? Math.min(result.duration || probedDuration, probedDuration)
        : result.duration;
    return {
      duration: effectiveDuration,
      fileSize: result.fileSize,
    };
  }

  private async getVideoDuration(filePath: string): Promise<number> {
    const { spawn } = await import('child_process');

    return FFmpegService.withProcessSlot(
      () =>
        new Promise((resolve, reject) => {
          const ffprobe = spawn('ffprobe', [
            '-i',
            filePath,
            '-show_entries',
            'format=duration',
            '-v',
            'quiet',
            '-of',
            'csv=p=0',
          ]);

          let output = '';
          ffprobe.stdout?.on('data', data => {
            output += data.toString();
          });

          ffprobe.on('close', code => {
            if (code === 0) {
              const duration = parseFloat(output.trim()) * 1000;
              resolve(duration);
            } else {
              reject(new Error(`FFprobe failed with code ${code}`));
            }
          });

          ffprobe.on('error', err => {
            reject(err);
          });
        })
    );
  }

  async getSubmission(submissionId: string): Promise<
    | (BilibiliSubmissionEntity & {
        liveSession?: JobLiveSessionSummary | null;
        pendingSessionJobsCount?: number;
      })
    | null
  > {
    const submission = await this.submissionRepository.findById(submissionId);
    if (!submission) {
      return null;
    }
    const [enriched] = await this.attachLiveSessionSummaries([submission]);
    return enriched;
  }

  async getSubmissionsByJobId(
    jobId: string
  ): Promise<BilibiliSubmissionEntity[]> {
    return this.submissionRepository.findByJobId(jobId);
  }

  async listSubmissions(options: {
    page?: number;
    pageSize?: number;
    jobId?: string;
    liveSessionId?: string;
    streamerId?: string;
    status?: SubmissionStatus;
  }): Promise<{
    items: Array<
      BilibiliSubmissionEntity & {
        liveSession?: JobLiveSessionSummary | null;
        pendingSessionJobsCount?: number;
        streamerId?: string | null;
        streamerName?: string | null;
        platform?: string | null;
        roomId?: string | null;
      }
    >;
    total: number;
  }> {
    const result = await this.submissionRepository.list(options);
    const items = await this.attachLiveSessionSummaries(result.items);
    return { items, total: result.total };
  }

  private async attachLiveSessionSummaries(
    submissions: BilibiliSubmissionEntity[]
  ): Promise<
    Array<
      BilibiliSubmissionEntity & {
        liveSession?: JobLiveSessionSummary | null;
        pendingSessionJobsCount?: number;
        streamerId?: string | null;
        streamerName?: string | null;
        platform?: string | null;
        roomId?: string | null;
      }
    >
  > {
    if (submissions.length === 0) {
      return submissions;
    }

    const fallbackJobIdBySubId = new Map(submissions.map(s => [s.id, s.jobId]));
    const summaryMap = this.liveSessionService
      ? await this.liveSessionService
          .getSessionSummariesBySubmissionIds(
            submissions.map(s => s.id),
            fallbackJobIdBySubId
          )
          .catch(() => new Map<string, JobLiveSessionSummary>())
      : new Map<string, JobLiveSessionSummary>();

    const jobMetaByJobKey = new Map<
      string,
      {
        streamerId: string;
        streamerName: string;
        platform: string;
        roomId: string;
      }
    >();
    const unresolvedJobKeys = Array.from(
      new Set(
        submissions
          .filter(s => !summaryMap.get(s.id)?.streamerId && s.jobId)
          .map(s => s.jobId)
      )
    );
    if (
      unresolvedJobKeys.length > 0 &&
      typeof this.jobService?.jobModel?.createQueryBuilder === 'function'
    ) {
      try {
        const jobs = await this.jobService.jobModel
          .createQueryBuilder('j')
          .where('j."job_id" IN (:...keys) OR j."id"::text IN (:...keys)', {
            keys: unresolvedJobKeys,
          })
          .getMany();
        for (const j of jobs) {
          const meta = {
            streamerId: j.streamerId,
            streamerName: j.streamerName || j.streamerId,
            platform: j.platform || 'bilibili',
            roomId: j.roomId || '',
          };
          if (j.jobId) jobMetaByJobKey.set(j.jobId, meta);
          if (j.id) jobMetaByJobKey.set(j.id, meta);
        }
      } catch {
        // Non-fatal in mocked unit tests
      }
    }

    const uniqueSessionIds = Array.from(
      new Set(Array.from(summaryMap.values()).map(s => s.id))
    );
    const sessionCtxById = new Map<string, LiveSessionContext>();
    if (this.liveSessionService) {
      for (const sId of uniqueSessionIds) {
        const ctx = await this.liveSessionService.getSessionContextById(sId);
        if (ctx) {
          sessionCtxById.set(sId, ctx);
        }
      }
    }

    const terminalStatuses = new Set<string>([
      JOB_STATUS.COMPLETED,
      JOB_STATUS.FAILED,
      JOB_STATUS.CANCELLED,
    ]);

    return submissions.map(sub => {
      const liveSession = summaryMap.get(sub.id) ?? null;
      const fallbackJobMeta = sub.jobId
        ? jobMetaByJobKey.get(sub.jobId)
        : undefined;
      let pendingSessionJobsCount = 0;
      if (liveSession) {
        const ctx = sessionCtxById.get(liveSession.id);
        if (ctx) {
          const plannedKeys = new Set(
            (sub.parts || []).flatMap(p => p.s3Keys || [])
          );
          for (const { job: segJob } of ctx.orderedJobs) {
            if (
              segJob.metadata?.storageDeleted ||
              !terminalStatuses.has(String(segJob.status))
            ) {
              continue;
            }
            const unsubmittedVideoKeys = (
              segJob.metadata?.uploadedSegments || []
            ).filter(
              (k: string) => k.includes('/video/') && !plannedKeys.has(k)
            );
            if (unsubmittedVideoKeys.length > 0) {
              pendingSessionJobsCount += 1;
            }
          }
        }
      }
      return Object.assign(sub, {
        liveSession,
        pendingSessionJobsCount,
        streamerId:
          liveSession?.streamerId ?? fallbackJobMeta?.streamerId ?? null,
        streamerName:
          liveSession?.streamerName ?? fallbackJobMeta?.streamerName ?? null,
        platform:
          liveSession?.platform ?? fallbackJobMeta?.platform ?? 'bilibili',
        roomId: liveSession?.roomId ?? fallbackJobMeta?.roomId ?? null,
      });
    });
  }
}
