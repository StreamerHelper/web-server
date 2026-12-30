import { IProcessor, Processor } from '@midwayjs/bullmq';
import { ILogger, Inject, Logger } from '@midwayjs/core';
import * as fs from 'fs/promises';
import * as path from 'path';
import { JOB_STATUS, TranscodeJobData } from '../interface';
import { FFmpegService } from '../service/ffmpeg.service';
import { JobService } from '../service/job.service';
import { StorageService } from '../service/storage.service';
import { downloadVideoSegment, uploadVideoFile } from '../utils/video-file';
import { videoDurationByMetadata } from '../utils/video-segments';

/**
 * 转码合并任务处理器
 * 将录制的视频分段流式下载、校验合并并流式上传到 S3（防止大视频 OOM）
 */
@Processor('transcode')
export class TranscodeProcessor implements IProcessor {
  @Inject()
  storageService: StorageService;

  @Inject()
  ffmpegService: FFmpegService;

  @Inject()
  jobService: JobService;

  @Logger()
  private logger: ILogger;
  private tempDir: string | null = null;

  async execute(data: TranscodeJobData) {
    const { id, rawPath } = data;

    this.logger.info('Starting transcode job', { id, rawPath });

    try {
      await this.jobService.updateMetadata(id, { transcodeInProgress: true });
      await this.jobService.updateStatus(id, JOB_STATUS.PROCESSING);

      this.tempDir = path.join(
        FFmpegService.getTempRootDir(),
        `${id}-transcode`
      );
      await fs.mkdir(this.tempDir, { recursive: true });

      const job = await this.jobService.findById(id);
      const rawSegments = await this.listSegments(rawPath);
      const segments = [...rawSegments].sort((a, b) => a.localeCompare(b));
      this.logger.info('Found segments', { id, count: segments.length });

      if (segments.length === 0) {
        throw new Error('No video segments found');
      }

      const paths = await this.downloadSegments(segments);
      const durations = videoDurationByMetadata(job?.metadata);

      const outputPath = path.join(this.tempDir, 'merged.mp4');
      const { duration, fileSize } = await this.ffmpegService.mergeSegments(
        paths,
        outputPath,
        segments.map(key => durations.get(key))
      );

      this.logger.info('Video merged', { id, duration, fileSize });

      const s3Key = `processed/${id}/full.mp4`;
      await uploadVideoFile(
        this.storageService,
        s3Key,
        outputPath,
        'video/mp4'
      );

      this.logger.info('Uploaded merged video', { id, s3Key });

      await this.jobService.updateVideoPath(id, s3Key);
      await this.jobService.updateDuration(id, duration);
      await this.jobService.updateStatus(id, JOB_STATUS.COMPLETED);

      this.logger.info('Transcode job completed', { id });

      return {
        status: 'completed',
        videoPath: s3Key,
        duration,
        fileSize,
      };
    } catch (error) {
      this.logger.error('Transcode job failed', {
        id,
        error: error instanceof Error ? error.message : String(error),
      });

      await this.jobService.updateStatus(
        id,
        JOB_STATUS.FAILED,
        error instanceof Error ? error.message : String(error)
      );

      throw error;
    } finally {
      await this.jobService
        .updateMetadata(id, { transcodeInProgress: false })
        .catch(() => undefined);
      await this.cleanup();
    }
  }

  private async listSegments(rawPath: string): Promise<string[]> {
    const prefix = `${rawPath}video/`;
    const files = await this.storageService.list(prefix);
    return files
      .filter(f => f.endsWith('.mkv') || f.endsWith('.ts') || f.endsWith('.mp4'))
      .sort();
  }

  private async downloadSegments(segments: string[]): Promise<string[]> {
    const downloaded: string[] = [];
    for (let i = 0; i < segments.length; i++) {
      const s3Key = segments[i];
      const localPath = path.join(this.tempDir!, `seg_${i}.mkv`);
      await downloadVideoSegment(this.storageService, s3Key, localPath);
      downloaded.push(localPath);
    }
    return downloaded;
  }

  private async cleanup(): Promise<void> {
    if (this.tempDir) {
      await fs
        .rm(this.tempDir, { recursive: true, force: true })
        .catch(() => {});
      this.tempDir = null;
    }
  }
}
