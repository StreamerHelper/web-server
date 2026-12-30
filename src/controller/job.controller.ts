import {
  App,
  Body,
  Controller,
  Get,
  Inject,
  Param,
  Post,
  Query,
} from '@midwayjs/core';
import { Application, Context } from '@midwayjs/koa';
import type { Job } from '../entity';
import { JOB_STATUS, JobStatus, Platform, StorageError } from '../interface';
import { streamOriginalVideo } from '../utils/video-response';
import { VideoPreviewService } from '../service/video-preview.service';
import { JobService } from '../service/job.service';
import { RecorderManager } from '../service/recorder.manager';
import { StorageService } from '../service/storage.service';
import { VideoMergeService } from '../service/video-merge.service';
import { normalizePagination } from '../utils/pagination';
import { sanitizeUrlQueriesInText } from '../utils/sensitive-url';

@Controller('/api/jobs')
export class JobController {
  @Inject()
  ctx: Context;

  @App()
  app: Application;

  @Inject()
  jobService: JobService;

  @Inject()
  recorderManager: RecorderManager;

  @Inject()
  storageService: StorageService;

  @Inject()
  videoPreviewService: VideoPreviewService;

  @Inject()
  videoMergeService: VideoMergeService;

  @Get('/')
  async listJobs(
    @Query('id') id?: string,
    @Query('status') status?: JobStatus,
    @Query('streamerId') streamerId?: string,
    @Query('liveSessionId') liveSessionId?: string,
    @Query('sortBy')
    sortBy: 'createdAt' | 'updatedAt' | 'startTime' | 'endTime' = 'createdAt',
    @Query('sortOrder') sortOrder: 'ASC' | 'DESC' = 'DESC',
    @Query('limit') limitValue?: string,
    @Query('offset') offsetValue?: string
  ) {
    try {
      if (id) {
        const job = await this.jobService.attachSubmissionSummary(
          await this.jobService.findById(id)
        );
        if (!job) {
          this.ctx.status = 404;
          return { error: 'Job not found' };
        }
        return job;
      }

      const { limit, offset } = normalizePagination(
        limitValue,
        offsetValue,
        50
      );
      let result;

      if (liveSessionId) {
        result = await this.jobService.findByLiveSessionId(
          liveSessionId,
          status,
          sortBy,
          sortOrder,
          limit,
          offset
        );
      } else if (status) {
        result = await this.jobService.findByStatus(
          status,
          sortBy,
          sortOrder,
          limit,
          offset
        );
      } else if (streamerId) {
        result = await this.jobService.findByStreamerId(
          streamerId,
          sortBy,
          sortOrder,
          limit,
          offset
        );
      } else {
        result = await this.jobService.findAll(
          sortBy,
          sortOrder,
          limit,
          offset
        );
      }

      return {
        jobs: await this.jobService.attachSubmissionSummaries(result.jobs),
        total: result.total,
        limit,
        offset,
      };
    } catch (error) {
      this.ctx.logger.error('Failed to get jobs', {
        error: error instanceof Error ? error.message : String(error),
      });
      this.ctx.status = 500;
      return { error: 'Internal server error' };
    }
  }

  /**
   * GET /api/jobs/sessions - 获取真实直播场次列表
   */
  @Get('/sessions')
  async listSessions(
    @Query('streamerId') streamerId?: string,
    @Query('platform') platform?: Platform,
    @Query('limit') limitValue?: string,
    @Query('offset') offsetValue?: string
  ) {
    try {
      const { limit, offset } = normalizePagination(
        limitValue,
        offsetValue,
        50
      );
      const result = await this.jobService.listLiveSessionsWithSubmissions({
        streamerId,
        platform,
        limit,
        offset,
      });
      return {
        sessions: result.sessions,
        total: result.total,
        limit,
        offset,
      };
    } catch (error) {
      this.ctx.logger.error('Failed to list live sessions', {
        error: error instanceof Error ? error.message : String(error),
      });
      this.ctx.status = 500;
      return { error: 'Internal server error' };
    }
  }

  @Get('/stats')
  async getStats() {
    try {
      const stats = await this.jobService.getStats();
      return stats;
    } catch (error) {
      this.ctx.logger.error('Failed to get job stats', {
        error: error instanceof Error ? error.message : String(error),
      });
      this.ctx.status = 500;
      return { error: 'Internal server error' };
    }
  }

  @Get('/browse')
  async browseJobs(
    @Query('streamerName') streamerName?: string,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
    @Query('minSegmentCount') minSegmentCount?: string,
    @Query('limit') limitValue?: string,
    @Query('offset') offsetValue?: string
  ) {
    try {
      const parsedMinSegments = Number.parseInt(
        String(minSegmentCount ?? ''),
        10
      );
      const minSegments =
        Number.isFinite(parsedMinSegments) && parsedMinSegments >= 0
          ? parsedMinSegments
          : undefined;
      const { limit, offset } = normalizePagination(
        limitValue,
        offsetValue,
        24
      );
      const result = await this.jobService.findAllGroupedByDate(
        streamerName,
        startDate,
        endDate,
        minSegments,
        limit,
        offset
      );

      const groups = Object.entries(result.groups)
        .sort(([a], [b]) => b.localeCompare(a))
        .map(([date, jobs]) => ({
          date,
          jobs,
        }));

      return {
        groups,
        total: result.total,
        limit,
        offset,
      };
    } catch (error) {
      this.ctx.logger.error('Failed to browse jobs', {
        error: error instanceof Error ? error.message : String(error),
      });
      this.ctx.status = 500;
      return { error: 'Internal server error' };
    }
  }

  @Get('/streamers')
  async getStreamerNames() {
    try {
      const names = await this.jobService.getStreamerNames();
      return { streamers: names };
    } catch (error) {
      this.ctx.logger.error('Failed to get streamer names', {
        error: error instanceof Error ? error.message : String(error),
      });
      this.ctx.status = 500;
      return { error: 'Internal server error' };
    }
  }

  @Get('/:id')
  async getJob(@Param('id') id: string) {
    try {
      const job = await this.jobService.findById(id);

      if (!job) {
        this.ctx.status = 404;
        return { error: 'Job not found' };
      }

      return await this.jobService.attachSubmissionSummary(job);
    } catch (error) {
      this.ctx.logger.error('Failed to get job', {
        error: error instanceof Error ? error.message : String(error),
      });
      this.ctx.status = 500;
      return { error: 'Internal server error' };
    }
  }

  @Get('/:id/cover')
  async getJobCover(@Param('id') id: string) {
    try {
      const job = await this.jobService.findById(id);

      if (!job || !job.coverPath) {
        this.ctx.status = 404;
        return { error: 'Job cover not found' };
      }

      const object = await this.storageService.getObjectStream(job.coverPath);

      this.ctx.status = 200;
      this.ctx.set(
        'Content-Type',
        object.contentType || 'application/octet-stream'
      );
      if (object.contentLength !== undefined) {
        this.ctx.set('Content-Length', String(object.contentLength));
      }
      if (object.etag) {
        this.ctx.set('ETag', object.etag);
      }
      if (object.lastModified) {
        this.ctx.set('Last-Modified', object.lastModified.toUTCString());
      }
      this.ctx.set('Cache-Control', 'private, max-age=3600');
      this.ctx.body = object.body;
      return;
    } catch (error) {
      this.ctx.logger.error('Failed to get job cover', {
        id,
        error: error instanceof Error ? error.message : String(error),
      });

      if (error instanceof StorageError) {
        const isNotFound = /NoSuchKey|NotFound|StatusCode:\s*404/i.test(
          error.message
        );
        this.ctx.status = isNotFound ? 404 : 502;
        return { error: error.message };
      }

      this.ctx.status = 500;
      return { error: 'Internal server error' };
    }
  }

  @Get('/:id/videos')
  async getJobVideos(@Param('id') id: string, @Query('view') view?: string) {
    try {
      const result = await this.jobService.getJobVideos(id);

      if (!result) {
        this.ctx.status = 404;
        return { error: 'Job not found' };
      }

      const videosWithUrls = result.videos.map((video: any) => {
        if (view === 'player') {
          return {
            index: video.index,
            filename: video.filename,
            startOffsetMs: video.startOffsetMs,
            endOffsetMs: video.endOffsetMs,
            durationMs: video.durationMs,
            playUrl: video.url,
          };
        }
        return { ...video, playUrl: video.url };
      });

      return {
        ...result,
        videos: videosWithUrls,
      };
    } catch (error) {
      this.ctx.logger.error('Failed to get job videos', {
        error: error instanceof Error ? error.message : String(error),
      });
      this.ctx.status = 500;
      return { error: 'Internal server error' };
    }
  }

  @Get('/:id/videos/:index/stream/:file')
  async streamJobPreviewPart(
    @Param('id') id: string,
    @Param('index') index: string,
    @Param('file') file: string
  ) {
    return this.serveJobVideo(id, index, file);
  }

  @Get('/:id/videos/:index/stream')
  async streamJobVideo(@Param('id') id: string, @Param('index') index: string) {
    return this.serveJobVideo(id, index);
  }

  private async serveJobVideo(id: string, index: string, file?: string) {
    const segmentIndex = Number(index);
    if (!/^\d+$/.test(index) || !Number.isSafeInteger(segmentIndex)) {
      this.ctx.status = 400;
      return { error: 'Invalid segment index' };
    }
    try {
      const media = await this.jobService.getVideoMedia(id, segmentIndex);
      if (!media) {
        this.ctx.status = 404;
        return { error: 'Video segment not found' };
      }
      if (file !== undefined) {
        return await this.videoPreviewService.serve(
          this.ctx,
          media.s3Key,
          media.durationMs,
          file
        );
      }
      return await streamOriginalVideo(
        this.ctx,
        this.storageService,
        media.s3Key,
        'video/x-matroska'
      );
    } catch (error) {
      this.ctx.logger.error('Failed to stream job video', {
        id,
        index,
        error: error instanceof Error ? error.message : String(error),
      });

      this.ctx.status = 500;
      return { error: 'Internal server error' };
    }
  }

  @Post('/:id/videos/merge')
  async mergeVideos(
    @Param('id') id: string,
    @Body() body: { segments: number[] }
  ) {
    try {
      const { segments } = body;

      if (!segments || !Array.isArray(segments) || segments.length === 0) {
        this.ctx.status = 400;
        return { error: 'segments must be a non-empty array' };
      }

      const result = await this.videoMergeService.mergeJobVideos(id, segments);

      return {
        ...result,
        downloadUrl: `/api/jobs/${id}/videos/merged/download?filename=${encodeURIComponent(
          result.filename
        )}`,
      };
    } catch (error) {
      this.ctx.logger.error('Failed to merge videos', {
        error: error instanceof Error ? error.message : String(error),
      });
      this.ctx.status = 500;
      return {
        error: error instanceof Error ? error.message : 'Internal server error',
      };
    }
  }

  @Get('/:id/videos/merged/download')
  async downloadMergedVideo(
    @Param('id') id: string,
    @Query('filename') filename?: string
  ) {
    try {
      const safeFilename = filename?.trim();
      if (
        !safeFilename ||
        safeFilename.includes('/') ||
        safeFilename.includes('\\')
      ) {
        this.ctx.status = 400;
        return { error: 'Invalid filename' };
      }

      const s3Key = `merged/${id}/${safeFilename}`;
      const result = await streamOriginalVideo(
        this.ctx,
        this.storageService,
        s3Key,
        'video/x-matroska'
      );
      if (!result && this.ctx.body) this.ctx.attachment(safeFilename);
      return result;
    } catch (error) {
      this.ctx.logger.error('Failed to download merged video', {
        id,
        filename,
        error: error instanceof Error ? error.message : String(error),
      });

      this.ctx.status = 500;
      return { error: 'Internal server error' };
    }
  }

  @Post('/start')
  async startJob(@Body() body: { streamerId: string; platform: Platform }) {
    const { streamerId, platform } = body;

    try {
      if (!streamerId || !platform) {
        this.ctx.status = 400;
        return { error: 'Missing required fields: streamerId, platform' };
      }

      return await this.startOrRetry(platform, streamerId);
    } catch (error) {
      this.ctx.logger.error('Failed to start job', {
        error: sanitizeUrlQueriesInText(
          error instanceof Error ? error.message : String(error)
        ),
      });
      this.ctx.status = 500;
      return { error: 'Internal server error' };
    }
  }

  @Post('/:id/stop')
  async stopJob(@Param('id') id: string) {
    try {
      const job = await this.jobService.findById(id);

      if (!job) {
        this.ctx.status = 404;
        return { error: 'Job not found' };
      }

      await this.recorderManager.stopRecording(
        job.platform as Platform,
        job.streamerId
      );

      this.ctx.logger.info(`Job stop requested: ${id}`);

      return {
        success: true,
        status: JOB_STATUS.STOPPING,
        message: 'Job will stop shortly',
      };
    } catch (error) {
      this.ctx.logger.error('Failed to stop job', {
        error: error instanceof Error ? error.message : String(error),
      });
      this.ctx.status = 500;
      return { error: 'Internal server error' };
    }
  }

  @Post('/:id/delete')
  async deleteJob(@Param('id') id: string) {
    try {
      const job = await this.jobService.findById(id);

      if (!job) {
        this.ctx.status = 404;
        return { error: 'Job not found' };
      }

      if (
        job.status === JOB_STATUS.RECORDING ||
        job.status === JOB_STATUS.PROCESSING
      ) {
        this.ctx.status = 400;
        return { error: 'Cannot delete active job' };
      }

      const deleteResult = await this.jobService.deleteJobStorage(id, 'manual');
      await this.jobService.cancel(id);

      return {
        success: true,
        message: 'Job deleted',
        deletedKeys: deleteResult.deletedKeys.length,
      };
    } catch (error) {
      this.ctx.logger.error('Failed to delete job', {
        error: error instanceof Error ? error.message : String(error),
      });
      this.ctx.status = 500;
      return { error: 'Internal server error' };
    }
  }

  @Post('/:id/retry')
  async retryJob(@Param('id') id: string) {
    try {
      const oldJob = await this.jobService.findById(id);

      if (!oldJob) {
        this.ctx.status = 404;
        return { error: 'Job not found' };
      }

      return await this.startOrRetry(
        oldJob.platform as Platform,
        oldJob.streamerId,
        oldJob
      );
    } catch (error) {
      this.ctx.logger.error('Failed to retry job', {
        error: sanitizeUrlQueriesInText(
          error instanceof Error ? error.message : String(error)
        ),
      });
      this.ctx.status = 500;
      return { error: 'Internal server error' };
    }
  }

  private async startOrRetry(
    platform: Platform,
    streamerId: string,
    retry?: Job
  ) {
    const result = await this.recorderManager.startIfLive(
      platform,
      streamerId,
      {
        retry,
      }
    );
    switch (result.kind) {
      case 'busy':
        this.ctx.status = 409;
        return {
          error: 'Already recording',
          streamerId,
          platform,
          activeJobId: result.jobId,
        };
      case 'offline':
        this.ctx.status = 400;
        return { error: 'Stream is not live', status: result.status };
      case 'missing':
        this.ctx.status = 404;
        return { error: 'Streamer not found' };
      case 'disabled':
        this.ctx.status = 503;
        return { error: 'Recording requires the backend role' };
      case 'started':
        this.ctx.status = 201;
        if (retry) return { newJobId: result.jobId };
        return {
          jobId: result.jobId,
          streamerId,
          platform,
          status: JOB_STATUS.RECORDING,
        };
    }
  }
}
