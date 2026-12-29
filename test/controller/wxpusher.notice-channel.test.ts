import { NoticeService } from '../../src/service/notice/notice.service';
import { WxPusherNoticeChannel } from '../../src/service/notice/wxpusher.notice-channel';

const token = 'SPT_example-only';
const notice = {
  title: 'private title',
  content: 'private diagnostics',
  timestamp: new Date('2026-01-02T03:04:05Z'),
  level: 'error' as const,
  source: 'ffmpegExitLogger',
};
const success = { code: 1000, data: [{ code: 1000 }] };
const reply = (payload: unknown, status = 200) => ({
  status,
  json: async () => payload,
});

describe('WxPusher notice channel', () => {
  it('posts one fixed alert without raw logs or identifiers', async () => {
    const fetcher = jest.fn().mockResolvedValue(reply(success));
    await new WxPusherNoticeChannel(' ' + token, fetcher).send(notice);
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, options] = fetcher.mock.calls[0];
    expect(url).toBe(
      'https://wxpusher.zjiecode.com/api/send/message/simple-push'
    );
    expect(options.method).toBe('POST');
    expect(options.redirect).toBe('error');
    expect(JSON.parse(options.body)).toEqual({
      spt: token,
      contentType: 1,
      content:
        'StreamerHelper · FFmpeg · 错误\n2026-01-02T03:04:05.000Z\n请在本机查看详情。',
    });
  });

  it.each(['', 'AT_example', 'SPT_', 'SPT_bad\nkey'])(
    'rejects an invalid token',
    key => {
      expect(() => new WxPusherNoticeChannel(key, jest.fn())).toThrow(
        'Invalid WxPusher SPT'
      );
    }
  );

  it.each([
    [500, success],
    [200, null],
    [200, { code: 1001, msg: token }],
    [200, { ...success, success: false }],
    [200, { code: 1000, data: [] }],
    [200, { code: 1000, data: [null] }],
    [200, { code: 1000, data: [{ code: 1001, status: token }] }],
    [200, { code: 1000, data: [{ code: 1000, success: false }] }],
    [200, { code: 1000, data: [{ code: 1000 }, { code: 1000 }] }],
  ] as [number, unknown][])(
    'rejects an unconfirmed receipt (HTTP %d)',
    async (status, body) => {
      const fetcher = jest.fn().mockResolvedValue(reply(body, status));
      await expect(
        new WxPusherNoticeChannel(token, fetcher).send(notice)
      ).rejects.toThrow('WxPusher did not accept the notice');
      expect(fetcher).toHaveBeenCalledTimes(1);
    }
  );

  it('does not pass through transport or JSON parser errors', async () => {
    const fetcher = jest
      .fn()
      .mockRejectedValueOnce(new Error(token))
      .mockResolvedValueOnce({
        status: 200,
        json: async () => JSON.parse(token),
      });
    const channel = new WxPusherNoticeChannel(token, fetcher);
    for (let i = 0; i < 2; i++) {
      await expect(channel.send(notice)).rejects.toThrow(
        /^WxPusher request failed$/
      );
    }
  });

  it('aborts a stalled request and clears the timer', async () => {
    jest.useFakeTimers();
    try {
      const fetcher = jest.fn(
        (_url, { signal }) =>
          new Promise<Response>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(new Error(token)));
          })
      );
      const result = new WxPusherNoticeChannel(token, fetcher).send(notice);
      jest.advanceTimersByTime(10000);
      await expect(result).rejects.toThrow('WxPusher request timed out');
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it('starts independently of ServerChan and suppresses duplicates', async () => {
    const fetcher = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(reply(success) as Response);
    const service = new NoticeService();
    Object.assign(service, {
      config: {
        enabled: true,
        logger: { enabled: false },
        channels: { wxPusher: { enabled: true, token } },
      },
    });
    try {
      service.start();
      const input = {
        ...notice,
        source: 'private source',
        dedupeKey: 'example',
        fatigueSeconds: 60,
      };
      expect((await service.send(input)).delivered).toEqual(['wxPusher']);
      expect((await service.send(input)).suppressed).toBe(true);
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(fetcher.mock.calls[0][1]?.body).not.toContain('private');
    } finally {
      await service.stop();
      fetcher.mockRestore();
    }
  });
});

describe('WxPusher alongside ServerChan', () => {
  it('keeps the existing channel if the personal token is invalid', async () => {
    const service = new NoticeService();
    const internalLogger = { warn: jest.fn() };
    Object.assign(service, {
      config: {
        enabled: true,
        logger: { enabled: false },
        channels: {
          serverChan: { enabled: true, sendKey: 'SCTexample' },
          wxPusher: { enabled: true, token: 'invalid-private-key' },
        },
      },
      internalLogger,
    });
    const register = jest.spyOn(service, 'registerChannel');
    try {
      service.start();
      expect(register).toHaveBeenCalledTimes(1);
      expect(register).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'serverChan' })
      );
      expect(internalLogger.warn).toHaveBeenCalledWith(
        'Invalid WxPusher notice configuration'
      );
    } finally {
      await service.stop();
    }
  });

  it('redacts personal tokens from a captured log before fan-out', async () => {
    const service = new NoticeService();
    Object.assign(service, {
      config: { enabled: true, appName: 'example', logger: { enabled: true } },
    });
    const send = jest
      .spyOn(service, 'send')
      .mockResolvedValue({ delivered: [], failed: [], suppressed: false });
    service.captureLoggerEvent({
      level: 'error',
      meta: {},
      args: ['log ' + token],
    });
    expect(send.mock.calls[0][0].content).not.toContain(token);
    expect(send.mock.calls[0][0].content).toContain('[REDACTED]');
  });
});
