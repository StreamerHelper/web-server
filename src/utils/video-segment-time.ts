const VIDEO_SEGMENT_FILENAME_PATTERN =
  /segment_(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})(?:_[A-Za-z0-9_-]+)?\.mkv$/;
const GENERATION_SEGMENT_FILENAME_PATTERN =
  /^segment_g(\d+)_(\d+)\.mkv$/;

export const VIDEO_SEGMENT_TIME_ZONE = 'UTC';
export const DEFAULT_APPLICATION_TIME_ZONE = 'Asia/Shanghai';

export function isGenerationSegmentFilename(value?: string): boolean {
  if (!value) return false;
  const base = value.split('/').pop() || value;
  return GENERATION_SEGMENT_FILENAME_PATTERN.test(base);
}

export function formatUtcCanonicalSegmentFilename(
  wallClockMs: number,
  segmentIndex: number
): string {
  const safeMs = Number.isFinite(wallClockMs) && wallClockMs > 0
    ? Math.floor(wallClockMs)
    : Date.now();
  const d = new Date(safeMs);
  const pad2 = (n: number) => String(n).padStart(2, '0');
  const y = d.getUTCFullYear();
  const m = pad2(d.getUTCMonth() + 1);
  const day = pad2(d.getUTCDate());
  const hh = pad2(d.getUTCHours());
  const mm = pad2(d.getUTCMinutes());
  const ss = pad2(d.getUTCSeconds());
  const seq = String(Math.max(0, Math.floor(segmentIndex))).padStart(6, '0');
  return `segment_${y}${m}${day}_${hh}${mm}${ss}_${seq}.mkv`;
}

/**
 * Video segment filenames are a storage contract: their calendar fields are
 * always UTC, regardless of the host or application display timezone.
 */
export function parseVideoSegmentDate(value?: string): Date | undefined {
  const match = value?.match(VIDEO_SEGMENT_FILENAME_PATTERN);
  if (!match) {
    return undefined;
  }

  const [
    ,
    yearValue,
    monthValue,
    dayValue,
    hourValue,
    minuteValue,
    secondValue,
  ] = match;
  const year = Number(yearValue);
  const month = Number(monthValue) - 1;
  const day = Number(dayValue);
  const hour = Number(hourValue);
  const minute = Number(minuteValue);
  const second = Number(secondValue);
  const date = new Date(Date.UTC(year, month, day, hour, minute, second));

  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month ||
    date.getUTCDate() !== day ||
    date.getUTCHours() !== hour ||
    date.getUTCMinutes() !== minute ||
    date.getUTCSeconds() !== second
  ) {
    return undefined;
  }

  return date;
}

export function parseVideoSegmentTimestamp(value?: string): number | null {
  return parseVideoSegmentDate(value)?.getTime() ?? null;
}

export function getApplicationTimeZone(): string {
  return process.env.TZ?.trim() || DEFAULT_APPLICATION_TIME_ZONE;
}

export function formatDateTimeInTimeZone(
  date: Date,
  timeZone = getApplicationTimeZone()
): string {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const parts = new Map(
    formatter
      .formatToParts(date)
      .filter(part => part.type !== 'literal')
      .map(part => [part.type, part.value])
  );

  return `${parts.get('year')}-${parts.get('month')}-${parts.get(
    'day'
  )} ${parts.get('hour')}:${parts.get('minute')}`;
}
