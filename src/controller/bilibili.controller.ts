import { Body, Controller, Get, Inject, Post, Query } from '@midwayjs/core';
import { Context } from '@midwayjs/koa';
import { SubmissionStatus } from '../entity/bilibili-submission.entity';
import { BilibiliCredentialRepository } from '../repository/bilibili-credential.repository';
import { BilibiliAuthService } from '../service/bilibili-auth.service';
import { BilibiliSubmissionRecoveryService } from '../service/bilibili-submission-recovery.service';
import {
  BilibiliSubmissionService,
  CreateSubmissionInput,
} from '../service/bilibili-submission.service';
import {
  BilibiliUploadOptions,
  BilibiliUploadService,
  VideoPart,
} from '../service/bilibili-upload.service';
import { JobService } from '../service/job.service';
import { BilibiliPartitionService } from '../service/bilibili-partition.service';
import {
  BilibiliSeasonService,
  CreateBilibiliSeasonInput,
} from '../service/bilibili-season.service';
import { SubmissionTemplateService } from '../service/submission-template.service';
import { StreamerService } from '../service/streamer.service';
import { buildPlatformRoomUrl } from '../utils/platform-room-url';
import {
  SubmissionPlan,
  SubmissionRequestError,
} from '../utils/submission-dispatch';
import { BilibiliCollectionBinding } from '../interface';

@Controller('/api/bilibili')
export class BilibiliController {
  @Inject()
  ctx: Context;

  @Inject()
  bilibiliAuthService: BilibiliAuthService;

  @Inject()
  bilibiliUploadService: BilibiliUploadService;

  @Inject()
  bilibiliCredentialRepository: BilibiliCredentialRepository;

  @Inject()
  streamerService: StreamerService;

  @Inject()
  jobService: JobService;

  @Inject()
  submissionTemplateService: SubmissionTemplateService;

  @Inject()
  bilibiliSubmissionService: BilibiliSubmissionService;

  @Inject()
  bilibiliPartitionService: BilibiliPartitionService;

  @Inject()
  bilibiliSeasonService: BilibiliSeasonService;

  @Inject()
  bilibiliSubmissionRecoveryService: BilibiliSubmissionRecoveryService;

  @Get('/auth/status')
  async getAuthStatus() {
    try {
      const credential = await this.bilibiliCredentialRepository.findValid();

      if (!credential) {
        return {
          isAuthenticated: false,
        };
      }

      try {
        const accountInfo = await this.bilibiliAuthService.getAccountInfo(
          credential.cookies
        );

        return {
          isAuthenticated: true,
          mid: credential.mid,
          expiresAt: credential.expiresAt,
          account: {
            mid: accountInfo.mid,
            name: accountInfo.name,
            face: accountInfo.face,
            sign: accountInfo.sign,
            level: accountInfo.level,
            vipType: accountInfo.vipType,
            vipStatus: accountInfo.vipStatus,
          },
        };
      } catch (error) {
        this.ctx.logger.warn(
          'Failed to get account info, token may be expired',
          {
            error: error instanceof Error ? error.message : String(error),
          }
        );
        return {
          isAuthenticated: true,
          mid: credential.mid,
          expiresAt: credential.expiresAt,
          account: null,
          tokenExpired: true,
        };
      }
    } catch (error) {
      this.ctx.logger.error('Failed to get auth status', {
        error: error instanceof Error ? error.message : String(error),
      });
      this.ctx.status = 500;
      return { error: 'Internal server error' };
    }
  }

  @Post('/auth/qrcode')
  async getQRCode() {
    try {
      const result = await this.bilibiliAuthService.getQRCode();

      return {
        authCode: result.authCode,
        url: result.url,
        expiresIn: 300,
      };
    } catch (error) {
      this.ctx.logger.error('Failed to get QR code', {
        error: error instanceof Error ? error.message : String(error),
      });
      this.ctx.status = 500;
      return {
        error:
          error instanceof Error ? error.message : 'Failed to generate QR code',
      };
    }
  }

  @Post('/auth/poll')
  async pollLogin(@Body() body: { authCode: string }) {
    try {
      const result = await this.bilibiliAuthService.pollQRCode(body.authCode);

      if (result.status === 'success' && result.tokenInfo) {
        const cookies: {
          SESSDATA: string;
          bili_jct: string;
          Dedeuserid: string;
        } = {
          SESSDATA: '',
          bili_jct: '',
          Dedeuserid: '',
        };

        if (result.cookieInfo?.cookies) {
          for (const cookie of result.cookieInfo.cookies) {
            if (cookie.name === 'SESSDATA') {
              cookies.SESSDATA = cookie.value;
            } else if (cookie.name === 'bili_jct') {
              cookies.bili_jct = cookie.value;
            } else if (cookie.name === 'Dedeuserid') {
              cookies.Dedeuserid = cookie.value;
            }
          }
        }

        await this.bilibiliCredentialRepository.clear();
        await this.bilibiliCredentialRepository.save({
          accessToken: result.tokenInfo.accessToken,
          refreshToken: result.tokenInfo.refreshToken,
          mid: result.tokenInfo.mid,
          expiresAt: new Date(Date.now() + result.tokenInfo.expiresIn * 1000),
          cookies,
        });

        return {
          status: 'success',
          mid: result.tokenInfo.mid,
        };
      } else if (result.status === 'expired') {
        return {
          status: 'expired',
          message: 'QR code has expired',
        };
      } else {
        return {
          status: 'waiting',
          message: 'Waiting for scan',
        };
      }
    } catch (error) {
      this.ctx.logger.error('Failed to poll login', {
        error: error instanceof Error ? error.message : String(error),
      });
      this.ctx.status = 500;
      return {
        error:
          error instanceof Error
            ? error.message
            : 'Failed to poll login status',
      };
    }
  }

  @Post('/auth/logout')
  async logout() {
    try {
      await this.bilibiliCredentialRepository.clear();
      return { success: true };
    } catch (error) {
      this.ctx.logger.error('Failed to logout', {
        error: error instanceof Error ? error.message : String(error),
      });
      this.ctx.status = 500;
      return { error: 'Internal server error' };
    }
  }

  @Post('/upload/video')
  async uploadVideo(
    @Body()
    body: {
      s3Key: string;
      title: string;
      description?: string;
      tags?: string[];
      humanType2?: number;
      cover?: string;
      source?: string;
      jobId?: string;
      streamerId?: string;
      collection?: BilibiliCollectionBinding;
    }
  ) {
    try {
      let job = null;
      if (body.jobId) {
        job = await this.jobService.findByJobId(body.jobId);
      }

      let streamer = null;
      if (body.streamerId) {
        streamer =
          (await this.streamerService.findById(body.streamerId)) ||
          (await this.streamerService.findByStreamerId(body.streamerId));
      }

      const uploadSettings = streamer?.uploadSettings || {};
      const title = this.submissionTemplateService.resolveTitle(
        body.title || uploadSettings.title,
        {
          streamerName: job?.streamerName || streamer?.name,
          roomName: job?.roomName,
          startedAt: job?.startTime || job?.createdAt || Date.now(),
        }
      );
      const description = body.description ?? uploadSettings.description ?? '';
      const tags = body.tags ?? uploadSettings.tags ?? [];
      const tid = this.submissionTemplateService.resolveTid(undefined);
      const humanType2 = this.bilibiliPartitionService.resolveHumanType2(
        body.humanType2 ?? uploadSettings.humanType2
      );
      const cover =
        body.cover ?? job?.coverPath ?? streamer?.coverPath ?? undefined;
      const source =
        body.source?.trim() ||
        buildPlatformRoomUrl(job?.platform, job?.roomId) ||
        buildPlatformRoomUrl(streamer?.platform, streamer?.roomId);

      const videoPart: VideoPart = {
        title,
        filename: body.s3Key.split('/').pop() || title,
        s3Key: body.s3Key,
        duration: 0,
        size: 0,
      };

      const options: BilibiliUploadOptions = {
        title,
        description,
        tags,
        tid,
        humanType2,
        cover,
        copyright: 2,
        source,
      };

      const result = await this.bilibiliUploadService.upload(
        [videoPart],
        options
      );
      const collection = this.resolveCollectionBinding(
        body.collection ?? uploadSettings.collection
      );
      let collectionResult = null;
      if (collection.autoAdd && collection.sectionId) {
        collectionResult = await this.bilibiliSeasonService.addVideoToSeason({
          aid: result.avid,
          sectionId: collection.sectionId,
          title,
        });
      }

      return {
        bvid: result.bvid,
        avid: result.avid,
        url: `https://www.bilibili.com/video/${result.bvid}`,
        collection: collectionResult,
      };
    } catch (error) {
      this.ctx.logger.error('Failed to upload video', {
        error: error instanceof Error ? error.message : String(error),
      });
      this.ctx.status = 500;
      return {
        error: error instanceof Error ? error.message : 'Internal server error',
      };
    }
  }

  @Get('/seasons')
  async listSeasons(
    @Query()
    query: {
      pn?: number;
      ps?: number;
      refresh?: string | number | boolean;
    }
  ) {
    try {
      this.ctx.set('Cache-Control', 'no-store');
      const result = await this.bilibiliSeasonService.listSeasons({
        pn: query.pn ? parseInt(String(query.pn)) : 1,
        ps: query.ps ? parseInt(String(query.ps)) : 50,
        forceRefresh:
          query.refresh === true ||
          query.refresh === 1 ||
          query.refresh === '1' ||
          query.refresh === 'true',
      });
      return result;
    } catch (error) {
      this.ctx.logger.error('Failed to get bilibili seasons', {
        error: error instanceof Error ? error.message : String(error),
      });
      this.ctx.status = 500;
      return {
        error:
          error instanceof Error
            ? error.message
            : 'Failed to get bilibili seasons',
      };
    }
  }

  @Post('/seasons')
  async createSeason(@Body() body: CreateBilibiliSeasonInput) {
    try {
      const season = await this.bilibiliSeasonService.createSeason(body);
      return { season };
    } catch (error) {
      this.ctx.logger.error('Failed to create bilibili season', {
        error: error instanceof Error ? error.message : String(error),
      });
      this.ctx.status = 500;
      return {
        error:
          error instanceof Error
            ? error.message
            : 'Failed to create bilibili season',
      };
    }
  }

  private resolveCollectionBinding(collection?: BilibiliCollectionBinding): {
    autoAdd: boolean;
    seasonId: number | null;
    sectionId: number | null;
  } {
    const seasonId = Number(collection?.seasonId || 0);
    const sectionId = Number(collection?.sectionId || 0);
    const autoAdd = Boolean(
      collection?.autoAdd &&
        Number.isFinite(seasonId) &&
        seasonId > 0 &&
        Number.isFinite(sectionId) &&
        sectionId > 0
    );

    return {
      autoAdd,
      seasonId: autoAdd ? seasonId : null,
      sectionId: autoAdd ? sectionId : null,
    };
  }

  @Get('/upload/partitions')
  async getPartitions(@Query('refresh') refresh?: string) {
    try {
      this.ctx.set('Cache-Control', 'no-store');
      const forceRefresh = refresh === '1' || refresh === 'true';
      const partitions = await this.bilibiliPartitionService.listPartitions({
        forceRefresh,
      });
      return { partitions };
    } catch (error) {
      this.ctx.logger.error('Failed to get bilibili partitions', {
        error: error instanceof Error ? error.message : String(error),
      });
      this.ctx.status = 500;
      return { error: 'Failed to get bilibili partitions' };
    }
  }

  // ==================== 投稿相关 API ====================

  /** 只有 BullMQ 确认接收才返回 queued。重复查看原稿、追加零个分 P 都不派发。 */
  private async dispatchSubmission(plan: SubmissionPlan) {
    const { submission, addedPartsCount } = plan;
    const queued = await this.bilibiliSubmissionRecoveryService.enqueueManual(
      plan
    );
    return {
      id: submission.id,
      jobId: submission.jobId,
      title: submission.title,
      status: submission.status,
      bvid: submission.bvid ?? null,
      totalParts: submission.totalParts,
      completedParts: submission.completedParts,
      createdAt: submission.createdAt,
      addedPartsCount,
      queued,
    };
  }

  @Post('/submission/:id/retry')
  async retrySubmission() {
    const id = this.ctx.params.id;
    try {
      const plan = await this.bilibiliSubmissionService.planFailedVodRetry(id);
      const receipt = await this.dispatchSubmission(plan);
      this.ctx.logger.info('Queued failed VOD submission for retry', {
        submissionId: id,
        completedParts: receipt.completedParts,
        totalParts: receipt.totalParts,
      });
      return receipt;
    } catch (error) {
      if (error instanceof SubmissionRequestError) {
        this.ctx.status = error.status;
        return { error: error.message };
      }
      this.ctx.logger.error('Failed to retry bilibili submission', {
        submissionId: id,
        error: error instanceof Error ? error.message : String(error),
      });
      this.ctx.status = 500;
      return { error: '补投失败，请刷新后查看投稿状态' };
    }
  }

  @Post('/submission')
  async createSubmission(@Body() body: CreateSubmissionInput) {
    try {
      const credential = await this.bilibiliCredentialRepository.findValid();
      if (!credential) {
        this.ctx.status = 401;
        return { error: 'Bilibili not authenticated. Please login first.' };
      }

      const plan = await this.bilibiliSubmissionService.planSubmission(body);
      return await this.dispatchSubmission(plan);
    } catch (error) {
      this.ctx.logger.error('Failed to create submission', {
        error: error instanceof Error ? error.message : String(error),
      });
      this.ctx.status =
        error instanceof SubmissionRequestError ? error.status : 500;
      return {
        error: error instanceof Error ? error.message : 'Internal server error',
      };
    }
  }

  @Get('/submission/:id')
  async getSubmission() {
    try {
      const id = this.ctx.params.id;
      const submission = await this.bilibiliSubmissionService.getSubmission(id);

      if (!submission) {
        this.ctx.status = 404;
        return { error: 'Submission not found' };
      }

      return submission;
    } catch (error) {
      this.ctx.logger.error('Failed to get submission', {
        error: error instanceof Error ? error.message : String(error),
      });
      this.ctx.status = 500;
      return { error: 'Internal server error' };
    }
  }

  @Post('/submission/:id/regenerate')
  async regenerateSubmission() {
    try {
      const credential = await this.bilibiliCredentialRepository.findValid();
      if (!credential) {
        this.ctx.status = 401;
        return { error: 'Bilibili not authenticated. Please login first.' };
      }

      const id = this.ctx.params.id;
      return await this.bilibiliSubmissionService.regenerateSubmission(id);
    } catch (error) {
      this.ctx.logger.error('Failed to regenerate submission', {
        error: error instanceof Error ? error.message : String(error),
      });
      this.ctx.status = 500;
      return {
        error: error instanceof Error ? error.message : 'Internal server error',
      };
    }
  }

  @Post('/submission/:id/append-session')
  async appendSessionParts() {
    try {
      const credential = await this.bilibiliCredentialRepository.findValid();
      if (!credential) {
        this.ctx.status = 401;
        return { error: 'Bilibili not authenticated. Please login first.' };
      }

      const id = this.ctx.params.id;
      const plan =
        await this.bilibiliSubmissionService.syncSessionSubmissionParts(id);
      const { submission, addedPartsCount } = plan;
      const { queued } = await this.dispatchSubmission(plan);

      const enriched =
        (await this.bilibiliSubmissionService.getSubmission(submission.id)) ??
        submission;

      return {
        submission: enriched,
        addedPartsCount,
        queued,
      };
    } catch (error) {
      this.ctx.logger.error('Failed to append live session submission parts', {
        error: error instanceof Error ? error.message : String(error),
      });
      this.ctx.status =
        error instanceof SubmissionRequestError ? error.status : 500;
      return {
        error: error instanceof Error ? error.message : 'Internal server error',
      };
    }
  }

  @Get('/submission')
  async listSubmissions(
    @Query()
    query: {
      page?: number;
      pageSize?: number;
      jobId?: string;
      liveSessionId?: string;
      streamerId?: string;
      status?: SubmissionStatus;
    }
  ) {
    try {
      const result = await this.bilibiliSubmissionService.listSubmissions({
        page: query.page ? parseInt(String(query.page)) : 1,
        pageSize: query.pageSize ? parseInt(String(query.pageSize)) : 20,
        jobId: query.jobId,
        liveSessionId: query.liveSessionId,
        streamerId: query.streamerId,
        status: query.status,
      });

      return result;
    } catch (error) {
      this.ctx.logger.error('Failed to list submissions', {
        error: error instanceof Error ? error.message : String(error),
      });
      this.ctx.status = 500;
      return { error: 'Internal server error' };
    }
  }

  @Get('/submission/job/:jobId')
  async getSubmissionsByJobId() {
    try {
      const jobId = this.ctx.params.jobId;
      const submissions =
        await this.bilibiliSubmissionService.getSubmissionsByJobId(jobId);

      return { items: submissions };
    } catch (error) {
      this.ctx.logger.error('Failed to get submissions by job id', {
        error: error instanceof Error ? error.message : String(error),
      });
      this.ctx.status = 500;
      return { error: 'Internal server error' };
    }
  }
}
