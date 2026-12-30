import { IProcessor, Processor } from '@midwayjs/bullmq';
import { Config, FORMAT, ILogger, Inject, Logger } from '@midwayjs/core';
import { JobService } from '../service/job.service';
import { RecorderManager } from '../service/recorder.manager';
import { StreamerService } from '../service/streamer.service';
import { sanitizeUrlQueriesInText } from '../utils/sensitive-url';

/**
 * 主播状态轮询任务
 * 使用 BullMQ 重复执行功能，每 10 秒检查一次活跃主播的直播状态
 */
@Processor('poller', {
  repeat: {
    pattern: FORMAT.CRONTAB.EVERY_PER_10_SECOND,
  },
  // Poller jobs are ephemeral. Keeping timestamp-based job records can make a
  // restarted scheduler collide with jobs created before a clock rollback.
  removeOnComplete: true,
  removeOnFail: true,
})
export class PollerProcessor implements IProcessor {
  @Config('streamerhelper.poller')
  private pollerConfig: {
    concurrency: number;
  };

  @Inject()
  streamerService: StreamerService;

  @Inject()
  jobService: JobService;

  @Inject()
  recorderManager: RecorderManager;

  @Logger()
  private logger: ILogger;

  async execute() {
    try {
      await this.jobService.recoverInterruptedJobsOnStartup();

      this.logger.debug('Starting poller check');

      // 获取所有活跃主播
      const streamers = await this.streamerService.findActive();

      this.logger.debug('Checking streamers', { count: streamers.length });

      // 并发检查（限制并发数）
      const concurrency = this.pollerConfig.concurrency;

      for (let i = 0; i < streamers.length; i += concurrency) {
        const batch = streamers.slice(i, i + concurrency);
        await Promise.all(batch.map(s => this.checkStreamer(s)));
      }

      this.logger.debug('Poller check completed', {
        totalStreamers: streamers.length,
      });

      return { status: 'completed', checked: streamers.length };
    } catch (error) {
      this.logger.error('Poller error', {
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  /**
   * 检查单个主播状态
   */
  private async checkStreamer(streamer: any): Promise<void> {
    const { id, streamerId, platform } = streamer;

    try {
      await this.streamerService.updateLastCheckTime(id);

      const result = await this.recorderManager.startIfLive(
        platform,
        streamerId,
        {
          streamer,
        }
      );
      if (result.kind === 'started') {
        // 录制已成功，后续主播资料写入异常不能将录制标为失败。
        await this.streamerService.updateLastLiveTime(id);
      }
    } catch (error) {
      if ((error as { code?: string })?.code === 'DOUYIN_BACKOFF') {
        this.logger.debug('Douyin resolver is in cooldown', {
          streamerId,
          platform,
        });
        return;
      }
      this.logger.error('Failed to check streamer', {
        streamerId,
        platform,
        error: sanitizeUrlQueriesInText(
          error instanceof Error ? error.message : String(error)
        ),
      });
    }
  }
}
