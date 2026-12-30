import { Provide, Scope, ScopeEnum } from '@midwayjs/core';
import { InjectEntityModel } from '@midwayjs/typeorm';
import { In, Repository } from 'typeorm';
import { Job } from '../entity/job.entity';
import {
  LiveSessionEntity,
  LiveSessionJobEntity,
  LiveSessionSubmissionEntity,
} from '../entity/live-session.entity';
import { JOB_STATUS } from '../interface';

/**
 * Default gap window (30 minutes) within which consecutive recording jobs of the same streamer
 * are merged into the same real broadcast `LiveSession`, surviving mid-stream service restarts,
 * CDN disconnects, or brief OBS re-pushes.
 */
export const DEFAULT_LIVE_SESSION_MERGE_GAP_MS = 30 * 60 * 1000;

/**
 * Minimum effective recorded duration (60 seconds) required for an isolated, zero-submission
 * session to count as a valid broadcast in attribution analytics (filters instant probe/network noise).
 */
export const MIN_VALID_LIVE_SESSION_DURATION_MS = 60 * 1000;

export interface JobLiveSessionSummary {
  id: string;
  shortCode: string;
  platform?: string;
  streamerId?: string;
  streamerName?: string;
  roomId?: string;
  primaryTitle?: string | null;
  startedAt: Date;
  endedAt: Date | null;
  jobCount: number;
  partIndex: number;
  recordedDurationMs: number;
}

export interface LiveSessionOrderedJob {
  job: Job;
  partIndex: number;
}

export interface LiveSessionContext {
  session: LiveSessionEntity;
  shortCode: string;
  orderedJobs: LiveSessionOrderedJob[];
  targetJob?: Job;
  targetPartIndex?: number;
}

export interface LiveSessionOverview {
  id: string;
  shortCode: string;
  platform: string;
  streamerId: string;
  streamerName: string;
  roomId: string;
  primaryTitle: string | null;
  startedAt: Date;
  lastSeenLiveAt: Date;
  endedAt: Date | null;
  isLive: boolean;
  jobCount: number;
  recordedDurationMs: number;
  jobUuids: string[];
  jobDisplayIds: string[];
}

export interface AttachJobToLiveSessionInput {
  job: Job;
  platformSessionKey?: string;
  platformLiveStartedAtMs?: number;
  mergeGapMs?: number;
}

export function buildLiveSessionShortCode(
  sessionId: string,
  startedAt?: Date | string | null
): string {
  const d = startedAt ? new Date(startedAt) : null;
  const datePart =
    d && Number.isFinite(d.getTime())
      ? `${String(d.getMonth() + 1).padStart(2, '0')}${String(
          d.getDate()
        ).padStart(2, '0')}`
      : '';
  const suffix = sessionId.replace(/-/g, '').slice(0, 4).toUpperCase();
  return datePart ? `${datePart}-${suffix}` : suffix;
}

/**
 * Pure deterministic fallback clustering used when jobs are not yet mapped in `live_session_jobs`
 * (e.g. legacy unmigrated rows or isolated unit tests).
 */
export function clusterJobsIntoSyntheticSessions(
  jobs: Array<{
    id: string;
    platform: string;
    streamerId: string;
    status?: string;
    duration?: number;
    startTime?: Date | null;
    endTime?: Date | null;
    createdAt: Date;
    updatedAt?: Date;
    platformSessionKey?: string | null;
  }>,
  mergeGapMs = DEFAULT_LIVE_SESSION_MERGE_GAP_MS
): Map<
  string,
  {
    syntheticSessionId: string;
    streamerId: string;
    jobUuids: string[];
    recordedDurationMs: number;
    hasActiveJob: boolean;
  }
> {
  const byStreamer = new Map<string, typeof jobs>();
  for (const j of jobs) {
    const k = `${j.platform || 'bilibili'}:${j.streamerId}`;
    const list = byStreamer.get(k) ?? [];
    list.push(j);
    byStreamer.set(k, list);
  }

  const sessions = new Map<
    string,
    {
      syntheticSessionId: string;
      streamerId: string;
      jobUuids: string[];
      recordedDurationMs: number;
      hasActiveJob: boolean;
    }
  >();

  for (const [, list] of byStreamer.entries()) {
    const sorted = [...list].sort((a, b) => {
      const aStart = (a.startTime ?? a.createdAt).getTime();
      const bStart = (b.startTime ?? b.createdAt).getTime();
      return aStart - bStart;
    });

    let currentId = '';
    let maxEndMs = -Infinity;
    let currentAnchorKey: string | null = null;

    for (const j of sorted) {
      const startMs = (j.startTime ?? j.createdAt).getTime();
      const durMs = Math.max(0, Number(j.duration || 0));
      const isActive =
        j.status === JOB_STATUS.RECORDING ||
        j.status === JOB_STATUS.PENDING ||
        j.status === JOB_STATUS.STOPPING ||
        j.status === JOB_STATUS.PROCESSING;
      const endMs = j.endTime
        ? j.endTime.getTime()
        : isActive
        ? Math.max(startMs + durMs, j.updatedAt?.getTime() ?? startMs)
        : startMs + durMs;

      const sameAnchor = Boolean(
        j.platformSessionKey &&
          currentAnchorKey &&
          j.platformSessionKey === currentAnchorKey
      );
      const withinGap =
        Number.isFinite(maxEndMs) && startMs - maxEndMs <= mergeGapMs;

      if (!currentId || (!sameAnchor && !withinGap)) {
        currentId = `syn:${j.id}`;
        maxEndMs = endMs;
        currentAnchorKey = j.platformSessionKey ?? null;
        sessions.set(currentId, {
          syntheticSessionId: currentId,
          streamerId: j.streamerId,
          jobUuids: [j.id],
          recordedDurationMs: durMs,
          hasActiveJob: isActive,
        });
      } else {
        maxEndMs = Math.max(maxEndMs, endMs);
        if (!currentAnchorKey && j.platformSessionKey) {
          currentAnchorKey = j.platformSessionKey;
        }
        const entry = sessions.get(currentId)!;
        entry.jobUuids.push(j.id);
        entry.recordedDurationMs += durMs;
        if (isActive) entry.hasActiveJob = true;
      }
    }
  }

  return sessions;
}

@Provide()
@Scope(ScopeEnum.Singleton)
export class LiveSessionService {
  @InjectEntityModel(LiveSessionEntity)
  sessionRepo: Repository<LiveSessionEntity>;

  @InjectEntityModel(LiveSessionJobEntity)
  sessionJobRepo: Repository<LiveSessionJobEntity>;

  @InjectEntityModel(LiveSessionSubmissionEntity)
  sessionSubmissionRepo: Repository<LiveSessionSubmissionEntity>;

  @InjectEntityModel(Job)
  jobRepo: Repository<Job>;

  /**
   * Attaches a newly created recording `Job` to an existing or fresh `LiveSessionEntity`:
   * 1. Exact upstream `platformSessionKey` match (or upstream `platformLiveStartedAtMs` within ±60s).
   * 2. Reconnect gap window match (`jobStart - session.lastSeenLiveAt <= 30 minutes`).
   * 3. Otherwise creates a new `LiveSessionEntity`.
   */
  async attachJobToLiveSession(
    input: AttachJobToLiveSessionInput
  ): Promise<JobLiveSessionSummary | null> {
    if (!this.sessionRepo || !this.sessionJobRepo) {
      return null;
    }

    const { job } = input;
    const existingLink = await this.sessionJobRepo.findOne({
      where: { jobUuid: job.id },
    });
    if (existingLink) {
      const existingSession = await this.sessionRepo.findOne({
        where: { id: existingLink.liveSessionId },
      });
      if (existingSession) {
        return this.toSummary(existingSession, existingLink.partIndex);
      }
    }

    const mergeGapMs = input.mergeGapMs ?? DEFAULT_LIVE_SESSION_MERGE_GAP_MS;
    const jobStart = job.startTime ?? job.createdAt ?? new Date();
    const upstreamStartedAt =
      input.platformLiveStartedAtMs &&
      Number.isFinite(input.platformLiveStartedAtMs) &&
      input.platformLiveStartedAtMs > 0
        ? new Date(input.platformLiveStartedAtMs)
        : null;
    const platformKey = input.platformSessionKey?.trim() || null;

    let targetSession: LiveSessionEntity | null = null;

    // Rule 1: Exact platformSessionKey match on the same streamer
    if (platformKey) {
      targetSession = await this.sessionRepo.findOne({
        where: {
          platform: job.platform,
          streamerId: job.streamerId,
          platformSessionKey: platformKey,
        },
        order: { startedAt: 'DESC' },
      });
    }

    // Rule 1b & Rule 2: Check most recent session for upstream startTime ±60s OR <= 30m gap
    if (!targetSession) {
      const latest = await this.sessionRepo.findOne({
        where: {
          platform: job.platform,
          streamerId: job.streamerId,
        },
        order: { lastSeenLiveAt: 'DESC' },
      });

      if (latest) {
        const sameUpstreamStart =
          upstreamStartedAt !== null &&
          Math.abs(
            latest.startedAt.getTime() - upstreamStartedAt.getTime()
          ) <= 60_000;
        const gapMs = jobStart.getTime() - latest.lastSeenLiveAt.getTime();
        // 严禁把早于最新场次超过 60s 的历史旧录播反向并入当前新场次（P0-03）
        const withinReconnectGap =
          gapMs >= -60_000 && gapMs <= mergeGapMs;

        if (sameUpstreamStart || withinReconnectGap) {
          targetSession = latest;
        }
      }
    }

    const now = new Date();
    const isJobActive =
      job.status === JOB_STATUS.RECORDING ||
      job.status === JOB_STATUS.PENDING ||
      job.status === JOB_STATUS.STOPPING ||
      job.status === JOB_STATUS.PROCESSING;
    const jobEffectiveLastSeen =
      !isJobActive && job.endTime
        ? job.endTime
        : now.getTime() > jobStart.getTime()
        ? now
        : jobStart;

    if (!targetSession) {
      const effectiveStart =
        upstreamStartedAt && upstreamStartedAt.getTime() <= jobStart.getTime()
          ? upstreamStartedAt
          : jobStart;

      targetSession = await this.sessionRepo.save(
        this.sessionRepo.create({
          platform: job.platform,
          streamerId: job.streamerId,
          streamerName: job.streamerName || job.streamerId,
          roomId: job.roomId || '',
          platformSessionKey: platformKey,
          primaryTitle: job.roomName || null,
          startedAt: effectiveStart,
          lastSeenLiveAt: jobEffectiveLastSeen,
          endedAt: !isJobActive && job.endTime ? job.endTime : null,
          jobCount: 1,
          recordedDurationMs: Math.max(0, Number(job.duration || 0)),
        })
      );

      await this.sessionJobRepo.save(
        this.sessionJobRepo.create({
          jobUuid: job.id,
          liveSessionId: targetSession.id,
          partIndex: 1,
          jobDisplayId: job.jobId,
        })
      );

      return this.toSummary(targetSession, 1);
    }

    // Attach as next recording segment (`partIndex`) of the existing LiveSession
    const existingCount = await this.sessionJobRepo.count({
      where: { liveSessionId: targetSession.id },
    });
    const partIndex = existingCount + 1;

    await this.sessionJobRepo.save(
      this.sessionJobRepo.create({
        jobUuid: job.id,
        liveSessionId: targetSession.id,
        partIndex,
        jobDisplayId: job.jobId,
      })
    );

    if (platformKey && !targetSession.platformSessionKey) {
      targetSession.platformSessionKey = platformKey;
    }
    if (
      upstreamStartedAt &&
      upstreamStartedAt.getTime() < targetSession.startedAt.getTime()
    ) {
      targetSession.startedAt = upstreamStartedAt;
    }
    if (job.roomName) {
      targetSession.primaryTitle = job.roomName;
    }
    if (job.streamerName) {
      targetSession.streamerName = job.streamerName;
    }
    targetSession.jobCount = Math.max(targetSession.jobCount + 1, partIndex);
    if (
      jobEffectiveLastSeen.getTime() > targetSession.lastSeenLiveAt.getTime()
    ) {
      targetSession.lastSeenLiveAt = jobEffectiveLastSeen;
    }
    targetSession.endedAt = isJobActive
      ? null
      : targetSession.endedAt && job.endTime
      ? jobEffectiveLastSeen
      : null;
    await this.sessionRepo.save(targetSession);

    return this.toSummary(targetSession, partIndex);
  }

  /**
   * Recomputes `recordedDurationMs`, `lastSeenLiveAt`, and `endedAt` of the session owning `jobUuid`.
   */
  async refreshSessionFromJob(jobUuid: string): Promise<void> {
    if (!this.sessionRepo || !this.sessionJobRepo || !this.jobRepo) {
      return;
    }
    const link = await this.sessionJobRepo.findOne({ where: { jobUuid } });
    if (!link) return;

    const session = await this.sessionRepo.findOne({
      where: { id: link.liveSessionId },
    });
    if (!session) return;

    const siblingLinks = await this.sessionJobRepo.find({
      where: { liveSessionId: session.id },
    });
    const siblingUuids = siblingLinks.map(l => l.jobUuid);
    const jobs =
      siblingUuids.length > 0
        ? await this.jobRepo.find({ where: { id: In(siblingUuids) } })
        : [];

    let totalDurationMs = 0;
    let maxSeenMs = session.lastSeenLiveAt.getTime();
    let anyActive = false;

    for (const j of jobs) {
      const dur = Math.max(0, Number(j.duration || 0));
      totalDurationMs += dur;
      const isActive =
        j.status === JOB_STATUS.RECORDING ||
        j.status === JOB_STATUS.PENDING ||
        j.status === JOB_STATUS.STOPPING ||
        j.status === JOB_STATUS.PROCESSING;
      if (isActive) {
        anyActive = true;
        maxSeenMs = Math.max(maxSeenMs, Date.now());
      } else {
        const endTs =
          j.endTime?.getTime() ??
          (j.startTime ?? j.createdAt).getTime() + dur;
        maxSeenMs = Math.max(maxSeenMs, endTs);
      }
      if (j.roomName) {
        session.primaryTitle = j.roomName;
      }
    }

    session.jobCount = Math.max(session.jobCount, siblingLinks.length);
    session.recordedDurationMs = Math.max(
      Number(session.recordedDurationMs || 0),
      totalDurationMs
    );
    session.lastSeenLiveAt = new Date(maxSeenMs);
    session.endedAt = anyActive ? null : new Date(maxSeenMs);
    await this.sessionRepo.save(session);
  }

  async getSessionSummariesByJobUuids(
    jobUuids: string[]
  ): Promise<Map<string, JobLiveSessionSummary>> {
    const result = new Map<string, JobLiveSessionSummary>();
    if (
      !this.sessionRepo ||
      !this.sessionJobRepo ||
      jobUuids.length === 0
    ) {
      return result;
    }

    const uniqueIds = Array.from(new Set(jobUuids.filter(Boolean)));
    if (uniqueIds.length === 0) return result;

    const links = await this.sessionJobRepo.find({
      where: { jobUuid: In(uniqueIds) },
    });
    if (links.length === 0) return result;

    const sessionIds = Array.from(new Set(links.map(l => l.liveSessionId)));
    const sessions = await this.sessionRepo.find({
      where: { id: In(sessionIds) },
    });
    const sessionById = new Map(sessions.map(s => [s.id, s]));

    for (const link of links) {
      const s = sessionById.get(link.liveSessionId);
      if (!s) continue;
      result.set(link.jobUuid, this.toSummary(s, link.partIndex));
    }

    return result;
  }

  async getSessionIdByJobUuid(jobUuid: string): Promise<string | null> {
    if (!this.sessionJobRepo || !jobUuid) {
      return null;
    }
    try {
      const link = await this.sessionJobRepo.findOne({ where: { jobUuid } });
      return link?.liveSessionId ?? null;
    } catch {
      return null;
    }
  }

  async getSessionContextByJob(
    jobOrJobId: Job | string
  ): Promise<LiveSessionContext | null> {
    if (!this.sessionRepo || !this.sessionJobRepo || !this.jobRepo) {
      return null;
    }

    try {
      const targetJob =
        typeof jobOrJobId === 'string'
          ? await this.jobRepo.findOne({ where: { jobId: jobOrJobId } })
          : jobOrJobId;
      if (!targetJob?.id) {
        return null;
      }

      const link = await this.sessionJobRepo.findOne({
        where: { jobUuid: targetJob.id },
      });
      if (!link) {
        return null;
      }

      const ctx = await this.getSessionContextById(link.liveSessionId);
      if (!ctx) {
        return null;
      }

      return {
        ...ctx,
        targetJob,
        targetPartIndex: link.partIndex,
      };
    } catch {
      return null;
    }
  }

  async getSessionContextById(
    liveSessionId: string
  ): Promise<LiveSessionContext | null> {
    if (!this.sessionRepo || !this.sessionJobRepo || !this.jobRepo) {
      return null;
    }

    try {
      const session = await this.sessionRepo.findOne({
        where: { id: liveSessionId },
      });
      if (!session) {
        return null;
      }

      const links = await this.sessionJobRepo.find({
        where: { liveSessionId: session.id },
        order: { partIndex: 'ASC' },
      });
      const uuids = links.map(l => l.jobUuid);
      const jobs =
        uuids.length > 0
          ? await this.jobRepo.find({ where: { id: In(uuids) } })
          : [];
      const jobByUuid = new Map(jobs.map(j => [j.id, j]));

      const orderedJobs: LiveSessionOrderedJob[] = links
        .map(l => {
          const j = jobByUuid.get(l.jobUuid);
          return j ? { job: j, partIndex: l.partIndex } : null;
        })
        .filter((item): item is LiveSessionOrderedJob => item !== null)
        .sort((a, b) => {
          if (a.partIndex !== b.partIndex) {
            return a.partIndex - b.partIndex;
          }
          const aTs = (a.job.startTime ?? a.job.createdAt).getTime();
          const bTs = (b.job.startTime ?? b.job.createdAt).getTime();
          return aTs - bTs;
        });

      return {
        session,
        shortCode: buildLiveSessionShortCode(session.id, session.startedAt),
        orderedJobs,
      };
    } catch {
      return null;
    }
  }

  async linkSubmissionToSession(
    submissionId: string,
    liveSessionId: string,
    sourceType: 'vod' | 'clip' = 'vod'
  ): Promise<void> {
    if (!this.sessionSubmissionRepo || !submissionId || !liveSessionId) {
      return;
    }

    try {
      await this.sessionSubmissionRepo.save(
        this.sessionSubmissionRepo.create({
          submissionId,
          liveSessionId,
          sourceType,
        })
      );
    } catch {
      // Ignore when live_session_submissions table is not present in older migration test stages
    }
  }

  async getSessionSummariesBySubmissionIds(
    submissionIds: string[],
    fallbackJobIdBySubmissionId?: Map<string, string>
  ): Promise<Map<string, JobLiveSessionSummary>> {
    const result = new Map<string, JobLiveSessionSummary>();
    if (!this.sessionRepo || submissionIds.length === 0) {
      return result;
    }

    const uniqueSubIds = Array.from(new Set(submissionIds.filter(Boolean)));
    if (uniqueSubIds.length === 0) {
      return result;
    }

    const sessionIdBySubId = new Map<string, string>();
    if (this.sessionSubmissionRepo) {
      const links = await this.sessionSubmissionRepo
        .find({
          where: { submissionId: In(uniqueSubIds) },
        })
        .catch(() => [] as LiveSessionSubmissionEntity[]);
      for (const link of links) {
        sessionIdBySubId.set(link.submissionId, link.liveSessionId);
      }
    }

    // Fallback for any unbackfilled legacy submission row via submission.jobId -> jobs.id -> live_session_jobs
    const missingSubIds = uniqueSubIds.filter(id => !sessionIdBySubId.has(id));
    if (
      missingSubIds.length > 0 &&
      fallbackJobIdBySubmissionId &&
      this.jobRepo &&
      this.sessionJobRepo
    ) {
      const fallbackJobIds = Array.from(
        new Set(
          missingSubIds
            .map(id => fallbackJobIdBySubmissionId.get(id))
            .filter((v): v is string => Boolean(v))
        )
      );
      if (fallbackJobIds.length > 0) {
        const jobs = await this.jobRepo.find({
          where: { jobId: In(fallbackJobIds) },
        });
        const jobUuidByDisplayId = new Map(jobs.map(j => [j.jobId, j.id]));
        const jobUuids = jobs.map(j => j.id);
        if (jobUuids.length > 0) {
          const jobLinks = await this.sessionJobRepo.find({
            where: { jobUuid: In(jobUuids) },
          });
          const sessionIdByJobUuid = new Map(
            jobLinks.map(l => [l.jobUuid, l.liveSessionId])
          );
          for (const subId of missingSubIds) {
            const jDisplayId = fallbackJobIdBySubmissionId.get(subId);
            const jUuid = jDisplayId
              ? jobUuidByDisplayId.get(jDisplayId)
              : undefined;
            const sId = jUuid ? sessionIdByJobUuid.get(jUuid) : undefined;
            if (sId) {
              sessionIdBySubId.set(subId, sId);
            }
          }
        }
      }
    }

    const sessionIds = Array.from(new Set(sessionIdBySubId.values()));
    if (sessionIds.length === 0) {
      return result;
    }

    const sessions = await this.sessionRepo.find({
      where: { id: In(sessionIds) },
    });
    const sessionById = new Map(sessions.map(s => [s.id, s]));

    for (const [subId, sId] of sessionIdBySubId.entries()) {
      const s = sessionById.get(sId);
      if (!s) continue;
      result.set(subId, this.toSummary(s, 1));
    }

    return result;
  }

  async getJobUuidsForSession(liveSessionId: string): Promise<string[]> {
    if (!this.sessionJobRepo || !liveSessionId) {
      return [];
    }
    const links = await this.sessionJobRepo.find({
      where: { liveSessionId },
      order: { partIndex: 'ASC' },
    });
    return links.map(l => l.jobUuid);
  }

  async listSessions(options?: {
    streamerId?: string;
    platform?: string;
    limit?: number;
    offset?: number;
  }): Promise<{ sessions: LiveSessionOverview[]; total: number }> {
    if (!this.sessionRepo) {
      return { sessions: [], total: 0 };
    }

    const limit = Math.min(Math.max(Number(options?.limit || 50), 1), 200);
    const offset = Math.max(Number(options?.offset || 0), 0);

    const where: Record<string, unknown> = {};
    if (options?.streamerId) {
      where.streamerId = options.streamerId;
    }
    if (options?.platform) {
      where.platform = options.platform;
    }

    const [rows, total] = await this.sessionRepo.findAndCount({
      where,
      order: { startedAt: 'DESC', id: 'DESC' },
      take: limit,
      skip: offset,
    });

    if (rows.length === 0) {
      return { sessions: [], total };
    }

    const sessionIds = rows.map(r => r.id);
    const links = this.sessionJobRepo
      ? await this.sessionJobRepo.find({
          where: { liveSessionId: In(sessionIds) },
          order: { partIndex: 'ASC' },
        })
      : [];

    const linksBySession = new Map<string, LiveSessionJobEntity[]>();
    for (const l of links) {
      const list = linksBySession.get(l.liveSessionId) ?? [];
      list.push(l);
      linksBySession.set(l.liveSessionId, list);
    }

    const sessions: LiveSessionOverview[] = rows.map(s => {
      const sLinks = linksBySession.get(s.id) ?? [];
      return {
        id: s.id,
        shortCode: buildLiveSessionShortCode(s.id, s.startedAt),
        platform: s.platform,
        streamerId: s.streamerId,
        streamerName: s.streamerName,
        roomId: s.roomId,
        primaryTitle: s.primaryTitle,
        startedAt: s.startedAt,
        lastSeenLiveAt: s.lastSeenLiveAt,
        endedAt: s.endedAt,
        isLive: s.endedAt === null,
        jobCount: Math.max(Number(s.jobCount || 1), sLinks.length || 1),
        recordedDurationMs: Number(s.recordedDurationMs || 0),
        jobUuids: sLinks.map(l => l.jobUuid),
        jobDisplayIds: sLinks.map(l => l.jobDisplayId).filter(Boolean),
      };
    });

    return { sessions, total };
  }

  private toSummary(
    session: LiveSessionEntity,
    partIndex: number
  ): JobLiveSessionSummary {
    return {
      id: session.id,
      shortCode: buildLiveSessionShortCode(session.id, session.startedAt),
      platform: session.platform,
      streamerId: session.streamerId,
      streamerName: session.streamerName,
      roomId: session.roomId,
      primaryTitle: session.primaryTitle,
      startedAt: session.startedAt,
      endedAt: session.endedAt,
      jobCount: Number(session.jobCount || 1),
      partIndex,
      recordedDurationMs: Number(session.recordedDurationMs || 0),
    };
  }
}
