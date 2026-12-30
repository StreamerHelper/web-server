jest.mock('nanoid', () => ({
  nanoid: () => 'mock-id',
}));

jest.mock('chokidar', () => ({
  __esModule: true,
  default: { watch: jest.fn() },
}));

import {
  CORE_BACKEND_ONLY_QUEUES,
  MEDIA_WORKER_ONLY_QUEUES,
  shouldConsumeQueueInRole,
} from '../../src/configuration';

describe('APP_ROLE media-worker queue isolation', () => {
  it('consumes all queues on backend in default single-container mode', () => {
    for (const q of [
      ...CORE_BACKEND_ONLY_QUEUES,
      ...MEDIA_WORKER_ONLY_QUEUES,
    ]) {
      expect(
        shouldConsumeQueueInRole({
          queueName: q,
          appRole: 'backend',
          mediaWorkerDedicated: false,
        })
      ).toBe(true);
    }
  });

  it('splits heavy media queues exclusively to media-worker when MEDIA_WORKER_DEDICATED=true', () => {
    for (const q of MEDIA_WORKER_ONLY_QUEUES) {
      expect(
        shouldConsumeQueueInRole({
          queueName: q,
          appRole: 'media-worker',
          mediaWorkerDedicated: true,
        })
      ).toBe(true);
      expect(
        shouldConsumeQueueInRole({
          queueName: q,
          appRole: 'backend',
          mediaWorkerDedicated: true,
        })
      ).toBe(false);
    }

    for (const q of CORE_BACKEND_ONLY_QUEUES) {
      expect(
        shouldConsumeQueueInRole({
          queueName: q,
          appRole: 'media-worker',
          mediaWorkerDedicated: true,
        })
      ).toBe(false);
      expect(
        shouldConsumeQueueInRole({
          queueName: q,
          appRole: 'backend',
          mediaWorkerDedicated: true,
        })
      ).toBe(true);
    }
  });
});
