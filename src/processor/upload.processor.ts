import { Framework, IProcessor, Processor } from '@midwayjs/bullmq';
import { ILogger, Inject, Logger } from '@midwayjs/core';
import * as fs from 'fs/promises';
import { UploadJobData } from '../interface';
import { StorageService } from '../service/storage.service';
import { JobService } from '../service/job.service';
import { BilibiliSubmissionRhythmService } from '../service/bilibili-submission-rhythm.service';
import { TranscriptSchedulerService } from '../service/transcript-scheduler.service';

@Processor('upload')
export class UploadProcessor implements IProcessor {
  @Inject()
  storageService: StorageService;

  @Inject()
  jobService: JobService;

  @Inject()
  rhythmService: BilibiliSubmissionRhythmService;

  @Inject()
  bullFramework: Framework;

  @Inject()
  transcriptScheduler: TranscriptSchedulerService;

  @Logger()
  private logger: ILogger;

  async execute(data: UploadJobData, job: any) {
    const { id, s3Key, localPath, contentType } = data;

    this.logger.info('Processing upload job', { id, s3Key, localPath });

    try {
      const stats = await fs.stat(localPath);
      this.logger.debug('File stats', { id, s3Key, size: stats.size });

      const fileContent = await fs.readFile(localPath);
      if (
        s3Key.includes('/video/') &&
        (fileContent.length === 0 || fileContent.length !== stats.size)
      ) {
        throw new Error('Video segment is empty or changed while reading');
      }

      await this.storageService.upload(s3Key, fileContent, contentType);

      // 更新 metadata：记录已上传的分片
      await this.jobService.addUploadedSegment(id, s3Key);

      if (s3Key.includes('/video/')) {
        await this.rhythmService
          .handleUploadedVideoSegment(id)
          .catch(error => {
            this.logger.error('Failed to schedule segmented submission', {
              id,
              s3Key,
              error: error instanceof Error ? error.message : String(error),
            });
          });

        await this.scheduleTranscriptJob(data).catch(error => {
          this.logger.error('Failed to schedule transcript job', {
            id,
            s3Key,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }

      this.logger.info('Upload completed', {
        id,
        s3Key,
        size: stats.size,
      });

      return {
        status: 'completed',
        id,
        s3Key,
        size: stats.size,
      };
    } catch (error) {
      this.logger.error('Upload failed', {
        id,
        s3Key,
        localPath,
        error: error instanceof Error ? error.message : String(error),
      });

      const maxAttempts = job?.opts?.attempts || 1;
      const isFinalAttempt = (job?.attemptsMade ?? 0) + 1 >= maxAttempts;

      if (isFinalAttempt) {
        await this.jobService.addFailedVideoSegment(id, s3Key);
      }

      // 严禁在上传失败后删除本地原片：未成功归档至 S3 的分片必须保留在本地磁盘，供重启对账或人工补偿。
      throw error;
    }
  }

  private async scheduleTranscriptJob(data: UploadJobData): Promise<void> {
    const { id, s3Key, startTimeOffsetMs = 0 } = data;
    await this.transcriptScheduler.scheduleForVideoSegment({
      id,
      videoS3Key: s3Key,
      localVideoPath: data.localPath,
      startTimeOffsetMs,
    });
  }
}
