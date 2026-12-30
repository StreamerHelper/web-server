import { Provide, Scope, ScopeEnum } from '@midwayjs/core';
import { InjectEntityModel } from '@midwayjs/typeorm';
import { Repository, In, IsNull } from 'typeorm';
import { requireUnsubmittedVod } from '../utils/submission-dispatch';
import {
  BilibiliSubmissionEntity,
  PartStatus,
  SubmissionPart,
  SubmissionStatus,
} from '../entity/bilibili-submission.entity';

@Provide()
@Scope(ScopeEnum.Singleton)
export class BilibiliSubmissionRepository {
  @InjectEntityModel(BilibiliSubmissionEntity)
  repo: Repository<BilibiliSubmissionEntity>;

  async create(
    data: Partial<BilibiliSubmissionEntity>
  ): Promise<BilibiliSubmissionEntity> {
    const submission = this.repo.create(data);
    return this.repo.save(submission);
  }

  async findById(id: string): Promise<BilibiliSubmissionEntity | null> {
    return this.repo.findOne({ where: { id } });
  }

  async findByJobId(jobId: string): Promise<BilibiliSubmissionEntity[]> {
    return this.repo.find({ where: { jobId }, order: { createdAt: 'DESC' } });
  }

  async findByJobIds(jobIds: string[]): Promise<BilibiliSubmissionEntity[]> {
    if (jobIds.length === 0) {
      return [];
    }

    return this.repo.find({
      where: { jobId: In(jobIds) },
      order: { createdAt: 'DESC' },
    });
  }

  /**
   * 查找指定真实直播场次关联的主录播稿件（1 个场次 = 1 个多 P 录播稿件）。
   */
  async findPrimaryVodSubmissionForSession(
    liveSessionId: string,
    siblingJobIds: string[] = []
  ): Promise<BilibiliSubmissionEntity | null> {
    if (!liveSessionId && siblingJobIds.length === 0) {
      return null;
    }

    const candidates = new Map<string, BilibiliSubmissionEntity>();

    if (liveSessionId && typeof this.repo?.createQueryBuilder === 'function') {
      try {
        const linked = await this.repo
          .createQueryBuilder('submission')
          .where(
            `EXISTS (
              SELECT 1 FROM "live_session_submissions" lss
              WHERE lss."submission_id" = submission.id
                AND lss."live_session_id" = :liveSessionId
                AND lss."source_type" = 'vod'
            )`,
            { liveSessionId }
          )
          .orderBy('submission.createdAt', 'ASC')
          .getMany();
        for (const item of linked) {
          candidates.set(item.id, item);
        }
      } catch {
        // Fallback when live_session_submissions table is not present
      }
    }

    const cleanJobIds = Array.from(new Set(siblingJobIds.filter(Boolean)));
    if (cleanJobIds.length > 0) {
      const byJobs = await this.findByJobIds(cleanJobIds);
      for (const item of byJobs) {
        if (!candidates.has(item.id)) {
          candidates.set(item.id, item);
        }
      }
    }

    if (candidates.size === 0) {
      return null;
    }

    const sorted = Array.from(candidates.values()).sort((a, b) => {
      const aPublished = Boolean(a.bvid || Number(a.avid || 0) > 0) ? 1 : 0;
      const bPublished = Boolean(b.bvid || Number(b.avid || 0) > 0) ? 1 : 0;
      if (aPublished !== bPublished) {
        return bPublished - aPublished;
      }
      const aActive = a.status !== SubmissionStatus.FAILED ? 1 : 0;
      const bActive = b.status !== SubmissionStatus.FAILED ? 1 : 0;
      if (aActive !== bActive) {
        return bActive - aActive;
      }
      return (
        new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
      );
    });

    return sorted[0] || null;
  }

  /**
   * 批量查询多个真实直播场次关联的投稿记录
   */
  async findSubmissionsByLiveSessionIds(
    liveSessionIds: string[],
    fallbackJobIdsBySessionId?: Map<string, string[]>
  ): Promise<Map<string, BilibiliSubmissionEntity[]>> {
    const result = new Map<string, BilibiliSubmissionEntity[]>();
    const uniqueSessionIds = Array.from(
      new Set(liveSessionIds.filter(Boolean))
    );
    if (uniqueSessionIds.length === 0) {
      return result;
    }

    if (typeof this.repo?.createQueryBuilder === 'function') {
      try {
        const rawLinks: Array<{
          submission_id: string;
          live_session_id: string;
        }> = await this.repo.query(
          `SELECT "submission_id", "live_session_id"
           FROM "live_session_submissions"
           WHERE "live_session_id" = ANY($1::uuid[])`,
          [uniqueSessionIds]
        );
        const subIds = Array.from(
          new Set(rawLinks.map(r => r.submission_id).filter(Boolean))
        );
        if (subIds.length > 0) {
          const subs = await this.repo.find({
            where: { id: In(subIds) },
            order: { createdAt: 'DESC' },
          });
          const subById = new Map(subs.map(s => [s.id, s]));
          for (const link of rawLinks) {
            const sub = subById.get(link.submission_id);
            if (!sub) continue;
            const list = result.get(link.live_session_id) ?? [];
            if (!list.some(x => x.id === sub.id)) {
              list.push(sub);
            }
            result.set(link.live_session_id, list);
          }
        }
      } catch {
        // Fallback when live_session_submissions is absent
      }
    }

    if (fallbackJobIdsBySessionId && fallbackJobIdsBySessionId.size > 0) {
      const allFallbackJobIds = Array.from(
        new Set(
          Array.from(fallbackJobIdsBySessionId.values())
            .flat()
            .filter(Boolean)
        )
      );
      if (allFallbackJobIds.length > 0) {
        const subs = await this.findByJobIds(allFallbackJobIds);
        const subsByJobId = new Map<string, BilibiliSubmissionEntity[]>();
        for (const s of subs) {
          const arr = subsByJobId.get(s.jobId) ?? [];
          arr.push(s);
          subsByJobId.set(s.jobId, arr);
        }
        for (const [sId, jIds] of fallbackJobIdsBySessionId.entries()) {
          const list = result.get(sId) ?? [];
          for (const jId of jIds) {
            for (const sub of subsByJobId.get(jId) ?? []) {
              if (!list.some(x => x.id === sub.id)) {
                list.push(sub);
              }
            }
          }
          if (list.length > 0) {
            list.sort(
              (a, b) =>
                new Date(b.createdAt).getTime() -
                new Date(a.createdAt).getTime()
            );
            result.set(sId, list);
          }
        }
      }
    }

    return result;
  }

  /**
   * 查找覆盖某次录制任务的全部投稿（直接挂载或同场次聚合多 P 稿件）
   */
  async findCoveringSubmissionsForJob(
    jobUuid: string,
    jobId: string
  ): Promise<BilibiliSubmissionEntity[]> {
    const merged = new Map<string, BilibiliSubmissionEntity>();
    if (jobId) {
      const direct = await this.findByJobId(jobId);
      for (const s of direct) {
        merged.set(s.id, s);
      }
    }

    if (jobUuid && typeof this.repo?.createQueryBuilder === 'function') {
      try {
        const viaSession = await this.repo
          .createQueryBuilder('submission')
          .where(
            `EXISTS (
              SELECT 1
              FROM "live_session_submissions" lss
              JOIN "live_session_jobs" lsj
                ON lsj."live_session_id" = lss."live_session_id"
              WHERE lss."submission_id" = submission.id
                AND lsj."job_uuid" = :jobUuid
            )`,
            { jobUuid }
          )
          .orderBy('submission.createdAt', 'DESC')
          .getMany();
        for (const s of viaSession) {
          merged.set(s.id, s);
        }
      } catch {
        // Fallback when session tables do not exist
      }
    }

    return Array.from(merged.values()).sort(
      (a, b) =>
        new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );
  }

  async findPendingSubmissions(): Promise<BilibiliSubmissionEntity[]> {
    return this.repo.find({
      where: {
        status: In([SubmissionStatus.PENDING, SubmissionStatus.UPLOADING]),
      },
      order: { createdAt: 'ASC' },
    });
  }

  async findRecoverableSubmissions(): Promise<BilibiliSubmissionEntity[]> {
    return this.repo.find({
      where: {
        status: In([
          SubmissionStatus.PENDING,
          SubmissionStatus.UPLOADING,
          SubmissionStatus.SUBMITTING,
        ]),
      },
      order: { createdAt: 'ASC' },
    });
  }

  async findCompletedWithIncompleteParts(): Promise<
    BilibiliSubmissionEntity[]
  > {
    return this.repo
      .createQueryBuilder('submission')
      .where('submission.status = :completedStatus', {
        completedStatus: SubmissionStatus.COMPLETED,
      })
      .andWhere(
        `EXISTS (
          SELECT 1
          FROM jsonb_array_elements(submission.parts) AS part
          WHERE part->>'status' <> :completedPartStatus
            OR COALESCE(part->>'filename', '') = ''
            OR COALESCE(part->>'cid', '') IN ('', '0')
        )`,
        { completedPartStatus: PartStatus.COMPLETED }
      )
      .orderBy('submission.createdAt', 'ASC')
      .getMany();
  }

  async updateStatus(
    id: string,
    status: SubmissionStatus,
    error?: string
  ): Promise<void> {
    const updateData: Partial<BilibiliSubmissionEntity> = { status };
    if (error) {
      updateData.lastError = error;
    } else if (status === SubmissionStatus.UPLOADING) {
      updateData.lastError = null;
    }
    await this.repo.update({ id }, updateData);
  }

  /** 比对原始分 P 快照，避免并发重试或覆盖刚追加的分 P、刚写入的回执。 */
  async claimFailedVodRetry(
    original: BilibiliSubmissionEntity,
    parts: SubmissionPart[]
  ): Promise<boolean> {
    const result = await this.repo
      .createQueryBuilder()
      .update(BilibiliSubmissionEntity)
      .set({
        status: SubmissionStatus.PENDING,
        lastError: null,
        parts,
        completedParts: parts.filter(p => p.status === PartStatus.COMPLETED)
          .length,
      })
      .where({
        id: original.id,
        status: SubmissionStatus.FAILED,
        bvid: IsNull(),
        avid: IsNull(),
      })
      .andWhere('parts = CAST(:snapshot AS jsonb)', {
        snapshot: JSON.stringify(original.parts),
      })
      .execute();
    return result.affected === 1;
  }

  async failUnqueuedSubmission(id: string, message: string): Promise<void> {
    await this.repo.update(
      { id, status: SubmissionStatus.PENDING },
      { status: SubmissionStatus.FAILED, lastError: message }
    );
  }

  async updatePartStatus(
    id: string,
    partIndex: number,
    status: PartStatus,
    data?: Partial<SubmissionPart>
  ): Promise<void> {
    if (this.repo?.manager?.transaction) {
      await this.repo.manager.transaction(async manager => {
        const txRepo = manager.getRepository(BilibiliSubmissionEntity);
        const submission = await txRepo
          .createQueryBuilder('submission')
          .setLock('pessimistic_write')
          .where('submission.id = :id', { id })
          .getOne();
        if (!submission) return;

        const parts = [...(submission.parts || [])];
        const part = parts.find(p => p.index === partIndex);
        if (!part) return;

        part.status = status;
        if (data) {
          Object.assign(part, data);
        }

        const completedParts = parts.filter(
          p => p.status === PartStatus.COMPLETED
        ).length;

        await txRepo.update(
          { id },
          {
            parts,
            totalParts: parts.length,
            completedParts,
          }
        );
      });
      return;
    }

    const submission = await this.findById(id);
    if (!submission) return;

    const parts = [...submission.parts];
    const part = parts.find(p => p.index === partIndex);
    if (!part) return;

    part.status = status;
    if (data) {
      Object.assign(part, data);
    }

    const completedParts = parts.filter(
      p => p.status === PartStatus.COMPLETED
    ).length;

    await this.repo.update({ id }, { parts, completedParts });
  }

  /**
   * 原子追加同一场次的新录播分P到既有稿件下
   */
  async appendPartsAtomically(
    id: string,
    buildCandidateParts: (existingParts: SubmissionPart[]) => SubmissionPart[]
  ): Promise<{
    submission: BilibiliSubmissionEntity;
    addedParts: SubmissionPart[];
    shouldEnqueue: boolean;
  }> {
    const applyAppend = (
      current: BilibiliSubmissionEntity
    ): {
      nextParts: SubmissionPart[];
      addedParts: SubmissionPart[];
      nextStatus: SubmissionStatus;
      completedParts: number;
    } => {
      const existingParts = [...(current.parts || [])].sort(
        (a, b) => Number(a.index || 0) - Number(b.index || 0)
      );
      const existingKeys = new Set(existingParts.flatMap(p => p.s3Keys || []));
      const rawCandidates = buildCandidateParts(existingParts) || [];
      const addedParts: SubmissionPart[] = [];

      for (const candidate of rawCandidates) {
        const freshKeys = (candidate.s3Keys || []).filter(
          k => !existingKeys.has(k)
        );
        if (freshKeys.length === 0) {
          continue;
        }
        for (const k of freshKeys) {
          existingKeys.add(k);
        }
        addedParts.push({
          ...candidate,
          index: existingParts.length + addedParts.length + 1,
          s3Keys: freshKeys,
          status: PartStatus.PENDING,
          remoteSynced: false,
        });
      }

      if (addedParts.length > 0) requireUnsubmittedVod(current);
      const nextParts = [...existingParts, ...addedParts];
      const completedParts = nextParts.filter(
        p => p.status === PartStatus.COMPLETED
      ).length;
      const nextStatus =
        addedParts.length > 0 &&
        (current.status === SubmissionStatus.COMPLETED ||
          current.status === SubmissionStatus.FAILED)
          ? SubmissionStatus.PENDING
          : current.status;

      return {
        nextParts,
        addedParts,
        nextStatus,
        completedParts,
      };
    };

    if (this.repo?.manager?.transaction) {
      return this.repo.manager.transaction(async manager => {
        const txRepo = manager.getRepository(BilibiliSubmissionEntity);
        const current = await txRepo
          .createQueryBuilder('submission')
          .setLock('pessimistic_write')
          .where('submission.id = :id', { id })
          .getOne();
        if (!current) {
          throw new Error(`Submission not found: ${id}`);
        }

        const { nextParts, addedParts, nextStatus, completedParts } =
          applyAppend(current);
        if (addedParts.length === 0) {
          return { submission: current, addedParts: [], shouldEnqueue: false };
        }

        const shouldEnqueue =
          current.status !== nextStatus &&
          nextStatus === SubmissionStatus.PENDING;
        current.parts = nextParts;
        current.totalParts = nextParts.length;
        current.completedParts = completedParts;
        current.status = nextStatus;
        if (nextStatus === SubmissionStatus.PENDING) {
          current.lastError = null;
        }
        const saved = await txRepo.save(current);
        return { submission: saved, addedParts, shouldEnqueue };
      });
    }

    const current = await this.findById(id);
    if (!current) {
      throw new Error(`Submission not found: ${id}`);
    }
    const { nextParts, addedParts, nextStatus, completedParts } =
      applyAppend(current);
    if (addedParts.length === 0) {
      return { submission: current, addedParts: [], shouldEnqueue: false };
    }
    const shouldEnqueue =
      current.status !== nextStatus && nextStatus === SubmissionStatus.PENDING;
    current.parts = nextParts;
    current.totalParts = nextParts.length;
    current.completedParts = completedParts;
    current.status = nextStatus;
    if (nextStatus === SubmissionStatus.PENDING) {
      current.lastError = null;
    }
    const saved = await this.save(current);
    return { submission: saved, addedParts, shouldEnqueue };
  }

  async markPartsRemoteSynced(
    id: string,
    syncedCidsOrIndexes: { cids?: number[]; indexes?: number[] }
  ): Promise<void> {
    const cidSet = new Set(
      (syncedCidsOrIndexes.cids || []).filter(n => Number.isFinite(n) && n > 0)
    );
    const indexSet = new Set(
      (syncedCidsOrIndexes.indexes || []).filter(
        n => Number.isFinite(n) && n > 0
      )
    );
    if (cidSet.size === 0 && indexSet.size === 0) {
      return;
    }

    const applySyncFlag = (parts: SubmissionPart[]) =>
      (parts || []).map(p => {
        const matched =
          (p.cid && cidSet.has(Number(p.cid))) || indexSet.has(Number(p.index));
        return matched ? { ...p, remoteSynced: true } : p;
      });

    if (this.repo?.manager?.transaction) {
      await this.repo.manager.transaction(async manager => {
        const txRepo = manager.getRepository(BilibiliSubmissionEntity);
        const current = await txRepo
          .createQueryBuilder('submission')
          .setLock('pessimistic_write')
          .where('submission.id = :id', { id })
          .getOne();
        if (!current) return;
        const nextParts = applySyncFlag(current.parts || []);
        const completedParts = nextParts.filter(
          p => p.status === PartStatus.COMPLETED
        ).length;
        await txRepo.update(
          { id },
          {
            parts: nextParts,
            totalParts: nextParts.length,
            completedParts,
          }
        );
      });
      return;
    }

    const current = await this.findById(id);
    if (!current) return;
    await this.updateParts(id, applySyncFlag(current.parts || []));
  }

  async updateParts(id: string, parts: SubmissionPart[]): Promise<void> {
    const completedParts = parts.filter(
      p => p.status === PartStatus.COMPLETED
    ).length;

    await this.repo.update(
      { id },
      {
        parts,
        totalParts: parts.length,
        completedParts,
      }
    );
  }

  async updateSubmissionResult(
    id: string,
    bvid: string,
    avid: number
  ): Promise<void> {
    await this.updateUploadedResult(id, bvid, avid);
    await this.completeSubmission(id);
  }

  async updateUploadedResult(
    id: string,
    bvid: string,
    avid: number
  ): Promise<void> {
    await this.repo.update(
      { id },
      {
        bvid,
        avid,
      }
    );
  }

  async completeSubmission(id: string): Promise<void> {
    await this.repo.update(
      { id },
      {
        status: SubmissionStatus.COMPLETED,
        lastError: null,
      }
    );
  }

  async updateCollectionResult(
    id: string,
    episodeId?: number | null
  ): Promise<void> {
    await this.repo.update(
      { id },
      {
        collectionEpisodeId: episodeId ?? null,
        collectionAddedAt: new Date(),
      }
    );
  }

  async save(
    submission: BilibiliSubmissionEntity
  ): Promise<BilibiliSubmissionEntity> {
    return this.repo.save(submission);
  }

  async delete(id: string): Promise<void> {
    await this.repo.delete({ id });
  }

  async list(options: {
    page?: number;
    pageSize?: number;
    jobId?: string;
    liveSessionId?: string;
    streamerId?: string;
    status?: SubmissionStatus;
  }): Promise<{ items: BilibiliSubmissionEntity[]; total: number }> {
    const {
      page = 1,
      pageSize = 20,
      jobId,
      liveSessionId,
      streamerId,
      status,
    } = options;

    const qb = this.repo.createQueryBuilder('submission');

    if (jobId) {
      qb.andWhere('submission.jobId = :jobId', { jobId });
    }
    if (streamerId) {
      qb.andWhere(
        `EXISTS (
          SELECT 1 FROM "jobs" j
          WHERE (j."job_id" = submission.job_id OR j."id"::text = submission.job_id)
            AND j."streamer_id" = :streamerId
        )`,
        { streamerId }
      );
    }
    if (liveSessionId) {
      qb.andWhere(
        `(
          EXISTS (
            SELECT 1 FROM "live_session_submissions" lss
            WHERE lss."submission_id" = submission.id
              AND lss."live_session_id" = :liveSessionId
          )
          OR EXISTS (
            SELECT 1 FROM "jobs" j
            JOIN "live_session_jobs" lsj ON lsj."job_uuid" = j."id"
            WHERE j."job_id" = submission.job_id
              AND lsj."live_session_id" = :liveSessionId
          )
        )`,
        { liveSessionId }
      );
    }
    if (status) {
      qb.andWhere('submission.status = :status', { status });
    }

    qb.orderBy('submission.createdAt', 'DESC').addOrderBy(
      'submission.id',
      'DESC'
    );
    qb.skip((page - 1) * pageSize).take(pageSize);

    const [items, total] = await qb.getManyAndCount();
    return { items, total };
  }
}
