import { TranscriptMessage } from '../interface/data';

export type TranscriptExportFormat = 'txt' | 'json' | 'jsonl' | 'srt' | 'vtt';

/**
 * Shared libass `force_style` for 16:9 game/stream videos (libass SRT PlayResY=288 -> 1080p scale 3.75x):
 * - `MarginV=47` -> ~176px from bottom on 1080p (`y ≈ 904px`), sitting snugly just above the LoL skill bar & buff row;
 * - `FontSize=15` -> ~56px crisp caption (+2 sizes larger than 13) with light translucent outline & subtle feather shadow;
 * - `WrapStyle=2` + `MarginL/R=28` keeps short cues centered on a single clean line.
 */
export const SUBTITLE_BURN_IN_FORCE_STYLE =
  'FontName=Noto Sans CJK SC,FontSize=15,Bold=1,PrimaryColour=&H00FFFFFF,OutlineColour=&H58000000,BackColour=&HB8000000,BorderStyle=1,Outline=0.5,Shadow=0.2,Alignment=2,MarginV=47,MarginL=28,MarginR=28,WrapStyle=2';

const CODE_FENCE_RE = /```[a-zA-Z0-9_-]*\s*([\s\S]*?)```/g;
const PRIVATE_USE_RE = /[\uE000-\uF8FF]/g;
const BRACKETED_NON_SPEECH_RE =
  /[（(【[](?:\s*(?:无语音(?:内容)?|无说话(?:内容)?|无人说话|没有(?:人)?说话|没有语音(?:内容)?|未检测到语音|静音|空白|无声|无音频|无内容|无台词|无对白|背景音乐|纯音乐|音乐|伴奏|音效|游戏音效|环境音|杂音|噪音|笑声|掌声|咳嗽|叹气|呼吸声|沉默|字幕[^\])）】]*|no\s*speech|silence|silent|music|bgm|applause|laughter)\s*)[）)】\]]/giu;

const WHOLE_SILENT_PLACEHOLDER_RE =
  /^(?:空字符串|空|无|无语音|无语音内容|无说话|无说话内容|无人说话|没有说话|没有语音|没有语音内容|未检测到语音|静音|空白|无声|无内容|无台词|无对白|音乐|背景音乐|纯音乐|游戏音效|音效|笑声|no\s*speech|silence|silent|none|null|n\/a|""|''|“”|‘’)+$/iu;

const HAS_MEANINGFUL_CHAR_RE = /[\p{L}\p{N}]/u;

/**
 * Cleans ASR / LLM transcription output and returns `''` whenever there is no genuine human/announcer speech.
 */
export function sanitizeSubtitleText(
  raw: string | null | undefined
): string {
  if (typeof raw !== 'string') return '';
  let text = raw
    .replace(CODE_FENCE_RE, '$1')
    .replace(PRIVATE_USE_RE, '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(BRACKETED_NON_SPEECH_RE, ' ')
    .replace(/\r?\n+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();

  if (!text) return '';

  // Strip wrapping empty or redundant quotes if the interior itself is a silent placeholder
  const unquoted = text.replace(/^[“"‘']+\s*|\s*[”"’']+$/g, '').trim();
  if (!unquoted || WHOLE_SILENT_PLACEHOLDER_RE.test(unquoted)) {
    return '';
  }
  if (WHOLE_SILENT_PLACEHOLDER_RE.test(text)) {
    return '';
  }
  if (!HAS_MEANINGFUL_CHAR_RE.test(unquoted)) {
    return '';
  }
  return text;
}

export interface TimedSubtitleCue {
  startMs: number;
  endMs: number;
  text: string;
}

/**
 * Estimates visual & spoken width in CJK-character equivalents:
 * - CJK / full-width char = 1.0 unit
 * - ASCII letter / digit = 0.52 unit
 * - Space / punctuation = 0.35 unit
 */
function measureCueUnits(text: string): number {
  let units = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code <= 0x7f) {
      if (/[A-Za-z0-9]/.test(ch)) units += 0.45;
      else units += 0.25;
    } else if (/[\p{P}\p{S}\s]/u.test(ch)) {
      units += 0.3;
    } else {
      units += 1.0;
    }
  }
  return units;
}

function cleanCueDisplayText(clause: string): string {
  // Trim leading punctuation/spaces and trailing weak clause punctuation (commas/periods/semicolons),
  // while preserving expressive '!' / '?' / '…' / '~'
  return clause
    .trim()
    .replace(/^[，,。、；;：:\s]+/u, '')
    .replace(/[，,。、；;：:\s]+$/u, '')
    .trim();
}

function splitLongClause(clause: string, maxUnits: number): string[] {
  const cleaned = cleanCueDisplayText(clause);
  if (!cleaned) return [];
  if (measureCueUnits(cleaned) <= maxUnits) return [cleaned];

  // 1. If ASCII spaces exist (e.g. English sentence), pack words within maxUnits
  if (/\s/.test(cleaned) && /[A-Za-z]/.test(cleaned)) {
    const words = cleaned.split(/\s+/).filter(Boolean);
    if (words.length > 1) {
      const packed: string[] = [];
      let cur = '';
      for (const w of words) {
        const candidate = cur ? `${cur} ${w}` : w;
        if (cur && measureCueUnits(candidate) > maxUnits) {
          packed.push(cur);
          cur = w;
        } else {
          cur = candidate;
        }
      }
      if (cur) packed.push(cur);
      if (packed.every(p => measureCueUnits(p) <= maxUnits * 1.2)) {
        return packed;
      }
    }
  }

  // 2. Split Chinese continuous speech at natural discourse particles / conjunctions near midpoint
  const chars = [...cleaned];
  const breakBeforeRe =
    /^(?:但是|然后|所以|因为|而且|不过|就是|其实|如果|要不|结果|还是|或者|还好|反正)/u;
  const breakAfterChar = new Set([
    '呀',
    '啊',
    '呢',
    '吧',
    '了',
    '的',
    '嘛',
    '哦',
    '噢',
    '吗',
    '不',
  ]);

  const targetPieces = Math.max(2, Math.ceil(measureCueUnits(cleaned) / maxUnits));
  const idealCharsPerPiece = Math.ceil(chars.length / targetPieces);

  const result: string[] = [];
  let cursor = 0;
  while (cursor < chars.length) {
    const remaining = chars.slice(cursor).join('');
    if (measureCueUnits(remaining) <= maxUnits) {
      const tail = cleanCueDisplayText(remaining);
      if (tail) result.push(tail);
      break;
    }

    const minCut = Math.min(chars.length - 2, cursor + Math.max(5, idealCharsPerPiece - 4));
    const maxCut = Math.min(chars.length - 2, cursor + Math.min(Math.round(maxUnits) + 1, idealCharsPerPiece + 4));
    const center = Math.min(chars.length - 2, cursor + idealCharsPerPiece);

    let bestCut = -1;
    let bestDist = Infinity;
    for (let idx = minCut; idx <= maxCut; idx++) {
      const tailStr = chars.slice(idx).join('');
      const prevChar = chars[idx - 1] ?? '';
      const isNaturalBreak =
        breakBeforeRe.test(tailStr) || breakAfterChar.has(prevChar);
      if (isNaturalBreak) {
        const dist = Math.abs(idx - center);
        if (dist < bestDist) {
          bestDist = dist;
          bestCut = idx;
        }
      }
    }

    const cutAt = bestCut > cursor ? bestCut : Math.max(cursor + 6, center);
    const piece = cleanCueDisplayText(chars.slice(cursor, cutAt).join(''));
    if (piece) result.push(piece);
    cursor = cutAt;
  }

  return result;
}

/**
 * Splits raw transcript segments into clean, short, non-overlapping single-line subtitle cues:
 * - Filters all silent / non-speech placeholders;
 * - Splits paragraphs by sentence & clause punctuation, merging tiny 1~3 char interjections
 *   with adjacent clauses when they fit comfortably (`<= maxUnits`), and splitting long run-on
 *   clauses so no wall of text ever floods the screen;
 * - Allocates `[startMs, endMs]` proportionally to each cue's spoken syllable + pause weight.
 */
export function splitSubtitleIntoTimedCues(
  segments: ReadonlyArray<{ startMs: number; endMs: number; text: string }>,
  options?: { maxUnitsPerCue?: number; maxCueDurationMs?: number }
): TimedSubtitleCue[] {
  const maxUnits = options?.maxUnitsPerCue ?? 14;
  const maxCueDurationMs = options?.maxCueDurationMs ?? 4_800;
  const cues: TimedSubtitleCue[] = [];

  for (const seg of segments) {
    const sanitized = sanitizeSubtitleText(seg.text);
    if (!sanitized) continue;
    const segStart = Math.max(0, Math.round(Number(seg.startMs) || 0));
    const segEnd = Math.max(segStart + 500, Math.round(Number(seg.endMs) || segStart + 1500));
    const totalDur = segEnd - segStart;

    // Fast path: already a single compact phrase within maxUnits
    if (
      measureCueUnits(sanitized) <= maxUnits &&
      !/[。！？!?；;][\s\S]+[\p{L}\p{N}]/u.test(sanitized)
    ) {
      // Only cap legacy >=8.5s whole-segment rows where a tiny 1-8 unit utterance sat across a full 10s/20s file
      const cappedEnd =
        totalDur >= 8_500 && measureCueUnits(sanitized) <= 10
          ? segStart +
            Math.max(
              1600,
              Math.min(
                maxCueDurationMs,
                Math.round(measureCueUnits(sanitized) * 340 + 1100)
              )
            )
          : segEnd;
      cues.push({
        startMs: segStart,
        endMs: Math.min(segEnd, cappedEnd),
        text: sanitized,
      });
      continue;
    }

    // Tokenize into primary clauses keeping terminal punctuation attached
    const rawClauses =
      sanitized.match(/[^。！？!?；;，,、…]+(?:[。！？!?；;，,、…]+|$)/gu) ?? [
        sanitized,
      ];

    // Merge tiny 1~3 unit lead-in interjections (e.g. "不，" or "对，") with next clause if combined <= maxUnits
    const mergedClauses: Array<{ text: string; pauseBonus: number }> = [];
    for (const rawC of rawClauses) {
      const pauseBonus = /[。！？!?；;…]$/.test(rawC.trim())
        ? 0.65
        : /[，,、]$/.test(rawC.trim())
        ? 0.3
        : 0.1;
      const pieces = splitLongClause(rawC, maxUnits);
      pieces.forEach((p, idx) => {
        if (!HAS_MEANINGFUL_CHAR_RE.test(p)) return;
        const pBonus = idx === pieces.length - 1 ? pauseBonus : 0.15;
        const prev = mergedClauses[mergedClauses.length - 1];
        if (
          prev &&
          measureCueUnits(prev.text) <= 3.2 &&
          prev.pauseBonus < 0.5 &&
          measureCueUnits(`${prev.text} ${p}`) <= maxUnits
        ) {
          prev.text = `${prev.text} ${p}`;
          prev.pauseBonus = pBonus;
        } else {
          mergedClauses.push({ text: p, pauseBonus: pBonus });
        }
      });
    }

    if (mergedClauses.length === 0) continue;
    if (mergedClauses.length === 1) {
      cues.push({
        startMs: segStart,
        endMs: Math.min(segEnd, segStart + Math.max(1200, maxCueDurationMs)),
        text: mergedClauses[0]!.text,
      });
      continue;
    }

    const weights = mergedClauses.map(
      c => Math.max(1.2, measureCueUnits(c.text)) + c.pauseBonus
    );
    const totalWeight = weights.reduce((acc, w) => acc + w, 0);

    // Cap overly stretched multi-second durations when a short sentence sat inside a legacy 10s segment
    const naturalTotalMs = Math.round(totalWeight * 290 + mergedClauses.length * 220);
    const effectiveTotalDur = Math.min(
      totalDur,
      Math.max(Math.min(totalDur, 1600), naturalTotalMs + 1200)
    );

    let cursorMs = segStart;
    for (let i = 0; i < mergedClauses.length; i++) {
      const isLast = i === mergedClauses.length - 1;
      const share = Math.round((weights[i]! / totalWeight) * effectiveTotalDur);
      const cueEnd = isLast
        ? segStart + effectiveTotalDur
        : Math.min(
            segEnd - (mergedClauses.length - 1 - i) * 300,
            cursorMs + Math.max(450, share)
          );
      if (cueEnd > cursorMs) {
        cues.push({
          startMs: cursorMs,
          endMs: Math.min(cueEnd, cursorMs + maxCueDurationMs),
          text: mergedClauses[i]!.text,
        });
        cursorMs = cueEnd;
      }
    }
  }

  // Ensure monotonic non-overlapping cues
  cues.sort((a, b) => a.startMs - b.startMs);
  for (let i = 0; i + 1 < cues.length; i++) {
    if (cues[i]!.endMs > cues[i + 1]!.startMs) {
      cues[i]!.endMs = Math.max(cues[i]!.startMs + 250, cues[i + 1]!.startMs);
    }
  }
  return cues.filter(c => c.endMs > c.startMs);
}

export function formatTranscriptMessages(
  messages: TranscriptMessage[],
  format: TranscriptExportFormat,
  durationMs = 0,
  offsetMs = 0
): string {
  const normalized = messages
    .map(message => ({
      ...message,
      text: sanitizeSubtitleText(message.text),
      timestamp: Math.max(0, message.timestamp - offsetMs),
    }))
    .filter(message => message.text.length > 0)
    .sort((left, right) => left.timestamp - right.timestamp);

  if (format === 'txt') {
    return normalized.length
      ? `${normalized.map(message => message.text.trim()).join('\n')}\n`
      : '';
  }
  if (format === 'json') {
    return `${JSON.stringify(normalized, null, 2)}\n`;
  }
  if (format === 'jsonl') {
    return normalized.length
      ? `${normalized.map(message => JSON.stringify(message)).join('\n')}\n`
      : '';
  }

  const effectiveTotalMs = durationMs ? Math.max(0, durationMs - offsetMs) : 0;
  const rawSegments = normalized.map((msg, idx) => ({
    startMs: msg.timestamp,
    endMs: getMessageEndMs(normalized, idx, effectiveTotalMs),
    text: msg.text,
  }));
  const cues = splitSubtitleIntoTimedCues(rawSegments);

  if (format === 'srt') {
    return cues
      .map((cue, index) =>
        [
          String(index + 1),
          `${formatTimestamp(cue.startMs, ',')} --> ${formatTimestamp(
            cue.endMs,
            ','
          )}`,
          cue.text,
          '',
        ].join('\n')
      )
      .join('\n');
  }
  if (format === 'vtt') {
    const body = cues
      .map(cue =>
        [
          `${formatTimestamp(cue.startMs, '.')} --> ${formatTimestamp(
            cue.endMs,
            '.'
          )}`,
          cue.text,
          '',
        ].join('\n')
      )
      .join('\n');
    return `WEBVTT\n\n${body}`;
  }

  throw new Error(`Unsupported transcript export format: ${format}`);
}

function getMessageEndMs(
  messages: TranscriptMessage[],
  index: number,
  durationMs: number
): number {
  const current = messages[index]!;
  const rawDuration = current.raw?.chunkDurationMs;
  const duration =
    typeof rawDuration === 'number' && Number.isFinite(rawDuration)
      ? rawDuration
      : 0;
  const next = messages[index + 1];
  if (duration > 0) {
    const naturalEnd = current.timestamp + duration;
    return next ? Math.min(naturalEnd, next.timestamp) : naturalEnd;
  }

  if (next) {
    return Math.max(current.timestamp + 500, next.timestamp);
  }
  return Math.max(
    current.timestamp + 500,
    durationMs || current.timestamp + 3000
  );
}

function formatTimestamp(ms: number, separator: ',' | '.'): string {
  const clamped = Math.max(0, Math.round(ms));
  const hours = Math.floor(clamped / 3_600_000);
  const minutes = Math.floor((clamped % 3_600_000) / 60_000);
  const seconds = Math.floor((clamped % 60_000) / 1000);
  const millis = clamped % 1000;
  return `${pad(hours)}:${pad(minutes)}:${pad(seconds)}${separator}${String(
    millis
  ).padStart(3, '0')}`;
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}
