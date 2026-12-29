import { NormalizedNotice, NoticeChannel } from './notice.types';

interface Status {
  code?: number;
  success?: boolean;
}

function accepted(item?: Status): boolean {
  return (
    item?.code === 1000 && (item.success === undefined || item.success === true)
  );
}

export class WxPusherNoticeChannel implements NoticeChannel {
  readonly name = 'wxPusher';
  private readonly token: string;

  constructor(token: string, private readonly fetcher: typeof fetch = fetch) {
    this.token = token.trim();
    if (!/^SPT_[a-zA-Z0-9_-]+$/.test(this.token)) {
      throw new Error('Invalid WxPusher SPT');
    }
  }

  async send(notice: NormalizedNotice): Promise<void> {
    // Only fixed categories leave the server. Logger content can contain signed URLs.
    const source =
      notice.source === 'ffmpegExitLogger'
        ? 'FFmpeg'
        : notice.source === 'appLogger'
        ? '应用日志'
        : '业务通知';
    const level = { info: '信息', warn: '警告', error: '错误' }[notice.level];
    const content = `StreamerHelper · ${source} · ${level}\n${notice.timestamp.toISOString()}\n请在本机查看详情。`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    try {
      const response = await this.fetcher(
        'https://wxpusher.zjiecode.com/api/send/message/simple-push',
        {
          method: 'POST',
          redirect: 'error',
          headers: { 'content-type': 'application/json; charset=utf-8' },
          body: JSON.stringify({ spt: this.token, content, contentType: 1 }),
          signal: controller.signal,
        }
      );
      const result = (await response.json()) as Status & { data?: Status[] };
      if (
        response.status === 200 &&
        accepted(result) &&
        Array.isArray(result.data) &&
        result.data.length === 1 &&
        accepted(result.data[0])
      ) {
        return;
      }
    } catch {
      // Do not forward errors or response bodies to the notice log.
      throw new Error(
        controller.signal.aborted
          ? 'WxPusher request timed out'
          : 'WxPusher request failed'
      );
    } finally {
      clearTimeout(timer);
    }
    throw new Error('WxPusher did not accept the notice');
  }
}
