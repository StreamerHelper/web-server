import { Framework, IProcessor, Processor } from '@midwayjs/bullmq';
import { ILogger, Inject, Logger } from '@midwayjs/core';
import { SubmissionStatus } from '../entity/bilibili-submission.entity';
import { BilibiliSubmissionService } from '../service/bilibili-submission.service';
import { BilibiliSubmissionRhythmService } from '../service/bilibili-submission-rhythm.service';

/**
 * 投稿任务数据
 */
export interface BilibiliSubmissionJobData {
  submissionId: string;
}

/**
 * B站投稿处理器
 *
 * 职责：
 * - 处理投稿任务
 * - 支持断点续传
 * - 由任务派发触发（解耦）
 *
 * 使用方式：
 * 1. 通过 API 创建投稿记录
 * 2. 派发任务到此队列
 * 3. Processor 自动处理投稿流程
 */
@Processor('bilibili-submission')
export class BilibiliSubmissionProcessor implements IProcessor {
  @Inject()
  private submissionService: BilibiliSubmissionService;

  @Inject()
  private rhythmService: BilibiliSubmissionRhythmService;

  @Inject()
  private bullFramework?: Framework;

  @Logger()
  private logger: ILogger;

  async execute(
    data: BilibiliSubmissionJobData,
    job: Parameters<IProcessor['execute']>[1]
  ) {
    const { submissionId } = data;
    const attempt = job.attemptsMade + 1;
    const maxAttempts = job.opts.attempts || 1;
    const finalAttempt = attempt >= maxAttempts;

    this.logger.info('Processing bilibili submission job', { submissionId });

    try {
      await this.submissionService.processSubmission(
        submissionId,
        finalAttempt
      );
      await this.rhythmService
        ?.queueNextForSubmission(submissionId)
        .catch(error => {
          this.logger.error('Failed to schedule next segmented submission', {
            submissionId,
            error: error instanceof Error ? error.message : String(error),
          });
        });

      // 若在当前轮上传/提交期间同一场次并发追加了新的待处理分 P，立即补排下一轮追加编辑
      if (typeof this.submissionService.getSubmission === 'function') {
        const latest = await this.submissionService
          .getSubmission(submissionId)
          .catch(() => null);
        if (latest?.status === SubmissionStatus.PENDING) {
          const queue = this.bullFramework?.getQueue('bilibili-submission');
          await queue?.addJobToQueue(
            { submissionId },
            {
              attempts: latest.bvid ? 6 : 3,
              backoff: { type: 'exponential', delay: 60_000 },
            }
          );
        }
      }

      this.logger.info('Bilibili submission job completed', { submissionId });

      return {
        status: 'completed',
        submissionId,
      };
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);

      const detail = {
        submissionId,
        attempt,
        maxAttempts,
        error: errorMessage,
      };
      if (finalAttempt) {
        this.logger.error('Bilibili submission job failed', detail);
      } else {
        this.logger.warn('Bilibili submission will retry', {
          ...detail,
          notify: false,
        });
      }
      throw error;
    }
  }
}
