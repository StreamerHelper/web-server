import {
  ILogger,
  Inject,
  Logger,
  Provide,
  Scope,
  ScopeEnum,
} from '@midwayjs/core';
import * as fsPromises from 'fs/promises';
import { nanoid } from 'nanoid';
import * as path from 'path';
import dayjs = require('dayjs');
import { mergeAndVerifyVideoSegments } from '../utils/media-probe';
import { orderJobSegmentKeys } from '../utils/submission-segments';
import { downloadVideoSegment, uploadVideoFile } from '../utils/video-file';
import { videoDurationByMetadata } from '../utils/video-segments';
import { FFmpegService } from './ffmpeg.service';
import { JobService } from './job.service';
import { StorageService } from './storage.service';

@Provide()
@Scope(ScopeEnum.Request)
export class VideoMergeService {
  @Logger()
  private logger: ILogger;

  @Inject()
  private storageService: StorageService;

  @Inject()
  private jobService: JobService;

  /**
   * 合并视频分片并返回下载信息
   */
  async mergeJobVideos(
    jobId: string,
    segmentIndexes: number[]
  ): Promise<{
    s3Key: string;
    filename: string;
    duration: number;
    size: number;
  }> {
    const job = await this.jobService.findById(jobId);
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
    const sortedIndexes = [...new Set(segmentIndexes)].sort((a, b) => a - b);

    const tempDir = path.join(
      FFmpegService.getTempRootDir(),
      'video-merge',
      nanoid()
    );
    await fsPromises.mkdir(tempDir, { recursive: true });

    try {
      const orderedSelectedKeys = orderJobSegmentKeys(
        sortedIndexes.map(idx => uploadedSegments[idx])
      );

      const localSegments: string[] = [];
      for (let i = 0; i < orderedSelectedKeys.length; i++) {
        const s3Key = orderedSelectedKeys[i];
        const filename = s3Key.split('/').pop() || `segment_${i}.mkv`;
        const localPath = path.join(
          tempDir,
          `${String(i).padStart(6, '0')}_${filename}`
        );

        this.logger.info('Downloading segment', { i, s3Key });
        await downloadVideoSegment(this.storageService, s3Key, localPath);
        localSegments.push(localPath);
      }

      const mergedFilename = this.generateMergedFilename(job, sortedIndexes);
      const mergedLocalPath = path.join(tempDir, mergedFilename);

      this.logger.info('Merging segments', {
        segmentCount: localSegments.length,
        outputPath: mergedLocalPath,
      });

      const durations = videoDurationByMetadata(job.metadata);
      const { duration, fileSize } = await mergeAndVerifyVideoSegments({
        segments: localSegments,
        durationsMs: orderedSelectedKeys.map(key => durations.get(key)),
        outputPath: mergedLocalPath,
        withProcessSlot: fn => FFmpegService.withProcessSlot(fn),
        applyThreadCap: args => FFmpegService.applyThreadCapToArgs(args),
        onWarn: (msg, meta) => this.logger.warn(msg, { jobId, ...meta }),
      });

      const mergedS3Key = `merged/${jobId}/${mergedFilename}`;
      this.logger.info('Uploading merged video', {
        s3Key: mergedS3Key,
        size: fileSize,
      });
      await uploadVideoFile(
        this.storageService,
        mergedS3Key,
        mergedLocalPath,
        'video/x-matroska'
      );

      return {
        s3Key: mergedS3Key,
        filename: mergedFilename,
        duration,
        size: fileSize,
      };
    } finally {
      await fsPromises
        .rm(tempDir, { recursive: true, force: true })
        .catch(() => {});
    }
  }

  private generateMergedFilename(job: any, sortedIndexes: number[]): string {
    const safeName = (job.streamerName || 'video').replace(
      /[\\/:*?"<>|\s]+/g,
      '_'
    );
    const timestamp = dayjs().format('YYYYMMDD_HHmmss');
    return `${safeName}_${timestamp}_${sortedIndexes.length}segments.mkv`;
  }
}
