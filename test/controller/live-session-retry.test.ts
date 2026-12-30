jest.mock('nanoid', () => ({
  nanoid: () => 'mock-id',
}));

import {
  PartStatus,
  SubmissionStatus,
} from '../../src/entity/bilibili-submission.entity';
import { BilibiliSubmissionService } from '../../src/service/bilibili-submission.service';
import { clusterJobsIntoSyntheticSessions } from '../../src/service/live-session.service';
import { SubmissionRequestError } from '../../src/utils/submission-dispatch';

describe('LiveSession clustering and failed VOD retry safety', () => {
  it('merges reconnect jobs within 30 minutes and splits sessions beyond 30 minutes', () => {
    const t0 = new Date('2026-12-20T12:00:00Z');
    const t1 = new Date('2026-12-20T12:20:00Z');
    const t2 = new Date('2026-12-20T14:00:00Z');

    const sessions = clusterJobsIntoSyntheticSessions([
      {
        id: 'j1',
        platform: 'douyin',
        streamerId: 's1',
        duration: 600_000,
        startTime: t0,
        endTime: new Date(t0.getTime() + 600_000),
        createdAt: t0,
      },
      {
        id: 'j2',
        platform: 'douyin',
        streamerId: 's1',
        duration: 600_000,
        startTime: t1,
        endTime: new Date(t1.getTime() + 600_000),
        createdAt: t1,
      },
      {
        id: 'j3',
        platform: 'douyin',
        streamerId: 's1',
        duration: 600_000,
        startTime: t2,
        endTime: new Date(t2.getTime() + 600_000),
        createdAt: t2,
      },
    ]);

    expect(sessions.size).toBe(2);
    const values = Array.from(sessions.values());
    expect(values[0].jobUuids).toEqual(['j1', 'j2']);
    expect(values[1].jobUuids).toEqual(['j3']);
  });

  it('retains uploaded part receipts during failed VOD retry and blocks when all parts already uploaded without bvid', async () => {
    const service = new BilibiliSubmissionService() as any;
    service.credentialRepository = {
      findValid: jest.fn().mockResolvedValue({ mid: 12345 }),
    };

    const partialFailed = {
      id: 'sub-1',
      jobId: 'job-1',
      status: SubmissionStatus.FAILED,
      bvid: null,
      avid: null,
      totalParts: 2,
      completedParts: 1,
      parts: [
        {
          index: 1,
          s3Keys: ['raw/j/video/a.mkv'],
          status: PartStatus.COMPLETED,
          filename: 'up-p1',
          cid: 1001,
        },
        {
          index: 2,
          s3Keys: ['raw/j/video/b.mkv'],
          status: PartStatus.FAILED,
          error: 'network reset',
        },
      ],
    };

    service.submissionRepository = {
      findById: jest.fn().mockResolvedValue(partialFailed),
      claimFailedVodRetry: jest.fn().mockResolvedValue(true),
    };

    const plan = await service.planFailedVodRetry('sub-1');
    expect(plan.shouldEnqueue).toBe(true);
    expect(plan.submission.completedParts).toBe(1);
    expect(plan.submission.parts[0]).toEqual(
      expect.objectContaining({
        status: PartStatus.COMPLETED,
        filename: 'up-p1',
        cid: 1001,
      })
    );
    expect(plan.submission.parts[1]).toEqual(
      expect.objectContaining({
        status: PartStatus.PENDING,
        error: undefined,
      })
    );

    // Block retry when all parts already have upload receipts but bvid is missing
    service.submissionRepository.findById.mockResolvedValue({
      ...partialFailed,
      completedParts: 2,
      parts: [
        {
          index: 1,
          s3Keys: ['raw/j/video/a.mkv'],
          status: PartStatus.COMPLETED,
          filename: 'up-p1',
          cid: 1001,
        },
        {
          index: 2,
          s3Keys: ['raw/j/video/b.mkv'],
          status: PartStatus.COMPLETED,
          filename: 'up-p2',
          cid: 1002,
        },
      ],
    });
    await expect(service.planFailedVodRetry('sub-1')).rejects.toThrow(
      SubmissionRequestError
    );
  });
});
