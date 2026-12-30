import type { Job } from '../entity/job.entity';
import { videoDurationByMetadata } from './video-segments';

export const LEGACY_SEGMENT_DURATION_MS = 10_000;

export interface SubmissionChunk {
  keys: string[];
  duration: number;
  jobId?: string;
  sourceJobIds?: string[];
  liveSessionPartIndex?: number;
  preserveKeyOrder?: boolean;
  platformSessionKey?: string;
}

export interface PlanSubmissionChunksOptions {
  /**
   * Minimum remainder duration required to form a standalone trailing Part when
   * `flushRemainder` is true. Remainders shorter than this threshold are absorbed
   * into the immediately preceding newly-planned chunk (eliminating 10s-31s micro-Ps).
   */
  minTailDurationMs?: number;
}

export interface OrderedSegmentEntry {
  key: string;
  durationMs: number;
  jobId?: string;
  liveSessionPartIndex?: number;
  platformSessionKey?: string;
}

/**
 * Orders a job's video S3 keys chronologically by canonical `_NNNNNN.mkv`
 * sequence number when present, falling back to lexical filename ordering.
 */
export function orderJobSegmentKeys(keys: string[]): string[] {
  if (keys.length <= 1) return [...keys];
  return [...keys].sort((a, b) => {
    const baseA = a.split('/').pop() || a;
    const baseB = b.split('/').pop() || b;
    const seqA = baseA.match(/^segment_\d{8}_\d{6}_(\d{6})\.mkv$/);
    const seqB = baseB.match(/^segment_\d{8}_\d{6}_(\d{6})\.mkv$/);
    if (seqA && seqB) {
      return Number(seqA[1]) - Number(seqB[1]);
    }
    return a.localeCompare(b);
  });
}

export function resolveDefaultMinTailDurationMs(
  _targetMs: number,
  explicitMinTailMs?: number
): number {
  if (
    typeof explicitMinTailMs === 'number' &&
    Number.isFinite(explicitMinTailMs) &&
    explicitMinTailMs >= 0
  ) {
    return Math.floor(explicitMinTailMs);
  }
  return 0;
}

/**
 * Plans chronological chunks across one or more jobs within a LiveSession,
 * respecting hard boundaries when reliable `platformSessionKey`s differ and
 * absorbing short trailing remainders into the preceding chunk.
 */
export function planMultiJobSubmissionChunks(
  entries: OrderedSegmentEntry[],
  targetMs: number,
  flushRemainder: boolean,
  options?: PlanSubmissionChunksOptions
): SubmissionChunk[] {
  if (!entries.length) return [];

  const minTailMs = resolveDefaultMinTailDurationMs(
    targetMs,
    options?.minTailDurationMs
  );
  const chunks: SubmissionChunk[] = [];
  let currentKeys: string[] = [];
  let currentDuration = 0;
  let currentJobIds = new Set<string>();
  let firstJobId: string | undefined;
  let firstPartIndex: number | undefined;
  let currentSessionKey: string | undefined;

  const pushCurrent = () => {
    if (!currentKeys.length) return;
    const sourceJobIds = Array.from(currentJobIds);
    chunks.push({
      keys: currentKeys,
      duration: currentDuration,
      jobId: firstJobId,
      sourceJobIds: sourceJobIds.length ? sourceJobIds : undefined,
      liveSessionPartIndex: firstPartIndex,
      preserveKeyOrder: true,
      platformSessionKey: currentSessionKey,
    });
    currentKeys = [];
    currentDuration = 0;
    currentJobIds = new Set<string>();
    firstJobId = undefined;
    firstPartIndex = undefined;
    currentSessionKey = undefined;
  };

  const canAbsorbIntoPrev = (prev: SubmissionChunk): boolean => {
    if (
      prev.platformSessionKey &&
      currentSessionKey &&
      prev.platformSessionKey !== currentSessionKey
    ) {
      return false;
    }
    if (Boolean(prev.platformSessionKey) !== Boolean(currentSessionKey)) {
      return false;
    }
    return true;
  };

  const absorbOrPushRemainder = () => {
    if (!currentKeys.length) return;
    if (
      minTailMs > 0 &&
      currentDuration > 0 &&
      currentDuration < minTailMs &&
      chunks.length > 0 &&
      canAbsorbIntoPrev(chunks[chunks.length - 1])
    ) {
      const prev = chunks[chunks.length - 1];
      prev.keys.push(...currentKeys);
      prev.duration += currentDuration;
      const mergedJobs = new Set<string>([
        ...(prev.sourceJobIds || (prev.jobId ? [prev.jobId] : [])),
        ...currentJobIds,
      ]);
      prev.sourceJobIds = mergedJobs.size ? Array.from(mergedJobs) : undefined;
      prev.preserveKeyOrder = true;
      currentKeys = [];
      currentDuration = 0;
      currentJobIds = new Set<string>();
      firstJobId = undefined;
      firstPartIndex = undefined;
      currentSessionKey = undefined;
      return;
    }
    pushCurrent();
  };

  for (const entry of entries) {
    if (
      currentKeys.length > 0 &&
      currentSessionKey &&
      entry.platformSessionKey &&
      currentSessionKey !== entry.platformSessionKey
    ) {
      absorbOrPushRemainder();
    }

    if (currentKeys.length === 0) {
      firstJobId = entry.jobId;
      firstPartIndex = entry.liveSessionPartIndex;
    }
    if (!currentSessionKey && entry.platformSessionKey) {
      currentSessionKey = entry.platformSessionKey;
    }
    if (entry.jobId) {
      currentJobIds.add(entry.jobId);
    }

    currentKeys.push(entry.key);
    currentDuration += entry.durationMs;

    if (currentDuration >= targetMs) {
      pushCurrent();
    }
  }

  if (flushRemainder && currentKeys.length) {
    absorbOrPushRemainder();
  }

  return chunks;
}

/**
 * Plans submission chunks for a single recording job using recorded segment
 * durations stored in `job.metadata.segmentDurationsMs`.
 */
export async function planSubmissionChunks(
  job: Pick<Job, 'id' | 'jobId' | 'metadata'>,
  keys: string[],
  targetMs: number,
  flushRemainder: boolean,
  options?: PlanSubmissionChunksOptions
): Promise<SubmissionChunk[]> {
  if (!keys.length) return [];

  const durations = videoDurationByMetadata(job.metadata);
  const orderedKeys = orderJobSegmentKeys(keys);
  const target = job.metadata?.videoSegmentTargetMs;
  const fallback =
    Number.isFinite(target) && target > 0 ? target : LEGACY_SEGMENT_DURATION_MS;

  const entries: OrderedSegmentEntry[] = orderedKeys.map(key => ({
    key,
    durationMs: durations.get(key) ?? fallback,
    jobId: (job as any).jobId,
  }));

  return planMultiJobSubmissionChunks(
    entries,
    targetMs,
    flushRemainder,
    options
  );
}
