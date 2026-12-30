import type { Context } from '@midwayjs/koa';
import type { StorageService } from '../service/storage.service';
import { StorageError } from '../interface';

// A warm Chrome cache can turn bytes=N- into bytes=N-(fileSize-1) or a
// long gap between two cached ranges. Bound both for the video element.
// Downloads (including resume), suffixes and multipart requests stay intact.
export function playbackRange(range: string | undefined, destination: string) {
  if (destination !== 'video' || !range) return range;
  const single = /^bytes=(\d+)-(\d*)$/i.exec(range);
  if (!single) return range;
  const end = Number(single[1]) + 4 * 1024 * 1024 - 1;
  if (!Number.isSafeInteger(end) || (single[2] && Number(single[2]) <= end)) {
    return range;
  }
  return `bytes=${single[1]}-${end}`;
}

export async function streamOriginalVideo(
  ctx: Context,
  storage: StorageService,
  key: string,
  fallbackType = 'video/mp4'
) {
  const range = playbackRange(
    ctx.get('range') || undefined,
    ctx.get('sec-fetch-dest')
  );
  const abort = new AbortController();
  const disconnect = () => {
    if (!ctx.res.writableFinished) abort.abort();
  };
  if (ctx.res?.destroyed) return;
  ctx.res?.once('close', disconnect);
  try {
    const object = ctx.res
      ? await storage.getObjectStream(key, range, abort.signal)
      : await storage.getObjectStream(key, range);
    if (abort.signal.aborted) {
      object.body.destroy();
      return;
    }
    ctx.status = object.contentRange ? 206 : 200;
    ctx.set('Content-Type', object.contentType || fallbackType);
    if (object.contentLength !== undefined) {
      ctx.set('Content-Length', String(object.contentLength));
    }
    if (object.contentRange) ctx.set('Content-Range', object.contentRange);
    ctx.set('Accept-Ranges', object.acceptRanges || 'bytes');
    if (object.etag) ctx.set('ETag', object.etag);
    if (object.lastModified) {
      ctx.set('Last-Modified', object.lastModified.toUTCString());
    }
    ctx.set('Cache-Control', 'private, max-age=300');
    // Koa destroys the assigned stream when the response closes.
    ctx.body = object.body;
    // In the reverse direction Koa only logs errors once headers are sent.
    // A truncated range must close immediately so the player can retry.
    const res = ctx.res;
    if (res) {
      object.body.once('error', () => {
        if (res.headersSent && !res.writableEnded && !res.destroyed) {
          res.destroy();
        }
      });
    }
  } catch (error) {
    ctx.res?.off('close', disconnect);
    if (abort.signal.aborted) return;
    if (!(error instanceof StorageError)) throw error;
    if (/InvalidRange|StatusCode:\s*416/i.test(error.message)) {
      ctx.status = 416;
      return { error: 'Requested range not satisfiable' };
    }
    ctx.status = /NoSuchKey|NotFound|StatusCode:\s*404/i.test(error.message)
      ? 404
      : 502;
    return { error: '视频读取失败' };
  }
}
