import type { JobMetadata } from '../interface';

export interface VideoSlice {
  segmentIndex: number;
  s3Key: string;
  actualStartMs: number;
  actualEndMs: number;
  discontinuity?: boolean;
  wallClockStartAt?: Date;
}

export function videoDurationByMetadata(
  metadata?: Partial<JobMetadata> | null
): Map<string, number> {
  const durations = new Map<string, number>();
  const map = metadata?.segmentDurationsMs;
  if (map && typeof map === 'object') {
    for (const [key, ms] of Object.entries(map)) {
      if (Number.isFinite(ms) && ms > 0) {
        durations.set(key, ms);
      }
    }
  }
  return durations;
}

export function videoConcatList(
  paths: string[],
  durationsMs: (number | undefined)[] = []
): string {
  if (durationsMs.length && durationsMs.length !== paths.length) {
    throw new Error('Video segment count and duration count differ');
  }
  const lines: string[] = [];
  for (const [i, file] of paths.entries()) {
    if (/[\r\n]/.test(file)) throw new Error('Invalid concat filename');
    lines.push(`file '${file.replace(/'/g, "'\\''")}'`);
    const ms = durationsMs[i];
    if (ms !== undefined) {
      if (!Number.isFinite(ms) || ms <= 0) {
        throw new Error(`Invalid duration for video segment ${i}`);
      }
      lines.push(`duration ${(ms / 1000).toFixed(3)}`);
    }
  }
  return lines.join('\n') + '\n';
}
