import { Inject, Provide, Scope, ScopeEnum } from '@midwayjs/core';
import type { Context } from '@midwayjs/koa';
import { execFile } from 'child_process';
import { createHash } from 'crypto';
import { StorageService } from './storage.service';

// Exact multiples of both 20 fps video frames and 1024-sample AAC frames at
// 48 kHz. Keep startup small, then amortize seek and network overhead.
const STARTUP_MS = [3200, 3200, 4800, 6400];
const STEP_MS = 9600;
const MAX_CONCURRENT = 2;
const CACHE_BYTES = 32 * 1024 * 1024;
const MAX_PROBED_DURATIONS = 256;

export class PreviewBusyError extends Error {}

interface PreviewWork<T> {
  controller: AbortController;
  readers: number;
  result: Promise<T>;
}

function ensureConnected(signal?: AbortSignal) {
  if (signal?.aborted) throw new Error('Preview cancelled');
}

function waitFor<T>(
  result: Promise<T>,
  signal?: AbortSignal,
  onCancel?: () => void
): Promise<T> {
  if (!signal) return result;
  return new Promise<T>((resolve, reject) => {
    const cancel = () => {
      onCancel?.();
      reject(new Error('Preview cancelled'));
    };
    if (signal.aborted) cancel();
    else signal.addEventListener('abort', cancel, { once: true });
    result.then(resolve, reject).finally(() => {
      signal.removeEventListener('abort', cancel);
    });
  });
}

function shareWork<T>(
  jobs: Map<string, PreviewWork<T>>,
  id: string,
  signal: AbortSignal | undefined,
  run: (workSignal: AbortSignal) => Promise<T>,
  cache: (value: T) => void
): Promise<T> {
  ensureConnected(signal);
  let work = jobs.get(id);
  if (!work) {
    if (jobs.size >= MAX_CONCURRENT) throw new PreviewBusyError();
    const controller = new AbortController();
    const result = run(controller.signal)
      .then(value => {
        ensureConnected(controller.signal);
        cache(value);
        return value;
      })
      .finally(() => {
        if (jobs.get(id)?.controller === controller) jobs.delete(id);
      });
    work = { controller, readers: 0, result };
    jobs.set(id, work);
  }
  work.readers++;
  return waitFor(work.result, signal, () => {
    if (--work.readers === 0 && jobs.get(id) === work) {
      jobs.delete(id);
      work.controller.abort();
    }
  });
}

export function previewSegments(durationMs: number) {
  if (
    !Number.isSafeInteger(durationMs) ||
    durationMs < 1 ||
    durationMs > 86400000
  ) {
    throw new Error('Invalid preview duration');
  }
  const parts: Array<{ start: number; length: number }> = [];
  for (let start = 0; start < durationMs; ) {
    const step = STARTUP_MS[parts.length] ?? STEP_MS;
    const remaining = durationMs - start;
    const length = remaining < step + 400 ? remaining : step;
    parts.push({ start, length });
    start += length;
  }
  return parts;
}

function playlist(parts: ReturnType<typeof previewSegments>, version: string) {
  return [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-TARGETDURATION:10',
    '#EXT-X-PLAYLIST-TYPE:VOD',
    '#EXT-X-INDEPENDENT-SEGMENTS',
    ...parts.map(
      ({ length }, i) =>
        '#EXTINF:' +
        (length / 1000).toFixed(3) +
        ',\n' +
        i +
        '-' +
        version +
        '.ts'
    ),
    '#EXT-X-ENDLIST',
    '',
  ].join('\n');
}

@Provide()
@Scope(ScopeEnum.Singleton)
export class VideoPreviewService {
  @Inject()
  storageService: StorageService;

  private readonly active = new Map<string, PreviewWork<Buffer>>();
  private readonly cache = new Map<string, Buffer>();
  private readonly durations = new Map<string, number>();
  private readonly probing = new Map<string, PreviewWork<number>>();
  private cacheSize = 0;

  async serve(
    ctx: Context,
    key: string,
    durationMs: number | null,
    file: string
  ) {
    const { req, res } = ctx;
    if (
      req?.aborted ||
      req?.socket?.destroyed ||
      res?.destroyed ||
      res?.writableEnded
    ) {
      return;
    }
    ctx.set('Cache-Control', 'private, no-store');
    const request = req || res ? new AbortController() : null;
    const cancel = () => request?.abort();
    req?.once?.('aborted', cancel);
    res?.once?.('close', cancel);
    try {
      const data = await this.read(key, durationMs, file, request?.signal);
      if (request?.signal.aborted) return;
      if (data === null) {
        ctx.status = 404;
        return { error: '预览分段不存在或视频已更新' };
      }
      if (typeof data === 'string') {
        ctx.type = 'application/vnd.apple.mpegurl';
      } else {
        ctx.type = 'video/mp2t';
        ctx.set('Cache-Control', 'private, max-age=300');
      }
      ctx.body = data;
    } catch (error) {
      if (request?.signal.aborted) return;
      const busy = error instanceof PreviewBusyError;
      if (busy) ctx.set('Retry-After', '2');
      ctx.status = busy ? 503 : 502;
      return { error: busy ? '预览繁忙，请稍后重试' : '流畅预览暂不可用' };
    } finally {
      req?.removeListener?.('aborted', cancel);
      res?.removeListener?.('close', cancel);
    }
  }

  private async resolveDuration(
    key: string,
    version: string,
    signal?: AbortSignal
  ): Promise<number> {
    const hit = this.durations.get(version);
    if (hit) return hit;
    return shareWork(
      this.probing,
      version,
      signal,
      workSignal => this.probeDuration(key, workSignal),
      ms => {
        if (!Number.isSafeInteger(ms) || ms < 1 || ms > 86400000) {
          throw new Error('Unknown media duration');
        }
        if (this.durations.size >= MAX_PROBED_DURATIONS) {
          this.durations.delete(this.durations.keys().next().value);
        }
        this.durations.set(version, ms);
      }
    );
  }

  private async signInput(key: string): Promise<string> {
    try {
      return await this.storageService.getPreviewInputUrl(key);
    } catch {
      throw new Error('Preview input unavailable');
    }
  }

  private async probeDuration(
    key: string,
    signal: AbortSignal
  ): Promise<number> {
    const input = await this.signInput(key);
    ensureConnected(signal);
    return new Promise((resolve, reject) => {
      execFile(
        'ffprobe',
        [
          '-v',
          'error',
          '-rw_timeout',
          '5000000',
          '-probesize',
          '1048576',
          '-analyzeduration',
          '1000000',
          '-show_entries',
          'format=duration',
          '-of',
          'csv=p=0',
          input,
        ],
        { signal, timeout: 8000, killSignal: 'SIGKILL', maxBuffer: 65536 },
        (err, output) => {
          if (err) return reject(new Error('Preview probe failed'));
          resolve(Math.round(Number(output.trim()) * 1000));
        }
      );
    });
  }

  async read(
    key: string,
    durationMs: number | null,
    file: string,
    signal?: AbortSignal
  ): Promise<string | Buffer | null> {
    ensureConnected(signal);
    const part = /^(\d{1,4})-([a-f0-9]{16})\.ts$/.exec(file);
    if (file !== 'index.m3u8' && !part) return null;

    const meta = await waitFor(
      this.storageService.getObjectMetadata(key, signal),
      signal
    );
    ensureConnected(signal);
    const version = createHash('sha256')
      .update(
        JSON.stringify([
          '360p-v1',
          key,
          durationMs,
          meta.etag,
          meta.lastModified,
          meta.contentLength,
        ])
      )
      .digest('hex')
      .slice(0, 16);
    if (part && part[2] !== version) return null;
    const parts = previewSegments(
      durationMs ?? (await this.resolveDuration(key, version, signal))
    );
    ensureConnected(signal);
    if (!part) return playlist(parts, version);
    if (!parts[Number(part[1])]) return null;

    const { start, length } = parts[Number(part[1])];
    const id = version + ':' + start;
    const hit = this.cache.get(id);
    if (hit) return hit;
    return shareWork(
      this.active,
      id,
      signal,
      workSignal => this.encode(key, start, length, workSignal),
      bytes => {
        while (this.cacheSize + bytes.length > CACHE_BYTES && this.cache.size) {
          const oldest = this.cache.keys().next().value;
          this.cacheSize -= this.cache.get(oldest).length;
          this.cache.delete(oldest);
        }
        this.cache.set(id, bytes);
        this.cacheSize += bytes.length;
      }
    );
  }

  private async encode(
    key: string,
    start: number,
    length: number,
    signal: AbortSignal
  ): Promise<Buffer> {
    const input = await this.signInput(key);
    ensureConnected(signal);
    const args = [
      '-nostdin',
      '-v',
      'error',
      '-filter_threads',
      '2',
      '-rw_timeout',
      '8000000',
      '-threads',
      '2',
      '-ss',
      String(start / 1000),
      '-i',
      input,
      '-t',
      String(length / 1000),
      '-map',
      '0:v:0',
      '-map',
      '0:a:0?',
      '-vf',
      'fps=20,scale=640:360:force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1',
      '-c:v',
      'libx264',
      '-threads',
      '2',
      '-preset',
      'veryfast',
      '-pix_fmt',
      'yuv420p',
      '-b:v',
      '350k',
      '-maxrate',
      '400k',
      '-bufsize',
      '400k',
      '-g',
      '40',
      '-bf',
      '0',
      '-c:a',
      'aac',
      '-ar',
      '48000',
      '-ac',
      '1',
      '-b:a',
      '48k',
      '-af',
      'aresample=48000:async=1:first_pts=0,afade=t=in:d=0.004,afade=t=out:st=' +
        Math.max(0, (length - 4) / 1000) +
        ':d=0.004',
      '-bsf:a',
      'noise=drop=not(n)',
      '-output_ts_offset',
      ((start + 100) / 1000).toFixed(3),
      '-muxdelay',
      '0',
      '-muxpreload',
      '0',
      '-mpegts_flags',
      '+initial_discontinuity',
      '-f',
      'mpegts',
      'pipe:1',
    ];
    return new Promise((resolve, reject) => {
      execFile(
        'ffmpeg',
        args,
        {
          signal,
          encoding: 'buffer',
          timeout: 20000,
          killSignal: 'SIGKILL',
          maxBuffer: 2 * 1024 * 1024,
        },
        (error, bytes) => {
          if (error || !bytes.length)
            reject(new Error('Preview encoding failed'));
          else resolve(bytes);
        }
      );
    });
  }
}
