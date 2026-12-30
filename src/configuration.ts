import * as bullBoard from '@midwayjs/bull-board';
import * as bullmq from '@midwayjs/bullmq';
import { Framework } from '@midwayjs/bullmq';
import {
  App,
  Config,
  Configuration,
  getClassMetadata,
  ILogger,
  IMidwayContainer,
  Inject,
  listModule,
  Logger,
  MidwayCommonError,
} from '@midwayjs/core';
import * as koa from '@midwayjs/koa';
import * as orm from '@midwayjs/typeorm';
import * as validate from '@midwayjs/validate';
import { join } from 'path';
import { AdminAuthMiddleware } from './middleware/admin-auth.middleware';
import { BilibiliSubmissionRecoveryService } from './service/bilibili-submission-recovery.service';
import { NoticeService } from './service/notice/notice.service';
import { RecorderManager } from './service/recorder.manager';

const BULLMQ_PROCESSOR_METADATA_KEY = 'bullmq:processor';

export const CORE_BACKEND_ONLY_QUEUES = [
  'poller',
  'upload',
  'danmaku-upload',
  'transcript',
  'transcript-upload',
  'storage-delete',
  'cleanup',
  'analyze',
] as const;

export const MEDIA_WORKER_ONLY_QUEUES = [
  'transcode',
  'bilibili-submission',
] as const;

const MEDIA_WORKER_QUEUE_SET = new Set<string>(MEDIA_WORKER_ONLY_QUEUES);

export function shouldConsumeQueueInRole(params: {
  queueName: string;
  appRole: 'backend' | 'media-worker';
  mediaWorkerDedicated: boolean;
}): boolean {
  const isMediaQueue = MEDIA_WORKER_QUEUE_SET.has(params.queueName);
  if (params.appRole === 'media-worker') {
    return isMediaQueue;
  }
  if (params.mediaWorkerDedicated) {
    return !isMediaQueue;
  }
  return true;
}

@Configuration({
  imports: [koa, validate, bullmq, bullBoard, orm],
  importConfigs: [join(__dirname, './config')],
})
export class MainConfiguration {
  @App('koa')
  koaApp: koa.Application;

  @Config('streamerhelper.appRole')
  appRole: 'backend' | 'media-worker';

  @Config('streamerhelper.mediaWorkerDedicated')
  mediaWorkerDedicated: boolean;

  @Config('streamerhelper.mediaWorker')
  mediaWorkerConfig: {
    ffmpegThreads?: number;
    maxConcurrency?: number;
  };

  @Inject()
  bullFramework: Framework;

  @Inject()
  bilibiliSubmissionRecoveryService: BilibiliSubmissionRecoveryService;

  @Inject()
  noticeService: NoticeService;

  @Inject()
  recorderManager: RecorderManager;

  @Logger()
  logger: ILogger;

  async onReady(_container: IMidwayContainer): Promise<void> {
    // 在 Koa 中间件链最前端注册轻量单密码鉴权，同步保护 /api/* 与 /ui（Bull Board）
    this.koaApp.getMiddleware().insertFirst(AdminAuthMiddleware);

    // 在 bullFramework.run() 注册 Worker 之前按 APP_ROLE 过滤队列消费
    this.installRoleAwareBullMqRunner();
  }

  async onServerReady() {
    this.setupGlobalErrorHandlers();

    const role = this.appRole || 'backend';
    if (role === 'media-worker') {
      this.logger.info(
        'Started in media-worker role: only heavy media queues (transcode, bilibili-submission) are consumed'
      );
      return;
    }

    this.noticeService.start();

    const pollerQueue = this.bullFramework.getQueue('poller');
    await pollerQueue?.addJobToQueue(null);

    await this.bilibiliSubmissionRecoveryService
      .resumeRecoverableSubmissions()
      .catch(error => {
        this.logger.error('Failed to resume bilibili submissions', {
          error: error instanceof Error ? error.message : String(error),
        });
      });
  }

  async onStop() {
    if ((this.appRole || 'backend') !== 'media-worker') {
      await this.recorderManager
        ?.suspendAllForShutdown(6000)
        .catch(() => undefined);
      await this.noticeService.stop();
    }
  }

  private installRoleAwareBullMqRunner(): void {
    const fw = this.bullFramework as any;
    if (
      !fw ||
      typeof fw.ensureQueue !== 'function' ||
      typeof fw.addProcessor !== 'function'
    ) {
      return;
    }

    const role = this.appRole || 'backend';
    const dedicated = Boolean(this.mediaWorkerDedicated);
    const configuredConcurrency = Math.max(
      1,
      Number(this.mediaWorkerConfig?.maxConcurrency || 2)
    );

    fw.run = async () => {
      const processorModules = listModule(BULLMQ_PROCESSOR_METADATA_KEY);
      for (const mod of processorModules) {
        const options = getClassMetadata(BULLMQ_PROCESSOR_METADATA_KEY, mod);
        if (!options?.queueName) {
          continue;
        }
        const { repeat, ...otherOptions } = options.jobOptions ?? {};
        const queueOptions = options.queueOptions ?? {};
        const currentQueue = fw.ensureQueue(options.queueName, {
          ...queueOptions,
          defaultJobOptions: otherOptions,
        });
        if (!currentQueue) {
          throw new MidwayCommonError(
            `[midway:bullmq] Queue ${options.queueName} not found`
          );
        }

        const shouldConsume = shouldConsumeQueueInRole({
          queueName: options.queueName,
          appRole: role,
          mediaWorkerDedicated: dedicated,
        });

        if (!shouldConsume) {
          this.logger.debug(
            'Skipping BullMQ consumer & scheduler for non-role queue',
            {
              queue: options.queueName,
              role,
              mediaWorkerDedicated: dedicated,
            }
          );
          continue;
        }

        if (fw.clearRepeatJobWhenStart) {
          const jobs = await currentQueue.getJobSchedulers();
          for (const job of jobs) {
            await currentQueue.removeJobScheduler(job.key);
          }
          const repeatableJobs = await currentQueue.getRepeatableJobs();
          for (const job of repeatableJobs) {
            await currentQueue.removeRepeatableByKey(job.key);
          }
        }

        const isMediaQueue = MEDIA_WORKER_QUEUE_SET.has(options.queueName);
        const baseWorkerOpts = options.workerOptions ?? {};
        const workerOptions = isMediaQueue
          ? {
              ...baseWorkerOpts,
              concurrency:
                typeof baseWorkerOpts.concurrency === 'number'
                  ? Math.min(baseWorkerOpts.concurrency, configuredConcurrency)
                  : configuredConcurrency,
            }
          : options.workerOptions;

        await fw.addProcessor(mod, options.queueName, workerOptions);
        if (repeat) {
          await fw
            .getQueue(options.queueName)
            ?.addJobToQueue({}, options.jobOptions);
        }
      }
    };
  }

  private setupGlobalErrorHandlers(): void {
    process.on('unhandledRejection', (reason: unknown) => {
      this.logger.error('Unhandled Promise Rejection', { reason });
    });

    process.on('uncaughtException', (error: Error) => {
      this.logger.error('Uncaught Exception', { error });
    });

    process.on('warning', warning => {
      this.logger.warn('Process Warning', { warning });
    });
  }
}
