import {
  Config,
  ILogger,
  Inject,
  Logger,
  Provide,
  Scope,
  ScopeEnum,
} from '@midwayjs/core';
import { InjectEntityModel } from '@midwayjs/typeorm';
import { nanoid } from 'nanoid';
import { In, LessThan, Repository } from 'typeorm';
import { Job, Streamer } from '../entity';
import {
  Highlight,
  JOB_STATUS,
  JobStatus,
  JobSubmissionSummary,
} from '../interface';
import { BilibiliSubmissionRepository } from '../repository/bilibili-submission.repository';
import { parseVideoSegmentTimestamp } from '../utils/video-segment-time';
import { videoDurationByMetadata } from '../utils/video-segments';
import {
  JobLiveSessionSummary,
  LiveSessionOverview,
  LiveSessionService,
} from './live-session.service';
import { StorageService } from './storage.service';
import { SubmissionTemplateService } from './submission-template.service';
import dayjs = require('dayjs');

export interface JobStorageDeletionResult {
  jobId: string;
  deletedKeys: string[];
}

@Provide()
@Scope(ScopeEnum.Singleton)
export class JobService {
  @Config('streamerhelper.appRole')
  private appRole: 'backend' | 'media-worker';

  private interruptedJobsRecovery: Promise<number> | null = null;

  private static readonly ARRAY_METADATA_FIELDS = new Set([
    'uploadedSegments',
    'failedVideoSegments',
    'uploadedDanmakuSegments',
    'failedDanmakuSegments',
    'highlights',
  ]);

  @InjectEntityModel(Job)
  jobModel: Repository<Job>;

  @InjectEntityModel(Streamer)
  streamerModel: Repository<Streamer>;

  @Inject()
  storageService: StorageService;

  @Inject()
  submissionTemplateService: SubmissionTemplateService;

  @Inject()
  bilibiliSubmissionRepository: BilibiliSubmissionRepository;

  @Inject()
  liveSessionService?: LiveSessionService;

  @Logger()
  private logger: ILogger;

  async create(
    data: Partial<Job>,
    sessionAnchor?: {
      platformSessionKey?: string;
      platformLiveStartedAtMs?: number;
    }
  ): Promise<Job> {
    await this.recoverInterruptedJobsOnStartup();

    this.logger.debug('Creating job', { data });

    let coverPath = data.coverPath;
    if (coverPath === undefined && data.streamerId) {
      const streamer = await this.streamerModel.findOne({
        where: { streamerId: data.streamerId },
      });
      coverPath = streamer?.coverPath ?? null;
    }

    const jobData = {
      ...data,
      jobId: data.jobId || this.generateJobId(),
      coverPath: coverPath ?? null,
    };

    const job = this.jobModel.create(jobData);
    const saved = await this.jobModel.save(job);

    if (this.liveSessionService) {
      await this.liveSessionService
        .attachJobToLiveSession({
          job: saved,
          platformSessionKey: sessionAnchor?.platformSessionKey,
          platformLiveStartedAtMs: sessionAnchor?.platformLiveStartedAtMs,
        })
        .catch(err => {
          this.logger?.warn('Failed to attach job to live session', {
            jobId: saved.jobId,
            error: err instanceof Error ? err.message : String(err),
          });
        });
    }

    return saved;
  }

  private generateJobId(): string {
    return nanoid(12);
  }

  async findById(id: string): Promise<Job | null> {
    return await this.jobModel.findOne({ where: { id } });
  }

  async findStatusById(id: string): Promise<JobStatus | null> {
    const job = await this.jobModel.findOne({
      select: { status: true },
      where: { id },
    });
    return job?.status ?? null;
  }

  async findByJobId(jobId: string): Promise<Job | null> {
    return await this.jobModel.findOne({ where: { jobId } });
  }

  async findByStreamers(
    streamerId: string,
    platform: string
  ): Promise<Job | null> {
    return await this.jobModel.findOne({
      where: { streamerId, platform },
      order: { createdAt: 'DESC' },
    });
  }

  async findAll(
    sortBy: 'createdAt' | 'updatedAt' | 'startTime' | 'endTime' = 'createdAt',
    sortOrder: 'ASC' | 'DESC' = 'DESC',
    limit = 50,
    offset = 0
  ): Promise<{ jobs: Job[]; total: number }> {
    const [jobs, total] = await this.jobModel.findAndCount({
      order: { [sortBy]: sortOrder, id: sortOrder },
      take: limit,
      skip: offset,
    });
    return { jobs, total };
  }

  async findByStreamerId(
    streamerId: string,
    sortBy: 'createdAt' | 'updatedAt' | 'startTime' | 'endTime' = 'createdAt',
    sortOrder: 'ASC' | 'DESC' = 'DESC',
    limit = 50,
    offset = 0
  ): Promise<{ jobs: Job[]; total: number }> {
    const [jobs, total] = await this.jobModel.findAndCount({
      where: { streamerId },
      order: { [sortBy]: sortOrder, id: sortOrder },
      take: limit,
      skip: offset,
    });
    return { jobs, total };
  }

  async findByStatus(
    status: JobStatus,
    sortBy: 'createdAt' | 'updatedAt' | 'startTime' | 'endTime' = 'createdAt',
    sortOrder: 'ASC' | 'DESC' = 'DESC',
    limit = 50,
    offset = 0
  ): Promise<{ jobs: Job[]; total: number }> {
    const [jobs, total] = await this.jobModel.findAndCount({
      where: { status },
      order: { [sortBy]: sortOrder, id: sortOrder },
      take: limit,
      skip: offset,
    });
    return { jobs, total };
  }

  async findByLiveSessionId(
    liveSessionId: string,
    status?: JobStatus,
    sortBy: 'createdAt' | 'updatedAt' | 'startTime' | 'endTime' = 'createdAt',
    sortOrder: 'ASC' | 'DESC' = 'DESC',
    limit = 50,
    offset = 0
  ): Promise<{ jobs: Job[]; total: number }> {
    const jobUuids =
      (await this.liveSessionService?.getJobUuidsForSession(liveSessionId)) ??
      [];
    if (jobUuids.length === 0) {
      return { jobs: [], total: 0 };
    }

    const where: Record<string, unknown> = { id: In(jobUuids) };
    if (status) {
      where.status = status;
    }

    const [jobs, total] = await this.jobModel.findAndCount({
      where,
      order: { [sortBy]: sortOrder, id: sortOrder },
      take: limit,
      skip: offset,
    });
    return { jobs, total };
  }

  async listLiveSessionsWithSubmissions(options?: {
    streamerId?: string;
    platform?: string;
    limit?: number;
    offset?: number;
  }): Promise<{
    sessions: Array<
      LiveSessionOverview & { submissions: JobSubmissionSummary[] }
    >;
    total: number;
  }> {
    if (!this.liveSessionService?.listSessions) {
      return { sessions: [], total: 0 };
    }

    const { sessions, total } = await this.liveSessionService.listSessions(
      options
    );
    if (sessions.length === 0) {
      return { sessions: [], total };
    }

    const fallbackJobIdsBySessionId = new Map<string, string[]>(
      sessions.map(s => [s.id, s.jobDisplayIds])
    );
    const submissionsMap =
      typeof this.bilibiliSubmissionRepository
        ?.findSubmissionsByLiveSessionIds === 'function'
        ? await this.bilibiliSubmissionRepository.findSubmissionsByLiveSessionIds(
            sessions.map(s => s.id),
            fallbackJobIdsBySessionId
          )
        : new Map();

    return {
      sessions: sessions.map(s => {
        const subs = [...(submissionsMap.get(s.id) ?? [])].sort(
          (a: any, b: any) =>
            new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
        );
        return {
          ...s,
          submissions: subs.map((sub: any) => ({
            id: sub.id,
            jobId: sub.jobId,
            liveSessionId: s.id,
            title: sub.title,
            status: sub.status,
            bvid: sub.bvid,
            avid: sub.avid,
            totalParts: sub.totalParts,
            completedParts: sub.completedParts,
            lastError: sub.lastError,
            createdAt: sub.createdAt,
            updatedAt: sub.updatedAt,
          })),
        };
      }),
      total,
    };
  }

  async findActiveJobs(): Promise<Job[]> {
    return await this.jobModel.find({
      where: {
        status: In([JOB_STATUS.RECORDING, JOB_STATUS.STOPPING] as JobStatus[]),
      },
      order: { createdAt: 'ASC' },
    });
  }

  async recoverInterruptedJobsOnStartup(): Promise<number> {
    if (this.appRole === 'media-worker') return 0;
    if (!this.interruptedJobsRecovery) {
      this.interruptedJobsRecovery = this.markInterruptedJobsAsFailed().catch(
        error => {
          this.interruptedJobsRecovery = null;
          throw error;
        }
      );
    }

    return this.interruptedJobsRecovery;
  }

  private static readonly STARTUP_RESUME_WINDOW_MS = 10 * 60 * 1000;

  private async markInterruptedJobsAsFailed(): Promise<number> {
    const interruptedStatuses = [
      JOB_STATUS.PENDING,
      JOB_STATUS.RECORDING,
      JOB_STATUS.STOPPING,
      JOB_STATUS.PROCESSING,
    ] as JobStatus[];

    if (typeof (this.jobModel as any).find !== 'function') {
      const result = await this.jobModel.update(
        { status: In(interruptedStatuses) },
        {
          status: JOB_STATUS.FAILED,
          endTime: new Date(),
          errorMessage: 'Application restarted before recording completed',
        }
      );
      const affected = result.affected ?? 0;
      if (affected > 0) {
        this.logger.warn('Recovered interrupted recording jobs on startup', {
          affected,
        });
      }
      return affected;
    }

    const candidates = await this.jobModel.find({
      where: { status: In(interruptedStatuses) },
    });
    if (!candidates.length) {
      return 0;
    }

    const now = Date.now();
    const bootIso = new Date(now).toISOString();
    const failIds: string[] = [];
    const settleCompleteIds: string[] = [];
    const resumableJobs: Job[] = [];

    for (const job of candidates) {
      const uploadedVideoCount = (job.metadata?.uploadedSegments || []).filter(
        (k: string) => typeof k === 'string' && k.includes('/video/')
      ).length;
      const failedVideoCount = (job.metadata?.failedVideoSegments || []).length;
      const expectedTotal = Number(job.metadata?.totalSegments || 0);
      const lastActivity = Math.max(
        Number(job.metadata?.lastFFmpegOutputTime || 0),
        job.updatedAt ? new Date(job.updatedAt).getTime() : 0
      );

      if (
        (job.status === JOB_STATUS.PROCESSING ||
          job.status === JOB_STATUS.STOPPING) &&
        !job.metadata?.transcodeInProgress &&
        expectedTotal > 0 &&
        uploadedVideoCount >= expectedTotal &&
        failedVideoCount === 0
      ) {
        settleCompleteIds.push(job.id);
        continue;
      }

      const hasProgress =
        (job.segmentCount || 0) > 0 ||
        uploadedVideoCount > 0 ||
        Boolean(job.metadata?.restartCheckpoint);
      if (
        job.status === JOB_STATUS.RECORDING &&
        hasProgress &&
        lastActivity > 0 &&
        now - lastActivity <= JobService.STARTUP_RESUME_WINDOW_MS
      ) {
        resumableJobs.push(job);
        continue;
      }

      failIds.push(job.id);
    }

    let affected = 0;

    if (failIds.length > 0) {
      const res = await this.jobModel.update(
        { id: In(failIds) },
        {
          status: JOB_STATUS.FAILED,
          endTime: new Date(now),
          errorMessage: 'Application restarted before recording completed',
        }
      );
      affected += res.affected ?? failIds.length;
    }

    for (const id of settleCompleteIds) {
      await this.jobModel.update(
        { id },
        {
          status: JOB_STATUS.COMPLETED,
          endTime: new Date(now),
        }
      );
      await this.updateMetadata(id, { videoSettled: true }).catch(
        () => undefined
      );
      void this.liveSessionService
        ?.refreshSessionFromJob(id)
        .catch(() => undefined);
    }

    for (const job of resumableJobs) {
      await this.updateMetadata(job.id, {
        interruptedByStartupAt: bootIso,
      });
    }

    if (
      affected > 0 ||
      settleCompleteIds.length > 0 ||
      resumableJobs.length > 0
    ) {
      this.logger.warn('Processed interrupted recording jobs on startup', {
        failed: affected,
        settledCompleted: settleCompleteIds.length,
        preservedForResume: resumableJobs.length,
      });
    }

    return affected;
  }

  async findActiveJobForStreamer(
    streamerId: string,
    platform: string
  ): Promise<Job | null> {
    await this.recoverInterruptedJobsOnStartup();
    return this.jobModel.findOne({
      where: {
        streamerId,
        platform,
        status: In([
          JOB_STATUS.PENDING,
          JOB_STATUS.RECORDING,
          JOB_STATUS.STOPPING,
          JOB_STATUS.PROCESSING,
        ]),
      },
      order: { createdAt: 'DESC' },
    });
  }

  async findRecentStreamerJobs(
    streamerId: string,
    platform: string,
    limit = 3
  ): Promise<Job[]> {
    if (typeof (this.jobModel as any).find !== 'function') {
      return [];
    }
    return this.jobModel.find({
      where: {
        streamerId,
        platform: platform as any,
      },
      order: { createdAt: 'DESC' },
      take: Math.max(1, Math.min(20, limit)),
    });
  }

  async reclaimOrphanedRecording(
    job: Job,
    heartbeatTimeoutMs: number
  ): Promise<boolean> {
    if (this.appRole === 'media-worker') return false;
    const now = Date.now();
    const lastActivity = Math.max(
      job.metadata?.lastFFmpegOutputTime ?? 0,
      job.updatedAt.getTime()
    );
    const elapsed = now - lastActivity;
    if (elapsed <= heartbeatTimeoutMs) return false;

    if (job.metadata?.streamRecoveryInProgress) {
      const recoveryStartedAt = job.metadata.streamRecoveryLastAt
        ? Date.parse(job.metadata.streamRecoveryLastAt)
        : job.updatedAt.getTime();
      const nextRetryAt = Date.parse(
        job.metadata.streamRecoveryNextRetryAt || ''
      );
      if (
        now - recoveryStartedAt <= Math.max(heartbeatTimeoutMs * 10, 120000) ||
        now - nextRetryAt <= Math.max(heartbeatTimeoutMs * 2, 60000)
      ) {
        return false;
      }
    }

    const result = await this.jobModel.update(
      {
        id: job.id,
        status: job.status,
        updatedAt: LessThan(new Date(now - heartbeatTimeoutMs)),
      },
      {
        status: JOB_STATUS.FAILED,
        endTime: new Date(now),
        errorMessage: `Heartbeat timeout: ${elapsed}ms elapsed`,
      }
    );
    if (!result.affected) return false;
    this.logger.warn('Reclaimed stale recording without an owner', {
      jobId: job.jobId,
      streamerId: job.streamerId,
      platform: job.platform,
      elapsed,
    });
    void this.liveSessionService
      ?.refreshSessionFromJob(job.id)
      .catch(() => undefined);
    return true;
  }

  async updateStatus(
    id: string,
    status: JobStatus,
    errorMessage?: string
  ): Promise<void> {
    const updateData: any = { status };
    if (errorMessage) {
      updateData.errorMessage = errorMessage;
    }
    if (status === JOB_STATUS.RECORDING && !updateData.startTime) {
      if (typeof this.jobModel.findOne === 'function') {
        const existing = await this.jobModel
          .findOne({
            where: { id },
            select: { id: true, startTime: true } as any,
          })
          .catch(() => null);
        if (!existing?.startTime) {
          updateData.startTime = new Date();
        }
      } else {
        updateData.startTime = new Date();
      }
    }
    if (
      status === JOB_STATUS.COMPLETED ||
      status === JOB_STATUS.FAILED ||
      status === JOB_STATUS.CANCELLED
    ) {
      updateData.endTime = new Date();
    }
    await this.jobModel.update({ id }, updateData);
    void this.liveSessionService
      ?.refreshSessionFromJob(id)
      .catch(() => undefined);
  }

  async updateMetadata(
    id: string,
    metadata: Record<string, any>
  ): Promise<void> {
    if (Object.keys(metadata).length === 0) {
      return;
    }

    await this.jobModel.query(
      `
        UPDATE jobs
        SET metadata = COALESCE(metadata, '{}'::jsonb) || $2::jsonb,
            updated_at = NOW()
        WHERE id = $1
      `,
      [id, JSON.stringify(metadata)]
    );
  }

  async updateVideoPath(id: string, videoPath: string): Promise<void> {
    await this.jobModel.update({ id }, { videoPath });
  }

  async updateDanmakuPath(id: string, danmakuPath: string): Promise<void> {
    await this.jobModel.update({ id }, { danmakuPath });
  }

  async addSegment(id: string, duration?: number): Promise<void> {
    await this.jobModel.query(
      `
        UPDATE jobs
        SET segment_count = segment_count + 1,
            duration = COALESCE(duration, 0) + $2,
            updated_at = NOW()
        WHERE id = $1
      `,
      [id, duration || 0]
    );
    void this.liveSessionService
      ?.refreshSessionFromJob(id)
      .catch(() => undefined);
  }

  async updateDuration(id: string, duration: number): Promise<void> {
    await this.jobModel.update({ id }, { duration });
    void this.liveSessionService
      ?.refreshSessionFromJob(id)
      .catch(() => undefined);
  }

  async addUploadedSegment(id: string, s3Key: string): Promise<void> {
    await this.appendMetadataArrayValue(id, 'uploadedSegments', s3Key, true);
  }

  async addFailedVideoSegment(id: string, s3Key: string): Promise<void> {
    await this.appendMetadataArrayValue(id, 'failedVideoSegments', s3Key, true);
  }

  async addUploadedDanmakuSegment(id: string, s3Key: string): Promise<void> {
    await this.appendMetadataArrayValue(
      id,
      'uploadedDanmakuSegments',
      s3Key,
      true
    );
  }

  async addFailedDanmakuSegment(id: string, s3Key: string): Promise<void> {
    await this.appendMetadataArrayValue(
      id,
      'failedDanmakuSegments',
      s3Key,
      true
    );
  }

  async addHighlight(id: string, highlight: Highlight): Promise<void> {
    await this.appendMetadataArrayValue(id, 'highlights', highlight, false);
  }

  async cancel(id: string): Promise<void> {
    await this.jobModel.update(
      { id },
      { status: JOB_STATUS.CANCELLED, endTime: new Date() }
    );
  }

  async attachSubmissionSummaries<T extends Job>(
    jobs: T[]
  ): Promise<
    Array<
      T & {
        submissions: JobSubmissionSummary[];
        liveSession?: JobLiveSessionSummary | null;
      }
    >
  > {
    if (jobs.length === 0) {
      return [];
    }

    const jobIds = Array.from(
      new Set(jobs.map(job => job.jobId).filter(Boolean))
    );
    const jobUuids = Array.from(
      new Set(jobs.map(job => job.id).filter(Boolean))
    );
    const [directSubmissions, sessionMap] = await Promise.all([
      this.bilibiliSubmissionRepository?.findByJobIds
        ? this.bilibiliSubmissionRepository.findByJobIds(jobIds)
        : Promise.resolve([]),
      this.liveSessionService?.getSessionSummariesByJobUuids
        ? this.liveSessionService
            .getSessionSummariesByJobUuids(jobUuids)
            .catch(() => new Map<string, JobLiveSessionSummary>())
        : Promise.resolve(new Map<string, JobLiveSessionSummary>()),
    ]);

    const fallbackJobIdsBySessionId = new Map<string, string[]>();
    for (const job of jobs) {
      const s = sessionMap.get(job.id);
      if (!s || !job.jobId) continue;
      const list = fallbackJobIdsBySessionId.get(s.id) ?? [];
      list.push(job.jobId);
      fallbackJobIdsBySessionId.set(s.id, list);
    }

    const sessionIds = Array.from(
      new Set(Array.from(sessionMap.values()).map(s => s.id))
    );
    const sessionSubmissionsMap =
      sessionIds.length > 0 &&
      typeof this.bilibiliSubmissionRepository
        ?.findSubmissionsByLiveSessionIds === 'function'
        ? await this.bilibiliSubmissionRepository
            .findSubmissionsByLiveSessionIds(
              sessionIds,
              fallbackJobIdsBySessionId
            )
            .catch(() => new Map())
        : new Map();

    const directByJobId = new Map<string, any[]>();
    for (const submission of directSubmissions) {
      const items = directByJobId.get(submission.jobId) || [];
      items.push(submission);
      directByJobId.set(submission.jobId, items);
    }

    return jobs.map(job => {
      const liveSession = sessionMap.get(job.id) ?? null;
      const candidateMap = new Map<string, any>();

      for (const sub of directByJobId.get(job.jobId) ?? []) {
        candidateMap.set(sub.id, sub);
      }
      if (liveSession) {
        for (const sub of sessionSubmissionsMap.get(liveSession.id) ?? []) {
          candidateMap.set(sub.id, sub);
        }
      }

      const summaries: JobSubmissionSummary[] = Array.from(
        candidateMap.values()
      )
        .sort(
          (a, b) =>
            new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
        )
        .map(submission => {
          const matchedPartIndexes = (submission.parts || [])
            .filter((part: any) => {
              if (part.jobId) {
                return part.jobId === job.jobId;
              }
              const keys: string[] = part.s3Keys || [];
              if (
                keys.some(
                  k => k.includes(`/${job.jobId}/`) || k.includes(`/${job.id}/`)
                )
              ) {
                return true;
              }
              return submission.jobId === job.jobId;
            })
            .map((part: any) => Number(part.index))
            .filter((n: number) => Number.isFinite(n) && n > 0);

          return {
            id: submission.id,
            jobId: submission.jobId,
            liveSessionId: liveSession?.id ?? null,
            ...(matchedPartIndexes.length > 0 ? { matchedPartIndexes } : {}),
            title: submission.title,
            status: submission.status,
            bvid: submission.bvid,
            avid: submission.avid,
            totalParts: submission.totalParts,
            completedParts: submission.completedParts,
            lastError: submission.lastError,
            createdAt: submission.createdAt,
            updatedAt: submission.updatedAt,
          };
        });

      return Object.assign(job, {
        submissions: summaries,
        liveSession,
      });
    });
  }

  async attachSubmissionSummary<T extends Job>(
    job: T | null
  ): Promise<
    | (T & {
        submissions: JobSubmissionSummary[];
        liveSession?: JobLiveSessionSummary | null;
      })
    | null
  > {
    if (!job) {
      return null;
    }

    const [result] = await this.attachSubmissionSummaries([job]);
    return result;
  }

  async deleteJobStorage(
    id: string,
    reason: 'manual' | 'scheduled' = 'manual'
  ): Promise<JobStorageDeletionResult> {
    const job = await this.findById(id);
    if (!job) {
      throw new Error('Job not found');
    }

    const keys = await this.collectJobStorageKeys(job);
    const deletedKeys: string[] = [];

    for (let i = 0; i < keys.length; i += 50) {
      const batch = keys.slice(i, i + 50);
      await this.storageService.deleteMultiple(batch);
      deletedKeys.push(...batch);
    }

    await this.jobModel.update(
      { id },
      {
        videoPath: null,
        danmakuPath: null,
      }
    );
    await this.updateMetadata(id, {
      storageDeleted: true,
      storageDeletedAt: new Date().toISOString(),
      storageDeletedKeys: deletedKeys,
      storageDeleteReason: reason,
    });

    this.logger.info('Job storage deleted', {
      id,
      jobId: job.jobId,
      reason,
      deletedKeys: deletedKeys.length,
    });

    return {
      jobId: job.jobId,
      deletedKeys,
    };
  }

  private async appendMetadataArrayValue(
    id: string,
    field: string,
    value: unknown,
    unique: boolean
  ): Promise<void> {
    if (!JobService.ARRAY_METADATA_FIELDS.has(field)) {
      throw new Error(`Unsupported metadata array field: ${field}`);
    }

    await this.jobModel.query(
      `
        UPDATE jobs
        SET metadata = jsonb_set(
              COALESCE(metadata, '{}'::jsonb),
              '{${field}}',
              CASE
                WHEN $3::boolean
                  AND COALESCE(metadata->'${field}', '[]'::jsonb) @> jsonb_build_array($2::jsonb)
                THEN COALESCE(metadata->'${field}', '[]'::jsonb)
                ELSE COALESCE(metadata->'${field}', '[]'::jsonb) || jsonb_build_array($2::jsonb)
              END,
              true
            ),
            updated_at = NOW()
        WHERE id = $1
      `,
      [id, JSON.stringify(value), unique]
    );
  }

  async getStats(): Promise<{
    total: number;
    pending: number;
    recording: number;
    processing: number;
    completed: number;
    failed: number;
  }> {
    const [total, pending, recording, processing, completed, failed] =
      await Promise.all([
        this.jobModel.count(),
        this.jobModel.count({ where: { status: JOB_STATUS.PENDING } }),
        this.jobModel.count({ where: { status: JOB_STATUS.RECORDING } }),
        this.jobModel.count({ where: { status: JOB_STATUS.PROCESSING } }),
        this.jobModel.count({ where: { status: JOB_STATUS.COMPLETED } }),
        this.jobModel.count({ where: { status: JOB_STATUS.FAILED } }),
      ]);

    return { total, pending, recording, processing, completed, failed };
  }

  async cleanupOldJobs(days = 30): Promise<number> {
    const cutoffDate = dayjs().subtract(days, 'day').toDate();

    const result = await this.jobModel.delete({
      createdAt: LessThan(cutoffDate),
      status: In([
        JOB_STATUS.COMPLETED,
        JOB_STATUS.FAILED,
        JOB_STATUS.CANCELLED,
      ] as JobStatus[]),
    });

    return result.affected || 0;
  }

  async findAllGroupedByDate(
    streamerName?: string,
    startDate?: string,
    endDate?: string,
    minSegmentCount?: number,
    limit = 24,
    offset = 0
  ): Promise<{ groups: Record<string, any[]>; total: number }> {
    const queryBuilder = this.jobModel.createQueryBuilder('job');

    queryBuilder.select([
      'job.id',
      'job.jobId',
      'job.streamerId',
      'job.streamerName',
      'job.roomName',
      'job.platform',
      'job.status',
      'job.duration',
      'job.segmentCount',
      'job.startTime',
      'job.endTime',
      'job.createdAt',
      'job.coverPath',
    ]);
    queryBuilder.andWhere(
      "(job.metadata->>'storageDeleted') IS DISTINCT FROM 'true'"
    );

    if (streamerName) {
      queryBuilder.andWhere('job.streamerName = :streamerName', {
        streamerName,
      });
    }

    if (startDate) {
      const start = dayjs(startDate).startOf('day').toDate();
      queryBuilder.andWhere('job.startTime >= :startDate', {
        startDate: start,
      });
    }

    if (endDate) {
      const end = dayjs(endDate).endOf('day').toDate();
      queryBuilder.andWhere('job.startTime <= :endDate', { endDate: end });
    }

    if (minSegmentCount !== undefined) {
      queryBuilder.andWhere('job.segmentCount >= :minSegmentCount', {
        minSegmentCount,
      });
    }

    queryBuilder
      .orderBy('job.startTime', 'DESC', 'NULLS LAST')
      .addOrderBy('job.createdAt', 'DESC')
      .addOrderBy('job.id', 'DESC')
      .take(limit)
      .skip(offset);

    const [jobs, total] = await queryBuilder.getManyAndCount();
    const [streamerById, jobsWithSession] = await Promise.all([
      this.findStreamerMapForJobs(jobs),
      this.attachSubmissionSummaries(jobs),
    ]);

    const groups: Record<string, any[]> = {};

    for (const job of jobsWithSession) {
      const dateKey = job.startTime
        ? dayjs(job.startTime).format('YYYY-MM-DD')
        : dayjs(job.createdAt).format('YYYY-MM-DD');

      if (!groups[dateKey]) {
        groups[dateKey] = [];
      }

      const streamer = streamerById.get(job.streamerId);
      const displayTitle = this.resolveSubmissionTitle(job, streamer);

      groups[dateKey].push({
        id: job.id,
        jobId: job.jobId,
        title: displayTitle,
        streamerName: job.streamerName,
        roomName: job.roomName,
        platform: job.platform,
        status: job.status,
        duration: job.duration,
        segmentCount: job.segmentCount,
        startTime: job.startTime,
        endTime: job.endTime,
        coverUrl: await this.getSafeCoverUrl(job.id, job.coverPath),
        liveSession: job.liveSession ?? null,
        submissions: job.submissions ?? [],
      });
    }

    return { groups, total };
  }

  async getStreamerNames(): Promise<string[]> {
    const result = await this.jobModel
      .createQueryBuilder('job')
      .select('DISTINCT job.streamerName', 'streamerName')
      .orderBy('job.streamerName', 'ASC')
      .getRawMany();

    return result.map(r => r.streamerName);
  }

  private async findStreamerMapForJobs(
    jobs: Job[]
  ): Promise<Map<string, Streamer>> {
    const streamerIds = Array.from(
      new Set(jobs.map(job => job.streamerId).filter(Boolean))
    );

    if (streamerIds.length === 0) {
      return new Map();
    }

    const streamers = await this.streamerModel.find({
      where: { streamerId: In(streamerIds) },
    });

    return new Map(streamers.map(streamer => [streamer.streamerId, streamer]));
  }

  private resolveSubmissionTitle(job: Job, streamer?: Streamer): string {
    return this.submissionTemplateService.resolveTitle(
      streamer?.uploadSettings?.title,
      {
        streamerName: job.streamerName || streamer?.name,
        roomName: job.roomName,
        startedAt: job.startTime || job.createdAt,
      }
    );
  }

  private async getSafeCoverUrl(
    jobId: string,
    coverPath?: string | null
  ): Promise<string | null> {
    if (!jobId || !coverPath) {
      return null;
    }

    return `/api/jobs/${jobId}/cover`;
  }

  private async collectJobStorageKeys(job: Job): Promise<string[]> {
    const keys = new Set<string>();

    for (const key of [job.videoPath, job.danmakuPath, job.coverPath]) {
      this.addDeletableStorageKey(keys, key, job);
    }

    this.collectMetadataStorageKeys(keys, job.metadata, job);

    for (const prefix of this.getJobStoragePrefixes(job)) {
      const listedKeys = await this.storageService.list(prefix);
      for (const key of listedKeys) {
        this.addDeletableStorageKey(keys, key, job);
      }
    }

    return Array.from(keys).sort();
  }

  private collectMetadataStorageKeys(
    keys: Set<string>,
    value: unknown,
    job: Job
  ): void {
    if (typeof value === 'string') {
      this.addDeletableStorageKey(keys, value, job);
      return;
    }

    if (Array.isArray(value)) {
      for (const item of value) {
        this.collectMetadataStorageKeys(keys, item, job);
      }
      return;
    }

    if (value && typeof value === 'object') {
      for (const item of Object.values(value as Record<string, unknown>)) {
        this.collectMetadataStorageKeys(keys, item, job);
      }
    }
  }

  private addDeletableStorageKey(
    keys: Set<string>,
    value: unknown,
    job: Job
  ): void {
    if (typeof value !== 'string') {
      return;
    }

    const key = value.trim();
    if (!key || !this.isJobStorageKey(key, job)) {
      return;
    }

    keys.add(key);
  }

  private isJobStorageKey(key: string, job: Job): boolean {
    if (
      key.startsWith('/') ||
      key.includes('..') ||
      /^(https?:|wss?:|data:|\/\/)/i.test(key)
    ) {
      return false;
    }

    return this.getJobStoragePrefixes(job).some(prefix =>
      key.startsWith(prefix)
    );
  }

  private getJobStoragePrefixes(job: Job): string[] {
    const identifiers = Array.from(
      new Set([job.id, job.jobId].filter(Boolean))
    );
    return identifiers.flatMap(identifier => [
      `raw/${identifier}/`,
      `danmaku/${identifier}/`,
      `transcript/${identifier}/`,
      `processed/${identifier}/`,
      `merged/${identifier}/`,
      `jobs/${identifier}/`,
    ]);
  }

  /**
   * 按上传数组下标解析视频分片键与已记录时长（不依赖额外媒体时间轴表）。
   */
  async getVideoMedia(
    id: string,
    index: number
  ): Promise<{ s3Key: string; durationMs: number | null } | null> {
    if (!Number.isInteger(index) || index < 0 || index > 2_147_483_647) {
      return null;
    }

    if (typeof this.jobModel.query === 'function') {
      const [video] = (await this.jobModel.query(
        `
          SELECT
            (metadata -> 'uploadedSegments' ->> $2::int) AS "s3Key",
            (metadata -> 'segmentDurationsMs' ->> (metadata -> 'uploadedSegments' ->> $2::int)) AS "durationMs"
          FROM jobs
          WHERE id = $1
            AND jsonb_typeof(metadata -> 'uploadedSegments') = 'array'
            AND jsonb_typeof(metadata -> 'uploadedSegments' -> $2::int) = 'string'
        `,
        [id, index]
      )) as Array<{ s3Key: string; durationMs: string | number | null }>;
      if (!video?.s3Key?.trim()) return null;

      const ms = Number(video.durationMs);
      return {
        s3Key: video.s3Key,
        durationMs: Number.isSafeInteger(ms) && ms > 0 && ms !== 1000 ? ms : null,
      };
    }

    const job = await this.findById(id);
    const s3Key = job?.metadata?.uploadedSegments?.[index];
    if (!s3Key || typeof s3Key !== 'string') return null;
    const ms = Number(job.metadata?.segmentDurationsMs?.[s3Key]);
    return {
      s3Key,
      durationMs: Number.isSafeInteger(ms) && ms > 0 && ms !== 1000 ? ms : null,
    };
  }

  async getJobVideos(id: string): Promise<any> {
    const job = await this.findById(id);
    if (!job) {
      return null;
    }

    const durationsByKey = videoDurationByMetadata(job.metadata);
    const uploadedSegments = job.metadata?.uploadedSegments || [];

    const rawVideos = uploadedSegments.map((s3Key: string, index: number) => {
      const filename = s3Key.split('/').pop() || `segment_${index}.mkv`;
      const timestamp = parseVideoSegmentTimestamp(filename);

      return {
        index,
        filename,
        s3Key,
        timestamp,
      };
    });

    const firstTimestamp =
      rawVideos.find(video => video.timestamp !== null)?.timestamp ?? null;
    const defaultSegmentDuration =
      job.metadata?.videoSegmentTargetMs ??
      (rawVideos.length > 0
        ? Math.max(Math.round(job.duration / rawVideos.length), 10_000)
        : 10_000);

    let cumulativeMs = 0;
    const hasRecordedDurations = durationsByKey.size > 0;
    const videos = rawVideos.map((video, index) => {
      const recordedDuration = durationsByKey.get(video.s3Key);
      let startOffsetMs: number;
      let endOffsetMs: number;

      if (hasRecordedDurations) {
        const segDur = recordedDuration ?? defaultSegmentDuration;
        startOffsetMs = cumulativeMs;
        endOffsetMs = startOffsetMs + segDur;
        cumulativeMs = endOffsetMs;
      } else {
        const fallbackStartOffsetMs = index * defaultSegmentDuration;
        startOffsetMs =
          video.timestamp !== null && firstTimestamp !== null
            ? Math.max(0, video.timestamp - firstTimestamp)
            : fallbackStartOffsetMs;
        const nextVideo = rawVideos[index + 1];
        const derivedEndOffsetMs =
          nextVideo?.timestamp != null && firstTimestamp !== null
            ? Math.max(startOffsetMs + 1000, nextVideo.timestamp - firstTimestamp)
            : startOffsetMs + defaultSegmentDuration;
        endOffsetMs =
          index === rawVideos.length - 1
            ? Math.max(startOffsetMs + 1000, job.duration || derivedEndOffsetMs)
            : derivedEndOffsetMs;
      }

      return {
        index: video.index,
        filename: video.filename,
        s3Key: video.s3Key,
        startOffsetMs,
        endOffsetMs,
        durationMs: endOffsetMs - startOffsetMs,
        url: `/api/jobs/${id}/videos/${index}/stream`,
      };
    });

    return {
      jobId: job.id,
      streamerName: job.streamerName,
      roomName: job.roomName,
      platform: job.platform,
      duration: job.duration,
      segmentCount: job.segmentCount,
      videos,
    };
  }

  async mergeVideos(
    id: string,
    segmentIndexes: number[]
  ): Promise<{
    s3Key: string;
    filename: string;
    duration: number;
    size: number;
  }> {
    const job = await this.findById(id);
    if (!job) {
      throw new Error('Job not found');
    }

    const uploadedSegments = job.metadata?.uploadedSegments || [];
    if (uploadedSegments.length === 0) {
      throw new Error('No video segments found');
    }

    for (const idx of segmentIndexes) {
      if (idx < 0 || idx >= uploadedSegments.length) {
        throw new Error(`Invalid segment index: ${idx}`);
      }
    }

    const sortedIndexes = [...segmentIndexes].sort((a, b) => a - b);
    const segmentsToMerge = sortedIndexes.map(idx => uploadedSegments[idx]);

    return {
      s3Key: '',
      filename: '',
      segments: segmentsToMerge,
      duration: 0,
      size: 0,
    } as any;
  }
}
