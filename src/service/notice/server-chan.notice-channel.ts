import { NormalizedNotice, NoticeChannel } from './notice.types';

export interface ServerChanNoticeChannelOptions {
  sendKey: string;
  endpoint?: string;
  timeoutMs?: number;
}

type Fetcher = typeof fetch;

interface ServerChanResponse {
  code?: number;
  message?: string;
}

export class ServerChanNoticeChannel implements NoticeChannel {
  readonly name = 'serverChan';

  private readonly endpoint: string;
  private readonly timeoutMs: number;

  constructor(
    options: ServerChanNoticeChannelOptions,
    private readonly fetcher: Fetcher = fetch
  ) {
    this.endpoint = resolveServerChanEndpoint(
      options.sendKey,
      options.endpoint
    );
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  async send(notice: NormalizedNotice): Promise<void> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    const body = new URLSearchParams({
      title: notice.title.replace(/[\r\n]+/g, ' '),
      desp: formatServerChanContent(notice),
    });

    try {
      const response = await this.fetcher(this.endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded;charset=UTF-8',
        },
        body,
        signal: controller.signal,
      });
      const responseText = await response.text();
      let payload: ServerChanResponse = {};

      try {
        payload = JSON.parse(responseText) as ServerChanResponse;
      } catch {
        // HTTP status still provides a useful failure signal.
      }

      if (!response.ok || payload.code !== 0) {
        const reason =
          payload.message ||
          `HTTP ${response.status}${
            responseText ? ' with invalid response' : ''
          }`;
        throw new Error(`ServerChan rejected the notice: ${reason}`);
      }
    } finally {
      clearTimeout(timeout);
    }
  }
}

const SERVERCHAN_MAX_KEY_PATTERN = /^scx-([1-9][0-9]{0,19})-(.+)$/;
const SERVERCHAN_3_KEY_PATTERN = /^sctp(\d+)t/;

export function resolveServerChanEndpoint(
  sendKey: string,
  endpoint = ''
): string {
  const normalizedSendKey = sendKey.trim();
  if (!normalizedSendKey) {
    throw new Error('ServerChan SendKey must not be empty');
  }

  const encodedSendKey = encodeURIComponent(normalizedSendKey);
  const normalizedEndpoint = endpoint.trim();

  if (normalizedSendKey.startsWith('scx-')) {
    const maxMatch = SERVERCHAN_MAX_KEY_PATTERN.exec(normalizedSendKey);
    if (!maxMatch) {
      throw new Error('Invalid ServerChan Max SendKey format');
    }
    const uid = maxMatch[1];
    if (normalizedEndpoint) {
      return normalizedEndpoint
        .replace(/\{sendKey\}/g, encodedSendKey)
        .replace(/\{uid\}/g, uid);
    }
    return `https://${uid}.max.ft07.com/${encodedSendKey}.send`;
  }

  if (normalizedSendKey.startsWith('sctp')) {
    const sctpMatch = SERVERCHAN_3_KEY_PATTERN.exec(normalizedSendKey);
    if (!sctpMatch) {
      throw new Error('Invalid ServerChan 3 SendKey format');
    }
    const uid = sctpMatch[1];
    if (normalizedEndpoint) {
      return normalizedEndpoint
        .replace(/\{sendKey\}/g, encodedSendKey)
        .replace(/\{uid\}/g, uid);
    }
    return `https://${uid}.push.ft07.com/send/${encodedSendKey}.send`;
  }

  if (normalizedEndpoint) {
    return normalizedEndpoint
      .replace(/\{sendKey\}/g, encodedSendKey)
      .replace(/\{uid\}/g, '');
  }

  return `https://sctapi.ftqq.com/${encodedSendKey}.send`;
}

function formatServerChanContent(notice: NormalizedNotice): string {
  const lines = [
    `**级别**：${notice.level.toUpperCase()}`,
    `**时间**：${notice.timestamp.toISOString()}`,
  ];

  if (notice.source) {
    lines.push(`**来源**：${notice.source}`);
  }

  lines.push('', notice.content);
  return lines.join('\n');
}
