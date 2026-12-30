import { spawn } from 'child_process';
import * as fs from 'fs/promises';
import * as http from 'http';
import * as https from 'https';
import * as os from 'os';
import * as path from 'path';
import { TranscriptMessage, TranscriptType } from '../interface/data';
import { sanitizeSubtitleText } from '../utils/transcript-format';
import { FFmpegService } from './ffmpeg.service';

interface RunCommandResult {
  stdout: string;
  stderr: string;
}

interface MediaProbe {
  durationMs: number;
  sizeBytes: number;
  hasAudio: boolean;
}

interface AudioChunk {
  index: number;
  path: string;
  startMs: number;
  durationMs: number;
  sizeBytes: number;
}

interface FFProbeOutput {
  streams?: Array<{
    codec_type?: string;
    duration?: string;
  }>;
  format?: {
    duration?: string;
    size?: string;
  };
}

interface CompletionResponse {
  choices?: Array<{
    message?: {
      content?: unknown;
    };
  }>;
  code?: string;
  message?: string;
  request_id?: string;
}

export interface StreamerHelperAsrServiceOptions {
  id: string;
  outputDir?: string;
  language?: string;
  enableSpeakerDiarization?: boolean;
  enablePunctuation?: boolean;
  enableInterimResults?: boolean;
  chunkSeconds?: number;
  concurrency?: number;
}

export interface StreamerHelperAliyunOptions {
  apiKey: string;
  baseUrl?: string;
  model?: string;
  language?: string;
  enableItn?: boolean;
}

export interface StreamerHelperAsrResult {
  jobId: string;
  segmentId: string;
  messages: TranscriptMessage[];
  duration: number;
  wordCount: number;
  language: string;
}

export async function transcribeFileForStreamerHelper(
  inputPath: string,
  options: StreamerHelperAsrServiceOptions,
  aliyun: StreamerHelperAliyunOptions
): Promise<StreamerHelperAsrResult> {
  const source = await resolveInputPath(inputPath);
  const media = await probeMedia(source);
  if (!media.hasAudio) {
    throw new Error(`Input has no audio stream: ${inputPath}`);
  }

  const tempRoot = await createTempDir(options.outputDir);
  const chunkDir = path.join(tempRoot, 'audio');

  try {
    const chunks = await extractAudioChunks(source, {
      outputDir: chunkDir,
      chunkSeconds: options.chunkSeconds ?? 240,
      totalDurationMs: media.durationMs,
    });
    const language = options.language ?? aliyun.language ?? 'zh-CN';
    if (chunks.length === 0) {
      await fs.rm(tempRoot, { recursive: true, force: true });
      return {
        jobId: options.id,
        segmentId: path.basename(inputPath).replace(/\.[^/.]+$/, ''),
        messages: [],
        duration: media.durationMs,
        wordCount: 0,
        language: normalizeTranscriptLanguage(language),
      };
    }

    const client = new AliyunQwenAsrClient(aliyun);
    const concurrency = Math.max(1, options.concurrency ?? 1);

    const messages = await mapLimit(chunks, concurrency, async chunk =>
      client.transcribeChunk(chunk, {
        language,
        enableItn: aliyun.enableItn,
      })
    );
    const nonEmptyMessages = messages
      .map(m => ({ ...m, text: sanitizeSubtitleText(m.text) }))
      .filter(message => message.text.length > 0)
      .sort((left, right) => left.timestamp - right.timestamp);
    const text = nonEmptyMessages.map(message => message.text).join('\n');
    const durationMs = media.durationMs ||
      chunks.reduce(
        (max, chunk) => Math.max(max, chunk.startMs + chunk.durationMs),
        0
      );

    await fs.rm(tempRoot, { recursive: true, force: true });

    return {
      jobId: options.id,
      segmentId: path.basename(inputPath).replace(/\.[^/.]+$/, ''),
      messages: nonEmptyMessages,
      duration: durationMs,
      wordCount: countWords(text),
      language: normalizeTranscriptLanguage(language),
    };
  } catch (error) {
    await fs.rm(tempRoot, { recursive: true, force: true });
    throw error;
  }
}

class AliyunQwenAsrClient {
  readonly model: string;
  private readonly apiKey: string;
  private readonly baseUrl: string;

  constructor(options: StreamerHelperAliyunOptions) {
    if (!options.apiKey) {
      throw new Error('Missing Aliyun DashScope API key');
    }

    this.apiKey = options.apiKey;
    this.baseUrl =
      options.baseUrl || 'https://dashscope.aliyuncs.com/compatible-mode/v1';
    this.model = options.model || 'qwen3-asr-flash';
  }

  async transcribeChunk(
    chunk: AudioChunk,
    options: { language?: string; enableItn?: boolean } = {}
  ): Promise<TranscriptMessage> {
    const dataUri = await fileToDataUri(chunk.path);
    if (Buffer.byteLength(dataUri, 'utf8') > 10 * 1024 * 1024) {
      throw new Error(
        `Audio chunk ${chunk.path} exceeds qwen3-asr-flash Data URL limit. Reduce ASR chunk seconds.`
      );
    }

    const audioFormat = audioFormatFromExt(chunk.path);
    const endpoint = `${this.baseUrl.replace(/\/$/, '')}/chat/completions`;
    let usedModel = this.model;
    let response: CompletionResponse;

    try {
      response = await postJson<CompletionResponse>(
        endpoint,
        buildAsrChatPayload(this.model, dataUri, audioFormat, options),
        this.apiKey
      );
    } catch (primaryErr) {
      const msg =
        primaryErr instanceof Error ? primaryErr.message : String(primaryErr);
      // Private Aliyun MaaS compatible-mode gateways expose realtime-only `*-asr-flash`
      // IDs that return HTTP 400/404 on `/chat/completions`, while `qwen3-omni-flash`
      // supports non-thinking audio transcription over `/chat/completions`.
      if (!/omni/i.test(this.model) && /HTTP (400|404)\b/.test(msg)) {
        usedModel = 'qwen3-omni-flash';
        response = await postJson<CompletionResponse>(
          endpoint,
          buildAsrChatPayload(usedModel, dataUri, audioFormat, options),
          this.apiKey
        );
      } else {
        throw primaryErr;
      }
    }

    const rawText = extractContentText(response);
    const text = normalizeSilentPlaceholder(rawText);

    return {
      id: `asr-${String(chunk.index).padStart(5, '0')}`,
      timestamp: chunk.startMs,
      type: TranscriptType.FINAL,
      text,
      confidence: 1,
      language: normalizeTranscriptLanguage(options.language),
      raw: {
        provider: 'aliyun',
        model: usedModel,
        chunkIndex: chunk.index,
        chunkStartMs: chunk.startMs,
        chunkDurationMs: chunk.durationMs,
        sizeBytes: chunk.sizeBytes,
      },
    };
  }
}

const ASR_PCM_SAMPLE_RATE = 16_000;
const VAD_FRAME_MS = 20;
const VAD_FRAME_SAMPLES = (ASR_PCM_SAMPLE_RATE * VAD_FRAME_MS) / 1000; // 320 samples

/**
 * Extracts active speech windows `[startMs, durationMs]` from a 16kHz 16-bit mono PCM buffer:
 * - Pre-emphasizes 500-3500Hz human vocal formants over low-frequency game/ambient rumble;
 * - Uses adaptive local noise-floor + crest dynamic thresholding so both loud (-12dB) and
 *   quiet (-48dB) streamer microphones are detected without fixed-dB gain fragility;
 * - Splits continuous speech > 5.4s at the deepest local breath/energy valley (`2.4s..5.0s`)
 *   so every ASR chunk carries sub-second start/end precision.
 */
export function detectSpeechWindowsFromPcm16k(
  pcmBuf: Buffer,
  maxWindowFrames = 270 // 5.4s
): Array<{ startMs: number; durationMs: number }> {
  const totalSamples = Math.floor(pcmBuf.length / 2);
  const numFrames = Math.floor(totalSamples / VAD_FRAME_SAMPLES);
  if (numFrames < 5) return [];

  const frameDb = new Float32Array(numFrames);
  const fullDb = new Float32Array(numFrames);
  let maxFullDb = -100;

  for (let f = 0; f < numFrames; f++) {
    let sumPre = 0;
    let sumFull = 0;
    const base = f * VAD_FRAME_SAMPLES;
    let prev = base > 0 ? pcmBuf.readInt16LE((base - 1) * 2) / 32768 : 0;
    for (let i = 0; i < VAD_FRAME_SAMPLES; i++) {
      const cur = pcmBuf.readInt16LE((base + i) * 2) / 32768;
      const pre = cur - 0.92 * prev;
      prev = cur;
      sumPre += pre * pre;
      sumFull += cur * cur;
    }
    frameDb[f] = 10 * Math.log10(Math.max(1e-10, sumPre / VAD_FRAME_SAMPLES));
    const fDb = 10 * Math.log10(Math.max(1e-10, sumFull / VAD_FRAME_SAMPLES));
    fullDb[f] = fDb;
    if (fDb > maxFullDb) maxFullDb = fDb;
  }

  const sorted = Float32Array.from(frameDb).sort();
  const rawFloorDb = sorted[Math.floor(numFrames * 0.08)]!;
  const p95Db = sorted[Math.floor(numFrames * 0.95)]!;

  // Pure digital mute or completely flat low-level ambient hiss without vocal modulation
  if (maxFullDb < -56 || (p95Db - rawFloorDb < 3.5 && maxFullDb < -46)) {
    return [];
  }

  // Cap floorDb at -42 dB so 100%-occupancy non-stop loud speech never raises floorDb into speech level!
  const floorDb = Math.min(rawFloorDb, -42.0);
  const thresh = Math.max(floorDb + 5.0, p95Db - 13.5);
  const active = new Uint8Array(numFrames);
  for (let f = 0; f < numFrames; f++) {
    const prev = frameDb[Math.max(0, f - 1)]!;
    const next = frameDb[Math.min(numFrames - 1, f + 1)]!;
    const smoothed = (prev + frameDb[f]! + next) / 3;
    if (smoothed >= thresh && smoothed >= -57.5) {
      active[f] = 1;
    }
  }

  // Merge pauses <= 16 frames (320ms) and require >= 11 frames (220ms) of speech energy
  const paddedSpans: Array<[number, number]> = [];
  let idx = 0;
  while (idx < numFrames) {
    if (!active[idx]) {
      idx++;
      continue;
    }
    const st = idx;
    let en = idx;
    while (idx < numFrames) {
      if (active[idx]) {
        en = idx + 1;
        idx++;
      } else {
        let bridge = -1;
        for (let k = 1; k <= 16 && idx + k < numFrames; k++) {
          if (active[idx + k]) {
            bridge = idx + k;
            break;
          }
        }
        if (bridge >= 0) idx = bridge;
        else break;
      }
    }
    if (en - st >= 11) {
      paddedSpans.push([
        Math.max(0, st - 7), // 140ms pre-roll
        Math.min(numFrames, en + 9), // 180ms post-roll
      ]);
    }
  }

  if (paddedSpans.length === 0) return [];

  const merged: Array<[number, number]> = [];
  for (const sp of paddedSpans) {
    const last = merged[merged.length - 1];
    if (last && sp[0] <= last[1] + 4) {
      last[1] = Math.max(last[1], sp[1]);
    } else {
      merged.push([sp[0], sp[1]]);
    }
  }

  // Split any continuous utterance > maxWindowFrames (~5.4s) at its deepest breath valley
  const finalWindows: Array<{ startMs: number; durationMs: number }> = [];
  const queue = [...merged];
  while (queue.length > 0) {
    const [s, e] = queue.shift()!;
    if (e - s <= maxWindowFrames) {
      const startMs = s * VAD_FRAME_MS;
      const durationMs = Math.max(VAD_FRAME_MS, (e - s) * VAD_FRAME_MS);
      finalWindows.push({ startMs, durationMs });
      continue;
    }
    const searchStart = s + 120; // >= 2.4s
    const searchEnd = Math.min(e - 85, s + 250); // <= 5.0s, leaving >= 1.7s tail
    let minF = Math.round((searchStart + searchEnd) / 2);
    let minVal = Infinity;
    for (let k = searchStart; k <= searchEnd; k++) {
      const localE =
        frameDb[Math.max(0, k - 1)]! +
        frameDb[k]! +
        frameDb[Math.min(numFrames - 1, k + 1)]!;
      if (localE < minVal) {
        minVal = localE;
        minF = k;
      }
    }
    finalWindows.push({
      startMs: s * VAD_FRAME_MS,
      durationMs: (minF - s) * VAD_FRAME_MS,
    });
    queue.unshift([minF, e]);
  }

  return finalWindows;
}

function buildMono16kWavBuffer(pcmSlice: Buffer): Buffer {
  const header = Buffer.alloc(44);
  const dataLen = pcmSlice.length;
  const byteRate = ASR_PCM_SAMPLE_RATE * 2;
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + dataLen, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16); // PCM fmt chunk size
  header.writeUInt16LE(1, 20); // AudioFormat = 1 (PCM)
  header.writeUInt16LE(1, 22); // NumChannels = 1
  header.writeUInt32LE(ASR_PCM_SAMPLE_RATE, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(2, 32); // BlockAlign = 2
  header.writeUInt16LE(16, 34); // BitsPerSample = 16
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(dataLen, 40);
  return Buffer.concat([header, pcmSlice]);
}

function decodePcm16kWindow(
  input: string,
  startSec: number,
  durationSec: number
): Promise<Buffer> {
  return FFmpegService.withProcessSlot(
    () =>
      new Promise<Buffer>((resolve, reject) => {
        const args = [
          '-hide_banner',
          '-loglevel',
          'error',
          ...(startSec > 0 ? ['-ss', startSec.toFixed(3)] : []),
          '-i',
          input,
          '-t',
          durationSec.toFixed(3),
          '-map',
          '0:a:0',
          '-vn',
          '-ac',
          '1',
          '-ar',
          String(ASR_PCM_SAMPLE_RATE),
          '-f',
          's16le',
          'pipe:1',
        ];
        const child = spawn('ffmpeg', FFmpegService.applyThreadCapToArgs(args), {
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        const outChunks: Buffer[] = [];
        let stderr = '';
        child.stdout?.on('data', d => outChunks.push(d));
        child.stderr?.on('data', d => {
          stderr = (stderr + d.toString()).slice(-400);
        });
        child.on('error', reject);
        child.on('close', code => {
          if (code === 0) resolve(Buffer.concat(outChunks));
          else
            reject(
              new Error(`ffmpeg PCM decode exited with code ${code}: ${stderr}`)
            );
        });
      })
  );
}

async function extractAudioChunks(
  input: string,
  options: {
    outputDir: string;
    chunkSeconds: number;
    totalDurationMs?: number;
  }
): Promise<AudioChunk[]> {
  await fs.mkdir(options.outputDir, { recursive: true });
  const totalSec = Math.max(1, (options.totalDurationMs || 60_000) / 1000);
  const blockSec = 60;
  const maxWindowFrames = Math.max(
    125, // >= 2.5s
    Math.min(
      300, // <= 6.0s
      Math.round(((options.chunkSeconds > 0 ? Math.min(options.chunkSeconds, 5.4) : 5.4) * 1000) / VAD_FRAME_MS)
    )
  );

  const chunks: AudioChunk[] = [];
  for (let offsetSec = 0; offsetSec < totalSec; offsetSec += blockSec) {
    const spanSec = Math.min(blockSec, totalSec - offsetSec + 0.5);
    const pcm = await decodePcm16kWindow(input, offsetSec, spanSec);
    if (pcm.length < VAD_FRAME_SAMPLES * 2 * 5) continue;

    const windows = detectSpeechWindowsFromPcm16k(pcm, maxWindowFrames);
    const baseMs = Math.round(offsetSec * 1000);
    for (const win of windows) {
      const startByte =
        Math.floor((win.startMs * ASR_PCM_SAMPLE_RATE) / 1000) * 2;
      const byteLen =
        Math.floor((win.durationMs * ASR_PCM_SAMPLE_RATE) / 1000) * 2;
      const safeStart = Math.max(0, Math.min(pcm.length, startByte));
      const safeEnd = Math.max(
        safeStart,
        Math.min(pcm.length, safeStart + byteLen)
      );
      if (safeEnd - safeStart < VAD_FRAME_SAMPLES * 2 * 5) continue;

      const wavBuf = buildMono16kWavBuffer(pcm.subarray(safeStart, safeEnd));
      const idx = chunks.length;
      const filePath = path.join(
        options.outputDir,
        `chunk_${String(idx).padStart(5, '0')}.wav`
      );
      await fs.writeFile(filePath, wavBuf);
      chunks.push({
        index: idx,
        path: filePath,
        startMs: baseMs + win.startMs,
        durationMs: Math.round(
          ((safeEnd - safeStart) / 2 / ASR_PCM_SAMPLE_RATE) * 1000
        ),
        sizeBytes: wavBuf.length,
      });
    }
  }

  return chunks;
}

async function probeMedia(input: string): Promise<MediaProbe> {
  const { stdout } = await FFmpegService.withProcessSlot(() =>
    runCommand('ffprobe', [
      '-v',
      'error',
      '-print_format',
      'json',
      '-show_format',
      '-show_streams',
      input,
    ])
  );

  const data = JSON.parse(stdout) as FFProbeOutput;
  const streams = data.streams || [];
  return {
    durationMs: secondsToMs(data.format?.duration),
    sizeBytes: Number(data.format?.size || 0),
    hasAudio: streams.some(stream => stream.codec_type === 'audio'),
  };
}

async function resolveInputPath(input: string): Promise<string> {
  const direct = path.resolve(input);
  try {
    await fs.access(direct);
    return direct;
  } catch {
    throw new Error(`Input path does not exist: ${input}`);
  }
}

async function createTempDir(parent?: string): Promise<string> {
  if (parent) {
    await fs.mkdir(parent, { recursive: true });
    return await fs.mkdtemp(path.join(parent, 'asr-'));
  }
  return await fs.mkdtemp(path.join(os.tmpdir(), 'asr-'));
}

function runCommand(
  command: string,
  args: string[],
  options: { cwd?: string; maxBufferBytes?: number } = {}
): Promise<RunCommandResult> {
  const maxBufferBytes = options.maxBufferBytes ?? 2_000_000;

  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;

    const pushLimited = (chunks: Buffer[], chunk: Buffer, current: number) => {
      if (current < maxBufferBytes) {
        chunks.push(chunk);
      }
      return current + chunk.length;
    };

    child.stdout?.on('data', chunk => {
      stdoutBytes = pushLimited(stdoutChunks, chunk, stdoutBytes);
    });
    child.stderr?.on('data', chunk => {
      stderrBytes = pushLimited(stderrChunks, chunk, stderrBytes);
    });
    child.on('error', reject);
    child.on('close', code => {
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      if (code === 0) {
        resolve({ stdout, stderr });
        return;
      }

      reject(
        new Error(
          `${command} exited with code ${code}${stderr ? `: ${stderr}` : ''}`
        )
      );
    });
  });
}

async function fileToDataUri(filePath: string): Promise<string> {
  const bytes = await fs.readFile(filePath);
  return `data:${audioMimeFromExt(filePath)};base64,${bytes.toString(
    'base64'
  )}`;
}

function audioFormatFromExt(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.wav') return 'wav';
  if (ext === '.m4a' || ext === '.mp4') return 'mp4';
  if (ext === '.ogg' || ext === '.opus') return 'ogg';
  return 'mp3';
}

function buildAsrChatPayload(
  modelName: string,
  dataUri: string,
  audioFormat: string,
  options: { language?: string; enableItn?: boolean }
): Record<string, unknown> {
  if (/omni/i.test(modelName)) {
    return {
      model: modelName,
      enable_thinking: false,
      stream: false,
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'input_audio',
              input_audio: {
                data: dataUri,
                format: audioFormat,
              },
            },
            {
              type: 'text',
              text: '请直接逐字输出这段音频中的说话内容，不要输出任何解释或前缀；如果没有人说话，输出空字符串。',
            },
          ],
        },
      ],
    };
  }

  const payload: Record<string, unknown> = {
    model: modelName,
    messages: [
      {
        role: 'user',
        content: [
          {
            type: 'input_audio',
            input_audio: {
              data: dataUri,
            },
          },
        ],
      },
    ],
    stream: false,
    asr_options: {
      enable_itn: options.enableItn ?? true,
    },
  };
  const asrOptions = payload.asr_options as Record<string, unknown>;
  if (options.language) {
    asrOptions.language = normalizeAliyunLanguage(options.language);
  }
  return payload;
}

function normalizeSilentPlaceholder(text: string): string {
  return sanitizeSubtitleText(text);
}

function audioMimeFromExt(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.wav') {
    return 'audio/wav';
  }
  if (ext === '.m4a' || ext === '.mp4') {
    return 'audio/mp4';
  }
  if (ext === '.ogg' || ext === '.opus') {
    return 'audio/ogg';
  }
  return 'audio/mpeg';
}

function extractContentText(response: CompletionResponse): string {
  const content = response.choices?.[0]?.message?.content;
  if (typeof content === 'string') {
    return content.trim();
  }

  if (Array.isArray(content)) {
    return content
      .map(item => {
        if (typeof item === 'string') {
          return item;
        }
        if (item && typeof item === 'object') {
          const record = item as Record<string, unknown>;
          if (typeof record.text === 'string') {
            return record.text;
          }
          if (typeof record.content === 'string') {
            return record.content;
          }
        }
        return '';
      })
      .join('')
      .trim();
  }

  if (response.code || response.message) {
    throw new Error(
      `Aliyun ASR returned no transcript: ${response.code || ''} ${
        response.message || ''
      } request_id=${response.request_id || ''}`.trim()
    );
  }

  throw new Error('Aliyun ASR returned an unexpected response shape');
}

function postJson<T>(
  urlString: string,
  payload: unknown,
  apiKey: string
): Promise<T> {
  const url = new URL(urlString);
  const body = JSON.stringify(payload);
  const transport = url.protocol === 'http:' ? http : https;

  return new Promise((resolve, reject) => {
    const request = transport.request(
      {
        method: 'POST',
        hostname: url.hostname,
        port: url.port || undefined,
        path: `${url.pathname}${url.search}`,
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
        },
        timeout: 120_000,
      },
      response => {
        let data = '';
        response.setEncoding('utf8');
        response.on('data', chunk => {
          data += chunk;
        });
        response.on('end', () => {
          let parsed: unknown;
          try {
            parsed = JSON.parse(data);
          } catch {
            parsed = { message: data };
          }

          if (
            response.statusCode &&
            response.statusCode >= 200 &&
            response.statusCode < 300
          ) {
            resolve(parsed as T);
            return;
          }

          const record =
            parsed && typeof parsed === 'object'
              ? (parsed as Record<string, unknown>)
              : {};
          reject(
            new Error(
              `Aliyun ASR HTTP ${response.statusCode}: ${record.code || ''} ${
                record.message || data
              }`.trim()
            )
          );
        });
      }
    );

    request.on('timeout', () => {
      request.destroy(new Error('Aliyun ASR request timed out'));
    });
    request.on('error', reject);
    request.write(body);
    request.end();
  });
}

async function mapLimit<T, R>(
  items: T[],
  limit: number,
  mapper: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  async function worker(): Promise<void> {
    while (nextIndex < items.length) {
      const current = nextIndex;
      nextIndex += 1;
      results[current] = await mapper(items[current], current);
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, () => worker())
  );
  return results;
}

function countWords(text: string): number {
  const latinTokens = text.match(/[A-Za-z0-9]+(?:[-'][A-Za-z0-9]+)*/g) || [];
  const cjkChars = text.match(/[\u3400-\u9fff]/g) || [];
  return latinTokens.length + cjkChars.length;
}

function secondsToMs(value?: string): number {
  if (!value) {
    return 0;
  }
  const seconds = Number(value);
  if (!Number.isFinite(seconds)) {
    return 0;
  }
  return Math.round(seconds * 1000);
}

function normalizeAliyunLanguage(language: string): string {
  const value = language.toLowerCase();
  if (value === 'zh-cn' || value === 'zh') {
    return 'zh';
  }
  if (value === 'zh-yue' || value === 'yue') {
    return 'yue';
  }
  if (value.startsWith('en')) {
    return 'en';
  }
  if (value.startsWith('ja')) {
    return 'ja';
  }
  return value;
}

function normalizeTranscriptLanguage(language?: string): string {
  if (!language) {
    return 'zh-CN';
  }
  const value = language.toLowerCase();
  if (value === 'zh' || value === 'zh-cn') {
    return 'zh-CN';
  }
  if (value === 'yue' || value === 'zh-yue') {
    return 'zh-yue';
  }
  if (value === 'en') {
    return 'en-US';
  }
  if (value === 'ja') {
    return 'ja-JP';
  }
  return language;
}
