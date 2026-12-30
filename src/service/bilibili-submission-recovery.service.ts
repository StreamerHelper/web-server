import {
  ILogger,
  Inject,
  Logger,
  Provide,
  Scope,
  ScopeEnum,
} from '@midwayjs/core';
import { Framework } from '@midwayjs/bullmq';
import { randomUUID } from 'crypto';
import { BilibiliSubmissionRepository } from '../repository/bilibili-submission.repository';
import {
  SubmissionPlan,
  SubmissionRequestError,
} from '../utils/submission-dispatch';

const ENQUEUE_FAILED = '投稿任务未能入队，请稍后重试';

@Provide()
@Scope(ScopeEnum.Singleton)
export class BilibiliSubmissionRecoveryService {
  @Logger()
  private logger: ILogger;

  @Inject()
  private bullFramework: Framework;

  @Inject()
  private submissionRepository: BilibiliSubmissionRepository;

  async enqueueManual(plan: SubmissionPlan): Promise<boolean> {
    if (!plan.shouldEnqueue) return false;
    const { id, bvid } = plan.submission;
    // 并发由数据库状态迁移仲裁。每轮派发单独编号，不能复用上一轮尚未退出的失败任务。
    const jobId = `manual-${randomUUID()}`;
    const queue = this.bullFramework.getQueue('bilibili-submission');
    try {
      const job = await queue?.addJobToQueue(
        { submissionId: id },
        {
          jobId,
          attempts: bvid ? 6 : 3,
          backoff: { type: 'exponential', delay: 60_000 },
        }
      );
      if (job?.id === jobId) return true;
    } catch (error) {
      this.logger.warn('Bilibili enqueue acknowledgement lost', {
        submissionId: id,
        jobId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    // 写入后断线也会抛错。回查同一次派发，绝不在结果未知时再发一次。
    const confirmed = await this.confirmDispatch(id, jobId);
    if (confirmed === true) return true;
    throw new SubmissionRequestError(
      confirmed === false
        ? ENQUEUE_FAILED
        : '暂时无法确认入队结果，系统将自动核对，请勿重复提交',
      503
    );
  }

  private async confirmDispatch(
    id: string,
    jobId: string
  ): Promise<boolean | undefined> {
    try {
      const queue = this.bullFramework.getQueue('bilibili-submission');
      const job = await queue?.getJob(jobId);
      if (job?.data?.submissionId === id) return true;
      await this.submissionRepository.failUnqueuedSubmission(
        id,
        ENQUEUE_FAILED
      );
      return false;
    } catch {
      // Redis/数据库仍离线。只复查，不重发；进程重启时由原有恢复流程接管。
      setTimeout(() => void this.confirmDispatch(id, jobId), 30_000).unref();
      return undefined;
    }
  }

  async resumeRecoverableSubmissions(): Promise<number> {
    const queue = this.bullFramework.getQueue('bilibili-submission');
    if (!queue) {
      this.logger.warn(
        'Bilibili submission queue is unavailable during resume'
      );
      return 0;
    }

    // 已完成但 parts 元数据有缺口的行只记录，不再重新合并/上传：
    // 原片在录制结束 6 小时后已被清理，重跑只会把线上正常的稿件改成 failed。
    const drifted =
      await this.submissionRepository.findCompletedWithIncompleteParts();
    if (drifted.length > 0) {
      this.logger.warn(
        'Completed bilibili submissions have incomplete part metadata; leaving them untouched',
        {
          count: drifted.length,
          submissionIds: drifted.map(submission => submission.id),
          jobIds: drifted.map(submission => submission.jobId),
        }
      );
    }

    const submissions =
      await this.submissionRepository.findRecoverableSubmissions();
    if (submissions.length === 0) {
      return 0;
    }

    const queuedJobs = await queue.getJobs([
      'waiting',
      'active',
      'delayed',
      'prioritized',
      'paused',
      'waiting-children',
    ]);
    const queuedSubmissionIds = new Set(
      queuedJobs
        .map(job => job.data?.submissionId)
        .filter((submissionId): submissionId is string => Boolean(submissionId))
    );
    const resumedSubmissionIds: string[] = [];

    for (const submission of submissions) {
      if (queuedSubmissionIds.has(submission.id)) {
        continue;
      }

      await queue.addJobToQueue(
        { submissionId: submission.id },
        {
          attempts: 3,
          backoff: { type: 'exponential', delay: 60_000 },
        }
      );
      resumedSubmissionIds.push(submission.id);
    }

    if (resumedSubmissionIds.length > 0) {
      this.logger.info('Resumed recoverable bilibili submissions', {
        count: resumedSubmissionIds.length,
        submissionIds: resumedSubmissionIds,
      });
    }

    return resumedSubmissionIds.length;
  }
}
