jest.mock('nanoid', () => ({
  nanoid: () => 'mock-job-id',
}));

jest.mock('chokidar', () => ({
  __esModule: true,
  default: {
    watch: jest.fn(() => ({
      on: jest.fn(),
      close: jest.fn(),
    })),
  },
}));

import { RecorderManager } from '../../src/service/recorder.manager';
import { JobController } from '../../src/controller/job.controller';
import { PollerProcessor } from '../../src/processor/poller.processor';
import { getClassMetadata } from '@midwayjs/core';

describe('PollerProcessor scheduling', () => {
  it('does not retain timestamp-based poller jobs', () => {
    const metadata = getClassMetadata('bullmq:processor', PollerProcessor);

    expect(metadata.jobOptions).toEqual(
      expect.objectContaining({
        removeOnComplete: true,
        removeOnFail: true,
      })
    );
  });

  it('recovers interrupted jobs before checking streamers', async () => {
    const processor = new PollerProcessor() as any;
    processor.pollerConfig = { concurrency: 1 };
    processor.jobService = {
      recoverInterruptedJobsOnStartup: jest.fn().mockResolvedValue(1),
    };
    processor.streamerService = {
      findActive: jest.fn().mockResolvedValue([]),
    };
    processor.logger = {
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
    };

    await expect(processor.execute()).resolves.toEqual({
      status: 'completed',
      checked: 0,
    });
    expect(
      processor.jobService.recoverInterruptedJobsOnStartup.mock
        .invocationCallOrder[0]
    ).toBeLessThan(
      processor.streamerService.findActive.mock.invocationCallOrder[0]
    );
  });
});

describe('PollerProcessor heartbeat timeout selection', () => {
  it('uses recorder heartbeat timeout when checking active jobs', async () => {
    const processor = new PollerProcessor() as any;
    processor.recorderManager = new RecorderManager();
    processor.recorderManager.recorderConfig = {
      heartbeatInterval: 3,
      heartbeatTimeout: 12,
      maxRecordingTime: 3600,
    };
    processor.streamerService = {
      updateLastCheckTime: jest.fn().mockResolvedValue(undefined),
    };
    const activeJob = { id: 'job-row', jobId: 'display' };
    processor.jobService = {
      findActiveJobForStreamer: jest.fn().mockResolvedValue(activeJob),
      reclaimOrphanedRecording: jest.fn().mockResolvedValue(false),
    };
    processor.recorderManager.jobService = processor.jobService;
    processor.platformService = {
      checkLiveStatus: jest.fn().mockResolvedValue({ isLive: false }),
    };
    processor.logger = {
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
    };

    await processor.checkStreamer({
      id: 'streamer-row-1',
      streamerId: 'streamer-1',
      platform: 'bilibili',
    });

    expect(processor.jobService.reclaimOrphanedRecording).toHaveBeenCalledWith(
      activeJob,
      12000
    );
    expect(processor.platformService.checkLiveStatus).not.toHaveBeenCalled();
  });
});

describe('PollerProcessor resolver header handling', () => {
  it('passes ephemeral headers to the recorder without persisting them', async () => {
    const processor = new PollerProcessor() as any;
    const streamHeaders = {
      cookie: 'ttwid=ephemeral-secret',
      referer: 'https://live.douyin.com/',
    };
    const signedStreamUrl =
      'https://pull.example/live.flv?auth_key=private-url-secret#fragment';
    processor.recorderManager = new RecorderManager();
    processor.recorderManager.recorderConfig = {
      heartbeatInterval: 3,
      heartbeatTimeout: 12,
      maxRecordingTime: 3600,
    };
    processor.streamerService = {
      updateLastCheckTime: jest.fn().mockResolvedValue(undefined),
      updateLastLiveTime: jest.fn().mockResolvedValue(undefined),
    };
    processor.jobService = {
      findActiveJobForStreamer: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({
        id: 'job-row-1',
        jobId: 'job-public-1',
      }),
      updateStatus: jest.fn().mockResolvedValue(undefined),
    };
    processor.platformService = {
      checkLiveStatus: jest.fn().mockResolvedValue({
        isLive: true,
        title: 'live title',
      }),
      resolveStream: jest.fn().mockResolvedValue({
        url: signedStreamUrl,
        headers: streamHeaders,
        requestedQuality: 'high',
        effectiveQuality: 'high',
        qualityApplied: true,
      }),
      getDanmakuUrl: jest.fn().mockResolvedValue(''),
    };
    processor.recorderManager.jobService = processor.jobService;
    processor.recorderManager.platformService = processor.platformService;
    processor.recorderManager.startRecording = jest
      .fn()
      .mockResolvedValue(undefined);
    processor.logger = {
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
    };

    await processor.checkStreamer({
      id: 'streamer-row-1',
      streamerId: 'douyin-web-rid',
      roomId: '742000000000',
      name: 'streamer',
      platform: 'douyin',
      recordSettings: { quality: 'high' },
    });

    const persistedJob = processor.jobService.create.mock.calls[0][0];
    expect(JSON.stringify(persistedJob)).not.toContain('ephemeral-secret');
    expect(JSON.stringify(persistedJob)).not.toContain('private-url-secret');
    expect(persistedJob).toEqual(
      expect.objectContaining({
        streamUrl: 'https://pull.example/live.flv',
        metadata: expect.objectContaining({
          stream_url: 'https://pull.example/live.flv',
        }),
      })
    );
    expect(processor.recorderManager.startRecording).toHaveBeenCalledWith(
      'douyin',
      'douyin-web-rid',
      expect.objectContaining({
        streamUrl: signedStreamUrl,
        streamHeaders,
      })
    );
  });
});

describe('Single owner per platform and streamer', () => {
  const streamer = {
    id: 'row-1',
    streamerId: 'live-owner',
    name: 'streamer',
    roomId: 'room-1',
    platform: 'douyin' as const,
  };

  function setup() {
    const manager = new RecorderManager() as any;
    const poller = new PollerProcessor() as any;
    const controller = new JobController() as any;
    const job = {
      id: 'job-1',
      jobId: 'display-1',
      platform: streamer.platform,
      streamerId: streamer.streamerId,
      streamerName: streamer.name,
      roomId: streamer.roomId,
    };
    const jobs = {
      findById: jest.fn().mockResolvedValue(job),
      findActiveJobForStreamer: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue(job),
      updateStatus: jest.fn(),
    };
    const platform = {
      checkLiveStatus: jest
        .fn()
        .mockResolvedValue({ isLive: true, title: 'live' }),
      resolveStream: jest
        .fn()
        .mockResolvedValue({ url: 'https://pull.example/live' }),
    };
    const streamers = {
      updateLastCheckTime: jest.fn(),
      updateLastLiveTime: jest.fn(),
      findByStreamerId: jest.fn().mockResolvedValue(streamer),
    };
    const logger = { error: jest.fn(), debug: jest.fn(), info: jest.fn() };
    for (const item of [poller, controller, manager]) {
      item.jobService = jobs;
      item.streamerService = streamers;
      item.platformService = platform;
      item.logger = logger;
    }
    controller.ctx = { logger };
    controller.recorderManager = poller.recorderManager = manager;
    manager.startRecording = jest.fn().mockResolvedValue(undefined);
    return { poller, manager, jobs, platform, controller, streamers, job };
  }

  it('keeps the owner through 28 polls despite a late heartbeat, including manual start and retry', async () => {
    const { poller, manager, jobs, platform, controller, job } = setup();
    const owner = { ...job, getStatus: () => 'recording' };
    manager.recordings.set(
      manager.getRecordingKey('douyin', streamer.streamerId),
      owner
    );
    jobs.findActiveJobForStreamer.mockResolvedValue({
      ...job,
      status: 'recording',
      metadata: { lastFFmpegOutputTime: Date.now() - 10136 },
    });
    for (let i = 0; i < 28; ++i) await poller.checkStreamer(streamer);
    await expect(controller.startJob(streamer)).resolves.toMatchObject({
      activeJobId: job.jobId,
    });
    expect(controller.ctx.status).toBe(409);
    await expect(controller.retryJob(job.id)).resolves.toMatchObject({
      activeJobId: job.jobId,
    });
    expect(controller.ctx.status).toBe(409);
    expect(jobs.findActiveJobForStreamer).not.toHaveBeenCalled();
    expect(jobs.updateStatus).not.toHaveBeenCalled();
    expect(jobs.create).not.toHaveBeenCalled();
    expect(platform.resolveStream).not.toHaveBeenCalled();
  });

  it('serializes manual start, poller and retry before creating a session part', async () => {
    const { poller, controller, manager, jobs, job } = setup();
    let release!: () => void;
    jobs.findActiveJobForStreamer.mockReturnValueOnce(
      new Promise(resolve => {
        release = () => resolve(null);
      })
    );
    const manual = controller.startJob(streamer);
    await poller.checkStreamer(streamer);
    await expect(controller.retryJob(job.id)).resolves.toMatchObject({
      error: 'Already recording',
    });
    expect(controller.ctx.status).toBe(409);
    expect(jobs.create).not.toHaveBeenCalled();
    release();
    await expect(manual).resolves.toMatchObject({ jobId: job.jobId });
    expect(controller.ctx.status).toBe(201);
    expect(jobs.create).toHaveBeenCalledTimes(1);
    expect(manager.startRecording).toHaveBeenCalledTimes(1);
  });

  it('releases the slot on startup errors and preserves the retry response', async () => {
    const { poller, manager, jobs, controller, job } = setup();
    manager.startRecording.mockRejectedValueOnce(
      new Error('ffmpeg spawn failed')
    );
    await poller.checkStreamer(streamer);
    expect(jobs.updateStatus).toHaveBeenCalledWith(
      job.id,
      'failed',
      'ffmpeg spawn failed'
    );
    await expect(controller.retryJob(job.id)).resolves.toEqual({
      newJobId: job.jobId,
    });
    expect(manager.startRecording).toHaveBeenCalledTimes(2);
  });

  it('does not fail a running job if last-live bookkeeping fails', async () => {
    const { poller, jobs, streamers, manager } = setup();
    streamers.updateLastLiveTime.mockRejectedValueOnce(
      new Error('unavailable')
    );
    await poller.checkStreamer(streamer);
    expect(manager.startRecording).toHaveBeenCalledTimes(1);
    expect(jobs.updateStatus).not.toHaveBeenCalled();
  });

  it('never takes ownership from a media worker', async () => {
    const { poller, manager, jobs, controller, job } = setup();
    manager.appRole = 'media-worker';
    await poller.checkStreamer(streamer);
    await controller.startJob(streamer);
    expect(controller.ctx.status).toBe(503);
    await controller.retryJob(job.id);
    expect(controller.ctx.status).toBe(503);
    expect(jobs.findActiveJobForStreamer).not.toHaveBeenCalled();
    expect(jobs.create).not.toHaveBeenCalled();
  });
});
