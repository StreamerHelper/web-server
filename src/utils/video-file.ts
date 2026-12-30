import { once } from 'events';
import { createReadStream, createWriteStream } from 'fs';
import { stat, writeFile } from 'fs/promises';
import { pipeline } from 'stream/promises';
import type { StorageService } from '../service/storage.service';

export async function uploadVideoFile(
  storage: Pick<StorageService, 'uploadStream'>,
  key: string,
  localPath: string,
  contentType: string
): Promise<void> {
  const { size } = await stat(localPath);
  if (!size) throw new Error(`Empty video file ${key}`);
  const source = createReadStream(localPath);
  try {
    // Surface open failures even if the client has not attached listeners yet.
    await once(source, 'open');
    await storage.uploadStream(key, source, contentType, size);
  } finally {
    // The storage client may reject before it starts reading the file.
    source.destroy();
  }
}

export class EmptyVideoSegmentError extends Error {}

// The caller owns the temporary directory, including any partial downloads.
export async function downloadVideoSegment(
  storage:
    | Pick<StorageService, 'getObjectStream'>
    | Pick<StorageService, 'download'>,
  key: string,
  localPath: string,
  label = key
): Promise<void> {
  if (!('getObjectStream' in storage)) {
    const bytes = await storage.download(key);
    if (!bytes.length)
      throw new EmptyVideoSegmentError(`Empty video segment ${label}`);
    return writeFile(localPath, bytes);
  }
  const { body, contentLength } = await storage.getObjectStream(key);
  try {
    const target = createWriteStream(localPath);
    await pipeline(body, target);
    if (!target.bytesWritten)
      throw new EmptyVideoSegmentError(`Empty video segment ${label}`);
    if (contentLength != null && target.bytesWritten !== contentLength) {
      throw new Error(`Unexpected video segment size for ${key}`);
    }
  } finally {
    body.destroy();
  }
}
