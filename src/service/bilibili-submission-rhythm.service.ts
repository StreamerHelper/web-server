import {
  ILogger,
  Inject,
  Logger,
  Provide,
  Scope,
  ScopeEnum,
} from '@midwayjs/core';
import { Framework } from '@midwayjs/bullmq';
import {
  PartStatus,
  SubmissionPart,
  SubmissionStatus,
} from '../entity/bilibili-submission.entity';
import { Job } from '../entity/job.entity';
import { BilibiliSubmissionRepository } from '../repository/bilibili-submission.repository';
import { JOB_STATUS, SubmissionRhythmSettings } from '../interface';
import { BilibiliSubmissionService } from './bilibili-submission.service';
import { JobService } from './job.service';
import { LiveSessionService } from './live-session.service';
import {
  LEGACY_SEGMENT_DURATION_MS,
  OrderedSegmentEntry,
  orderJobSegmentKeys,
  planMultiJobSubmissionChunks,
  planSubmissionChunks,
  SubmissionChunk,
} from '../utils/submission-segments';
import { videoDurationByMetadata } from '../utils/video-segments';
import { StreamerService } from './streamer.service';

const DEFAULT_INTERVAL_MINUTES = 30;
const MIN_INTERVAL_MINUTES = 1;
const MAX_INTERVAL_MINUTES = 12 * 60;

@Provide()
@Scope(ScopeEnum.Singleton)
export class BilibiliSubmissionRhythmService {
  @Logger()
  private logger: ILogger;

  @Inject()
  private jobService: JobService;

  @Inject()
  private streamerService: StreamerService;

  @Inject()
  private submissionService: BilibiliSubmissionService;

  @Inject()
  private submissionRepository: BilibiliSubmissionRepository;

  @Inject()
  private bullFramework: Framework;

  @Inject()
  private liveSessionService?: LiveSessionService;

  private readonly locks = new Map<string, Promise<unknown>>();

  private async resolveLockKeyByJobUuid(jobEntityId: string): Promise<string> {
    if (!this.liveSessionService?.getSessionIdByJobUuid) {
      return jobEntityId;
    }
    const sessionId = await this.liveSessionService.getSessionIdByJobUuid(
      jobEntityId
    );
    return sessionId ? `session:${sessionId}` : jobEntityId;
  }

  async handleUploadedVideoSegment(jobEntityId: string): Promise<void> {
    const lockKey = await this.resolveLockKeyByJobUuid(jobEntityId);
    await this.withJobLock(lockKey, async () => {
      const job = await this.jobService.findById(jobEntityId);
      if (!job) {
        return;
      }

      await this.queueAvailableParts(job, false, 'segment_callback');
    });
  }

  async handleTranscriptSegmentReady(jobEntityId: string): Promise<void> {
    const lockKey = await this.resolveLockKeyByJobUuid(jobEntityId);
    await this.withJobLock(lockKey, async () => {
      const job = await this.jobService.findById(jobEntityId);
      if (!job) {
        return;
      }

      await this.queueAvailableParts(job, false, 'segment_callback');
    });
  }

  async flushJob(jobEntityId: string): Promise<void> {
    const lockKey = await this.resolveLockKeyByJobUuid(jobEntityId);
    await this.withJobLock(lockKey, async () => {
      const job = await this.jobService.findById(jobEntityId);
      if (!job) {
        return;
      }

      await this.queueAvailableParts(job, true, 'flush');
    });
  }

  async queueNextForSubmission(submissionId: string): Promise<void> {
    const submission = await this.submissionRepository.findById(submissionId);
    if (!submission || !this.isRhythmSubmission(submission.parts || [])) {
      return;
    }

    const job = await this.jobService.findByJobId(submission.jobId);
    if (!job) {
      return;
    }

    const sessionCtx =
      (await this.liveSessionService?.getSessionContextByJob(job)) ?? null;
    const lockKey = sessionCtx ? `session:${sessionCtx.session.id}` : job.id;
    await this.withJobLock(lockKey, async () => {
      const refreshedCtx = sessionCtx
        ? await this.liveSessionService?.getSessionContextById(
            sessionCtx.session.id
          )
        : null;
      const latestOrdered =
        refreshedCtx?.orderedJobs[refreshedCtx.orderedJobs.length - 1]?.job;
      const latestJob = latestOrdered
        ? latestOrdered
        : await this.jobService.findById(job.id);
      if (!latestJob) {
        return;
      }

      await this.queueAvailableParts(latestJob, false, 'queue_next');
    });
  }

  private isJobCancelled(job: Job): boolean {
    return (
      job.status === JOB_STATUS.CANCELLED ||
      job.metadata?.endReason === 'cancelled'
    );
  }

  private isLiveActiveRecording(job: Job): boolean {
    return (
      (job.status === JOB_STATUS.RECORDING ||
        job.status === JOB_STATUS.STOPPING) &&
      !job.metadata?.interruptedByStartupAt
    );
  }

  private isJobEligibleForAutoRhythm(
    job: Job,
    options: {
      allowSingleJobSettledTailFlush?: boolean;
      allowActiveUnsettled?: boolean;
    } = {}
  ): boolean {
    const {
      allowSingleJobSettledTailFlush = false,
      allowActiveUnsettled = false,
    } = options;

    if (
      job.metadata?.endReason === 'cancelled' ||
      (job.metadata?.failedVideoSegments?.length ?? 0) > 0
    ) {
      return false;
    }
    if (
      job.metadata?.videoSettled === false &&
      !(allowActiveUnsettled && this.isLiveActiveRecording(job))
    ) {
      return false;
    }
    if (this.isJobCancelled(job)) {
      return allowSingleJobSettledTailFlush;
    }
    if (job.status === JOB_STATUS.FAILED) {
      const endReason = String(job.metadata?.endReason || '');
      const eligibleDropReason =
        endReason === 'heartbeat_timeout' ||
        endReason === 'ffmpeg_error' ||
        endReason === 'stream_refresh_failed';
      if (
        job.metadata?.videoSettled === true &&
        Boolean(job.metadata?.confirmedOfflineAfterDrop) &&
        eligibleDropReason
      ) {
        return true;
      }
      return allowSingleJobSettledTailFlush && !endReason;
    }
    return true;
  }

  private hasCommittedSegmentsFromJob(
    segJob: Job,
    plannedKeys: Set<string>
  ): boolean {
    if (plannedKeys.size === 0) return false;
    const uploaded = segJob.metadata?.uploadedSegments || [];
    return uploaded.some((k: string) => plannedKeys.has(k));
  }

  /**
   * 严格按单调分片序号消费连续就绪前缀：一旦遇到中间缺口或未完成转写分片，立即截断，避免永久乱序。
   */
  private extractContiguousReadyPrefix(
    segJob: Job,
    plannedKeys: Set<string>,
    requireTranscript: boolean
  ): { contiguousUnplannedKeys: string[]; hitUnreadyGap: boolean } {
    const readyKeys = this.getUploadedVideoKeys(segJob, requireTranscript);
    const readySet = new Set(readyKeys);
    const allUploadedKeys = (segJob.metadata?.uploadedSegments || []).filter(
      (k: string) => k.includes('/video/')
    );

    const orderedUploaded = orderJobSegmentKeys(allUploadedKeys);
    const contiguous: string[] = [];
    let expectedCanonicalSeq: number | undefined;
    let hitGap = false;

    for (const key of orderedUploaded) {
      const baseName = key.split('/').pop() || '';
      const seqMatch = baseName.match(/^segment_\d{8}_\d{6}_(\d{6})\.mkv$/);
      if (seqMatch) {
        const seq = Number(seqMatch[1]);
        if (expectedCanonicalSeq === undefined) {
          if (seq > 0 && plannedKeys.size === 0) {
            hitGap = true;
            break;
          }
          expectedCanonicalSeq = seq + 1;
        } else if (seq > expectedCanonicalSeq) {
          hitGap = true;
          break;
        } else {
          expectedCanonicalSeq = seq + 1;
        }
      }
      if (plannedKeys.has(key)) {
        continue;
      }
      if (!readySet.has(key)) {
        hitGap = true;
        break;
      }
      contiguous.push(key);
    }

    const knownExpectedCount = Math.max(
      Number(segJob.segmentCount || 0),
      Number(segJob.metadata?.totalSegments || 0)
    );
    if (
      !hitGap &&
      knownExpectedCount > 0 &&
      orderedUploaded.length < knownExpectedCount
    ) {
      hitGap = true;
    }

    return { contiguousUnplannedKeys: contiguous, hitUnreadyGap: hitGap };
  }

  private async queueAvailableParts(
    job: Job,
    flushRemainder: boolean,
    trigger: 'segment_callback' | 'flush' | 'queue_next' = 'segment_callback'
  ): Promise<void> {
    if (trigger === 'segment_callback' && this.isJobCancelled(job)) {
      return;
    }

    const streamer = await this.streamerService.findByStreamerId(
      job.streamerId
    );
    const uploadSettings = streamer?.uploadSettings || {};
    if (uploadSettings.autoUpload === false) {
      return;
    }

    const rhythm = this.normalizeRhythm(uploadSettings.rhythm);
    if (!rhythm) {
      return;
    }

    const sessionCtx =
      (await this.liveSessionService?.getSessionContextByJob(job)) ?? null;
    const siblingJobIds = sessionCtx
      ? sessionCtx.orderedJobs.map(item => item.job.jobId)
      : [];

    const existingSubmission =
      sessionCtx &&
      typeof this.submissionRepository.findPrimaryVodSubmissionForSession ===
        'function'
        ? await this.submissionRepository.findPrimaryVodSubmissionForSession(
            sessionCtx.session.id,
            siblingJobIds
          )
        : await this.findRhythmSubmission(job.jobId);

    if (
      existingSubmission &&
      this.isSubmissionBusy(existingSubmission.status)
    ) {
      return;
    }

    const plannedKeys = new Set(
      (existingSubmission?.parts || []).flatMap(part => part.s3Keys || [])
    );

    const intervalMs = rhythm.intervalMinutes * 60_000;
    const minTailDurationMs =
      intervalMs >= 10 * 60_000
        ? Math.min(5 * 60_000, Math.floor(intervalMs * 0.12))
        : 0;
    const candidateEntries: Array<
      SubmissionChunk & {
        jobId?: string;
        liveSessionPartIndex?: number;
      }
    > = [];

    if (sessionCtx && sessionCtx.orderedJobs.length > 0) {
      if (
        flushRemainder &&
        !this.isJobEligibleForAutoRhythm(job, {
          allowSingleJobSettledTailFlush: false,
          allowActiveUnsettled: false,
        })
      ) {
        return;
      }

      const orderedEntries: OrderedSegmentEntry[] = [];
      let allIncludedJobsTerminalOrFlushing = true;
      let blockedByEarlierUnsettledJob = false;

      for (const {
        job: segJob,
        partIndex: segPartIndex,
      } of sessionCtx.orderedJobs) {
        if (segJob.metadata?.storageDeleted) {
          continue;
        }
        if (
          !this.isJobEligibleForAutoRhythm(segJob, {
            allowSingleJobSettledTailFlush: false,
            allowActiveUnsettled: !flushRemainder || segJob.id !== job.id,
          })
        ) {
          continue;
        }

        const isSegTerminalOrFlushing =
          (segJob.id === job.id && flushRemainder) ||
          [
            JOB_STATUS.COMPLETED,
            JOB_STATUS.FAILED,
            JOB_STATUS.CANCELLED,
          ].includes(segJob.status as JOB_STATUS);

        const { contiguousUnplannedKeys, hitUnreadyGap } =
          this.extractContiguousReadyPrefix(
            segJob,
            plannedKeys,
            Boolean(uploadSettings.burnInSubtitles)
          );

        if (!isSegTerminalOrFlushing || hitUnreadyGap) {
          allIncludedJobsTerminalOrFlushing = false;
        }

        if (contiguousUnplannedKeys.length > 0) {
          const durations = videoDurationByMetadata(segJob.metadata);
          const target = segJob.metadata?.videoSegmentTargetMs;
          const fallback =
            Number.isFinite(target) && target > 0
              ? target
              : LEGACY_SEGMENT_DURATION_MS;
          const sessionKey =
            typeof segJob.metadata?.platformSessionKey === 'string'
              ? segJob.metadata.platformSessionKey
              : sessionCtx.session.platformSessionKey || undefined;

          for (const key of contiguousUnplannedKeys) {
            orderedEntries.push({
              key,
              durationMs: durations.get(key) ?? fallback,
              jobId: segJob.jobId,
              liveSessionPartIndex: segPartIndex,
              platformSessionKey: sessionKey,
            });
          }
        }

        if (!isSegTerminalOrFlushing || hitUnreadyGap) {
          blockedByEarlierUnsettledJob = true;
          break;
        }
      }

      const sessionChunks = planMultiJobSubmissionChunks(
        orderedEntries,
        intervalMs,
        !blockedByEarlierUnsettledJob &&
          (flushRemainder || allIncludedJobsTerminalOrFlushing),
        { minTailDurationMs }
      );
      candidateEntries.push(...sessionChunks);
    } else {
      const allowPublishedJobTailFlush =
        trigger !== 'segment_callback' &&
        Boolean(existingSubmission) &&
        this.hasCommittedSegmentsFromJob(job, plannedKeys);
      if (
        !this.isJobEligibleForAutoRhythm(job, {
          allowSingleJobSettledTailFlush: allowPublishedJobTailFlush,
          allowActiveUnsettled: !flushRemainder,
        })
      ) {
        return;
      }

      const { contiguousUnplannedKeys, hitUnreadyGap } =
        this.extractContiguousReadyPrefix(
          job,
          plannedKeys,
          Boolean(uploadSettings.burnInSubtitles)
        );
      if (contiguousUnplannedKeys.length === 0) {
        return;
      }
      const canFlushTail =
        !hitUnreadyGap &&
        (flushRemainder ||
          [
            JOB_STATUS.COMPLETED,
            JOB_STATUS.FAILED,
            JOB_STATUS.CANCELLED,
          ].includes(job.status as JOB_STATUS));
      const chunks = await planSubmissionChunks(
        job,
        contiguousUnplannedKeys,
        intervalMs,
        canFlushTail,
        { minTailDurationMs }
      );
      candidateEntries.push(...chunks);
    }

    if (candidateEntries.length === 0) {
      return;
    }

    if (existingSubmission) {
      const existingParts = this.submissionService.normalizeSubmissionParts(
        existingSubmission.parts || []
      );
      const newParts = candidateEntries.map((entry, index) =>
        this.submissionService.buildSubmissionPart(
          entry.keys,
          existingParts.length + index + 1,
          PartStatus.PENDING,
          rhythm.intervalMinutes,
          {
            duration: entry.duration,
            ...(entry.jobId ? { jobId: entry.jobId } : {}),
            ...(entry.sourceJobIds ? { sourceJobIds: entry.sourceJobIds } : {}),
            ...(entry.preserveKeyOrder ? { preserveKeyOrder: true } : {}),
            ...(entry.liveSessionPartIndex !== undefined
              ? { liveSessionPartIndex: entry.liveSessionPartIndex }
              : {}),
            burnInSubtitles: uploadSettings.burnInSubtitles,
          }
        )
      );

      if (
        typeof this.submissionRepository.appendPartsAtomically === 'function'
      ) {
        const appended = await this.submissionRepository.appendPartsAtomically(
          existingSubmission.id,
          () => newParts
        );
        if (!appended.shouldEnqueue) return;
      } else {
        existingSubmission.parts = [...existingParts, ...newParts];
        existingSubmission.totalParts = existingSubmission.parts.length;
        existingSubmission.completedParts = existingSubmission.parts.filter(
          part => part.status === PartStatus.COMPLETED
        ).length;
        existingSubmission.status = SubmissionStatus.PENDING;
        existingSubmission.lastError = null;
        await this.submissionRepository.save(existingSubmission);
      }

      if (sessionCtx) {
        await this.liveSessionService?.linkSubmissionToSession(
          existingSubmission.id,
          sessionCtx.session.id,
          'vod'
        );
      }

      await this.enqueueSubmission(
        existingSubmission.id,
        existingSubmission.bvid ? 6 : 3
      );

      this.logger.info('Queued segmented append submission', {
        jobId: job.jobId,
        liveSessionId: sessionCtx?.session.id ?? null,
        submissionId: existingSubmission.id,
        newPartCount: newParts.length,
      });
      return;
    }

    const parts = candidateEntries.map((entry, index) =>
      this.submissionService.buildSubmissionPart(
        entry.keys,
        index + 1,
        PartStatus.PENDING,
        rhythm.intervalMinutes,
        {
          duration: entry.duration,
          ...(entry.jobId ? { jobId: entry.jobId } : {}),
          ...(entry.sourceJobIds ? { sourceJobIds: entry.sourceJobIds } : {}),
          ...(entry.preserveKeyOrder ? { preserveKeyOrder: true } : {}),
          ...(entry.liveSessionPartIndex !== undefined
            ? { liveSessionPartIndex: entry.liveSessionPartIndex }
            : {}),
          burnInSubtitles: uploadSettings.burnInSubtitles,
        }
      )
    );
    const submission = await this.submissionService.createSubmission({
      jobId: job.jobId,
      parts,
      title: uploadSettings.title,
      description: uploadSettings.description,
      tags: uploadSettings.tags || [],
      humanType2: uploadSettings.humanType2,
      collection: uploadSettings.collection,
      burnInSubtitles: uploadSettings.burnInSubtitles,
    });

    await this.enqueueSubmission(submission.id, submission.bvid ? 6 : 3);

    this.logger.info('Queued first segmented submission', {
      jobId: job.jobId,
      liveSessionId: sessionCtx?.session.id ?? null,
      submissionId: submission.id,
      partCount: parts.length,
    });
  }

  private normalizeRhythm(
    settings?: SubmissionRhythmSettings
  ): { intervalMinutes: number } | null {
    if (settings?.mode !== 'segmented') {
      return null;
    }

    const rawInterval = Number(settings.intervalMinutes);
    const intervalMinutes = Number.isFinite(rawInterval)
      ? Math.floor(rawInterval)
      : DEFAULT_INTERVAL_MINUTES;

    return {
      intervalMinutes: Math.min(
        Math.max(intervalMinutes, MIN_INTERVAL_MINUTES),
        MAX_INTERVAL_MINUTES
      ),
    };
  }

  private getUploadedVideoKeys(job: Job, requireTranscript: boolean): string[] {
    const videoKeys = orderJobSegmentKeys(
      (job.metadata?.uploadedSegments || []).filter(key =>
        key.includes('/video/')
      )
    );
    if (!requireTranscript) {
      return videoKeys;
    }

    const transcriptSegmentIds = new Set(
      (job.metadata?.transcriptIndex?.segments || []).map(segment =>
        String(segment.segmentId)
      )
    );
    const readyKeys = videoKeys.filter(key =>
      transcriptSegmentIds.has(this.getSegmentId(key))
    );

    if (readyKeys.length < videoKeys.length) {
      this.logger.info('Waiting for transcript segments before submission', {
        jobId: job.jobId,
        uploadedVideoSegments: videoKeys.length,
        transcriptReadyVideoSegments: readyKeys.length,
      });
    }

    return readyKeys;
  }

  private getSegmentId(s3Key: string): string {
    return s3Key
      .split('/')
      .pop()!
      .replace(/\.[^.]+$/, '');
  }

  private async findRhythmSubmission(jobId: string) {
    const submissions = await this.submissionRepository.findByJobId(jobId);
    return (
      submissions.find(submission =>
        this.isRhythmSubmission(submission.parts || [])
      ) || null
    );
  }

  private isRhythmSubmission(parts: SubmissionPart[]): boolean {
    return parts.some(part => Boolean(part.rhythmIntervalMinutes));
  }

  private isSubmissionBusy(status: SubmissionStatus): boolean {
    return [
      SubmissionStatus.PENDING,
      SubmissionStatus.UPLOADING,
      SubmissionStatus.SUBMITTING,
    ].includes(status);
  }

  private async enqueueSubmission(
    submissionId: string,
    attempts = 3
  ): Promise<void> {
    const queue = this.bullFramework.getQueue('bilibili-submission');
    if (!queue) {
      this.logger.warn('Bilibili submission queue is unavailable', {
        submissionId,
      });
      return;
    }

    await queue.addJobToQueue(
      { submissionId },
      {
        attempts,
        backoff: { type: 'exponential', delay: 60_000 },
      }
    );
  }

  private async withJobLock<T>(
    jobKey: string,
    task: () => Promise<T>
  ): Promise<T> {
    const previous = this.locks.get(jobKey) || Promise.resolve();
    const current = previous.catch(() => undefined).then(task);
    const cleanup = current.finally(() => {
      if (this.locks.get(jobKey) === cleanup) {
        this.locks.delete(jobKey);
      }
    });
    this.locks.set(jobKey, cleanup);

    return current;
  }
}
