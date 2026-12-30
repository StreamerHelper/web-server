import { Framework, IProcessor, Processor } from '@midwayjs/bullmq';
import { ILogger, Inject, Logger } from '@midwayjs/core';
import {
  BilibiliSubmissionEntity,
  PartStatus,
  SubmissionStatus,
} from '../entity/bilibili-submission.entity';
import { Job } from '../entity/job.entity';
import {
  RecordingAutoDeleteSettings,
  JOB_STATUS,
  StorageDeleteJobData,
} from '../interface';
import { BilibiliSubmissionRepository } from '../repository/bilibili-submission.repository';
import { JobService } from '../service/job.service';
import { StreamerService } from '../service/streamer.service';
import { BilibiliUploadService } from '../service/bilibili-upload.service';
import { normalizeAutoDeleteSettings } from '../utils/record-settings';

const IN_PROGRESS_SUBMISSION_STATUSES = new Set<SubmissionStatus>([
  SubmissionStatus.PENDING,
  SubmissionStatus.UPLOADING,
  SubmissionStatus.SUBMITTING,
]);

const SUBMISSION_DELETE_RETRY_DELAY = 15 * 60 * 1000;

@Processor('storage-delete')
export class StorageDeleteProcessor implements IProcessor {
  @Inject()
  private jobService: JobService;

  @Inject()
  private streamerService: StreamerService;

  @Inject()
  private submissionRepository: BilibiliSubmissionRepository;

  @Inject()
  private uploadService: BilibiliUploadService;

  @Inject()
  private bullFramework: Framework;

  @Logger()
  private logger: ILogger;

  async execute(data: StorageDeleteJobData) {
    const { id, reason = 'scheduled' } = data;
    const job = await this.jobService.findById(id);

    if (!job) {
      this.logger.warn('Storage delete skipped because job was not found', {
        id,
        reason,
      });
      return { status: 'skipped', id };
    }

    if (reason === 'scheduled') {
      const currentSettingsCheck = await this.checkCurrentAutoDeleteSettings(
        job,
        data
      );
      if (currentSettingsCheck) {
        return currentSettingsCheck;
      }

      const submissionCheck = await this.checkSubmissionDeletionGuard(
        job,
        data
      );
      if (submissionCheck) {
        return submissionCheck;
      }
    }

    const result = await this.jobService.deleteJobStorage(id, reason);

    return {
      status: 'completed',
      id,
      deletedKeys: result.deletedKeys.length,
    };
  }

  private async checkCurrentAutoDeleteSettings(
    job: Job,
    data: StorageDeleteJobData
  ) {
    const streamer = await this.streamerService.findByStreamerId(
      job.streamerId
    );
    const currentAutoDelete = normalizeAutoDeleteSettings(
      streamer?.recordSettings?.autoDelete
    );

    if (!streamer || streamer.platform !== job.platform || !currentAutoDelete) {
      await this.jobService.updateMetadata(job.id, {
        storageDeleteSkippedAt: new Date().toISOString(),
        storageDeleteSkipReason: !streamer
          ? 'streamer_not_found'
          : streamer.platform !== job.platform
          ? 'streamer_platform_mismatch'
          : 'auto_delete_disabled',
      });
      this.logger.info('Storage delete skipped by current streamer settings', {
        id: job.id,
        jobId: job.jobId,
        streamerId: job.streamerId,
        platform: job.platform,
      });
      return { status: 'skipped', id: job.id };
    }

    const dueAt = this.resolveCurrentDueAt(job, currentAutoDelete);
    const delayMs = dueAt.getTime() - Date.now();
    if (delayMs <= 0) {
      return null;
    }

    const queue = this.bullFramework.getQueue('storage-delete');
    await queue?.addJobToQueue(data, { delay: delayMs });
    await this.jobService.updateMetadata(job.id, {
      autoDelete: currentAutoDelete,
      storageDeleteScheduledAt: dueAt.toISOString(),
      storageDeleteDelayMinutes: currentAutoDelete.delayMinutes,
    });
    this.logger.info('Storage delete deferred by current streamer settings', {
      id: job.id,
      jobId: job.jobId,
      delayMs,
      scheduledAt: dueAt.toISOString(),
    });

    return { status: 'deferred', id: job.id };
  }

  private async checkSubmissionDeletionGuard(
    job: Job,
    data: StorageDeleteJobData
  ) {
    if (
      [
        JOB_STATUS.PENDING,
        JOB_STATUS.RECORDING,
        JOB_STATUS.STOPPING,
        JOB_STATUS.PROCESSING,
      ].includes(job.status as JOB_STATUS)
    ) {
      return this.deferDeleteForSubmission(
        job,
        data,
        'recording_incomplete',
        []
      );
    }

    const submissions =
      typeof this.submissionRepository.findCoveringSubmissionsForJob ===
      'function'
        ? await this.submissionRepository.findCoveringSubmissionsForJob(
            job.id,
            job.jobId
          )
        : await this.submissionRepository.findByJobId(job.jobId);
    const blockingSubmissions = submissions.filter(submission =>
      this.isSubmissionBlockingDelete(submission)
    );

    if (blockingSubmissions.length > 0) {
      const hasFailedSubmission = blockingSubmissions.some(
        submission => submission.status === SubmissionStatus.FAILED
      );
      return this.deferDeleteForSubmission(
        job,
        data,
        hasFailedSubmission ? 'submission_failed' : 'submission_incomplete',
        blockingSubmissions
      );
    }

    if (submissions.length === 0) {
      const streamer = await this.streamerService.findByStreamerId(
        job.streamerId
      );
      if (streamer && streamer.uploadSettings?.autoUpload !== false) {
        return this.deferDeleteForSubmission(
          job,
          data,
          'submission_missing',
          []
        );
      }
    }

    if (submissions.length > 0) {
      const submittedKeys = new Set(
        submissions.flatMap(submission =>
          (submission.parts || []).flatMap(part => part.s3Keys || [])
        )
      );
      const missingKeys = (job.metadata?.uploadedSegments || []).filter(
        key => key.includes('/video/') && !submittedKeys.has(key)
      );
      if (missingKeys.length > 0 || job.metadata?.failedVideoSegments?.length) {
        return this.deferDeleteForSubmission(
          job,
          data,
          'submission_coverage_incomplete',
          submissions
        );
      }

      const reviewCheck = await this.checkArchiveReviewGuard(
        job,
        data,
        submissions
      );
      if (reviewCheck) {
        return reviewCheck;
      }
    }

    return null;
  }

  /**
   * 稿件已经投出去但仍然在 B 站审核中，或者远端分 P 数尚未与本地同步完成时不删原片。
   */
  private async checkArchiveReviewGuard(
    job: Job,
    data: StorageDeleteJobData,
    submissions: BilibiliSubmissionEntity[]
  ) {
    const published = submissions.filter(
      submission =>
        submission.status === SubmissionStatus.COMPLETED &&
        Boolean(submission.bvid)
    );
    if (published.length === 0) {
      return null;
    }

    const deferredCount = Number(
      job.metadata?.storageDeleteReviewDeferCount || 0
    );
    const jobVideoKeys = new Set(
      (job.metadata?.uploadedSegments || []).filter(k => k.includes('/video/'))
    );

    for (const submission of published) {
      const subParts = submission.parts || [];
      if (subParts.some(p => p.remoteSynced === false)) {
        return this.deferDeleteForSubmission(
          job,
          data,
          'submission_remote_sync_pending',
          [submission]
        );
      }

      const coveringParts = subParts.filter(
        p =>
          p.jobId === job.jobId ||
          (p.s3Keys || []).some(k => jobVideoKeys.has(k))
      );
      const maxRequiredPartIndex =
        coveringParts.length > 0
          ? Math.max(...coveringParts.map(p => Number(p.index || 1)))
          : Math.max(1, subParts.length);

      const info = await this.uploadService.getArchiveInfo({
        bvid: submission.bvid || undefined,
        avid: Number(submission.avid || 0) || undefined,
      });

      if (!info && subParts.length > 1) {
        return this.deferDeleteForSubmission(
          job,
          data,
          'archive_remote_verify_unavailable',
          [submission]
        );
      }

      if (
        info &&
        Number.isFinite(info.videos) &&
        info.videos < maxRequiredPartIndex
      ) {
        this.logger.warn(
          'Storage delete blocked because remote Bilibili archive has fewer parts than local submission covering this job',
          {
            id: job.id,
            jobId: job.jobId,
            submissionId: submission.id,
            bvid: info.bvid,
            remoteParts: info.videos,
            requiredPartIndex: maxRequiredPartIndex,
          }
        );
        return this.deferDeleteForSubmission(
          job,
          data,
          'archive_remote_parts_mismatch',
          [submission]
        );
      }

      if (info && info.state !== 0 && deferredCount < 24) {
        await this.jobService.updateMetadata(job.id, {
          storageDeleteReviewDeferCount: deferredCount + 1,
        });
        this.logger.info(
          'Storage delete deferred because bilibili archive is still under review',
          {
            id: job.id,
            jobId: job.jobId,
            submissionId: submission.id,
            bvid: info.bvid,
            state: info.state,
            deferredCount: deferredCount + 1,
          }
        );
        return this.deferDeleteForSubmission(
          job,
          data,
          'archive_in_review',
          [submission]
        );
      }
    }

    return null;
  }

  private isSubmissionBlockingDelete(
    submission: BilibiliSubmissionEntity
  ): boolean {
    if (IN_PROGRESS_SUBMISSION_STATUSES.has(submission.status)) {
      return true;
    }

    if (submission.status === SubmissionStatus.FAILED) {
      return true;
    }

    return (
      submission.status !== SubmissionStatus.COMPLETED ||
      !submission.bvid ||
      !submission.avid ||
      !submission.parts?.length ||
      submission.totalParts !== submission.parts.length ||
      submission.completedParts !== submission.parts.length ||
      submission.parts.some(
        part =>
          part.status !== PartStatus.COMPLETED || !part.filename || !part.cid
      )
    );
  }

  private async deferDeleteForSubmission(
    job: Job,
    data: StorageDeleteJobData,
    reason: string,
    submissions: BilibiliSubmissionEntity[]
  ) {
    const queue = this.bullFramework.getQueue('storage-delete');
    await queue?.addJobToQueue(data, {
      delay: SUBMISSION_DELETE_RETRY_DELAY,
    });
    await this.jobService.updateMetadata(job.id, {
      storageDeleteDeferredAt: new Date().toISOString(),
      storageDeleteDeferReason: reason,
      storageDeleteBlockingSubmissions: submissions.map(submission => ({
        id: submission.id,
        status: submission.status,
        totalParts: submission.totalParts,
        completedParts: submission.completedParts,
        lastError: submission.lastError,
      })),
    });

    this.logger.info('Storage delete deferred for bilibili submission', {
      id: job.id,
      jobId: job.jobId,
      reason,
      delayMs: SUBMISSION_DELETE_RETRY_DELAY,
      blockingSubmissions: submissions.length,
    });

    return { status: 'deferred', id: job.id };
  }

  private resolveCurrentDueAt(
    job: Job,
    autoDelete: RecordingAutoDeleteSettings
  ): Date {
    const anchor =
      job.endTime || job.updatedAt || job.createdAt || new Date();
    const delayMs = Math.max(0, autoDelete.delayMinutes || 0) * 60 * 1000;
    return new Date(new Date(anchor).getTime() + delayMs);
  }
}
