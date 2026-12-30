import { spawn } from 'child_process';
import * as fs from 'fs/promises';
import * as path from 'path';
import { videoConcatList } from './video-segments';

export interface MediaProbeResult {
  status: 'ok' | 'corrupt' | 'probe_unavailable';
  hasVideo: boolean;
  hasAudio: boolean;
  videoCodec?: string;
  audioCodec?: string;
  width?: number;
  height?: number;
  sampleRate?: number;
  channels?: number;
  durationMs?: number;
  codecFingerprint?: string;
  error?: string;
}

export interface PacketGapCheckResult {
  maxVideoGapMs: number;
  packetCount: number;
  firstPtsMs?: number;
  lastPtsMs?: number;
}

const EBML_MAGIC = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);

/**
 * Checks whether a file starts with the 4-byte Matroska/WebM EBML signature.
 * Synthetic unit-test stubs (e.g. 5-byte ASCII 'video') return false.
 */
export async function hasMatroskaEbmlHeader(filePath: string): Promise<boolean> {
  let handle: fs.FileHandle | null = null;
  try {
    handle = await fs.open(filePath, 'r');
    const buf = Buffer.alloc(4);
    const { bytesRead } = await handle.read(buf, 0, 4, 0);
    return bytesRead === 4 && buf.equals(EBML_MAGIC);
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * Lightweight ffprobe stream & container inspection.
 * Intentionally runs OUTSIDE FFmpegService.withProcessSlot() so real-time
 * recording tail checks and merge verifications never deadlock behind batch transcodes.
 */
export async function probeMediaFile(
  filePath: string,
  timeoutMs = 8_000
): Promise<MediaProbeResult> {
  return new Promise(resolve => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;

    const child = spawn('ffprobe', [
      '-v',
      'error',
      '-show_entries',
      'stream=index,codec_type,codec_name,width,height,sample_rate,channels:format=duration',
      '-of',
      'json',
      filePath,
    ]);

    const finish = (result: MediaProbeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on('data', chunk => {
      stdout += chunk.toString();
    });
    child.stderr?.on('data', chunk => {
      stderr += chunk.toString();
    });

    child.on('error', err => {
      const code = (err as NodeJS.ErrnoException).code;
      finish({
        status: 'probe_unavailable',
        hasVideo: false,
        hasAudio: false,
        error: code ? `${code}: ${err.message}` : err.message,
      });
    });

    child.on('close', code => {
      if (timedOut) {
        finish({
          status: 'probe_unavailable',
          hasVideo: false,
          hasAudio: false,
          error: `ffprobe timed out after ${timeoutMs}ms`,
        });
        return;
      }

      let parsed: any = null;
      try {
        parsed = stdout.trim() ? JSON.parse(stdout) : null;
      } catch {
        parsed = null;
      }

      const streams: any[] = Array.isArray(parsed?.streams)
        ? parsed.streams
        : [];
      const videoStream = streams.find(s => s?.codec_type === 'video');
      const audioStream = streams.find(s => s?.codec_type === 'audio');
      const rawDurationSec = Number(parsed?.format?.duration);
      const durationMs =
        Number.isFinite(rawDurationSec) && rawDurationSec > 0
          ? Math.round(rawDurationSec * 1000)
          : undefined;

      if (code !== 0 || !videoStream || !videoStream.codec_name) {
        finish({
          status: 'corrupt',
          hasVideo: Boolean(videoStream),
          hasAudio: Boolean(audioStream),
          durationMs,
          error: stderr.trim() || `ffprobe exited with code ${code}`,
        });
        return;
      }

      const width = Number(videoStream.width) || undefined;
      const height = Number(videoStream.height) || undefined;
      const sampleRate = Number(audioStream?.sample_rate) || undefined;
      const channels = Number(audioStream?.channels) || undefined;
      const codecFingerprint = [
        videoStream.codec_name,
        width && height ? `${width}x${height}` : 'unknown-res',
        audioStream?.codec_name || 'no-audio',
        sampleRate || 0,
        channels || 0,
      ].join('|');

      finish({
        status: 'ok',
        hasVideo: true,
        hasAudio: Boolean(audioStream),
        videoCodec: String(videoStream.codec_name),
        audioCodec: audioStream?.codec_name
          ? String(audioStream.codec_name)
          : undefined,
        width,
        height,
        sampleRate,
        channels,
        durationMs,
        codecFingerprint,
      });
    });
  });
}

/**
 * Inspects video packet timestamps in O(1) streaming memory to detect internal
 * PTS/DTS holes and measure true video track span (preventing audio track duration
 * from masking truncated video on multi-hour VODs).
 */
export async function inspectVideoPacketGaps(
  filePath: string,
  timeoutMs = 15_000
): Promise<PacketGapCheckResult | null> {
  return new Promise(resolve => {
    let partial = '';
    let timedOut = false;
    let settled = false;
    let packetCount = 0;
    let firstPtsMs: number | undefined;
    let lastPtsMs: number | undefined;
    let prevMs: number | undefined;
    let maxGap = 0;

    const consumeLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line) return;
      const [ptsRaw, dtsRaw] = line.split(',');
      const ptsNum = Number(ptsRaw);
      const dtsNum = Number(dtsRaw);
      const sec = Number.isFinite(dtsNum) ? dtsNum : ptsNum;
      if (!Number.isFinite(sec)) return;
      const ms = Math.round(sec * 1000);
      packetCount += 1;
      if (firstPtsMs === undefined || ms < firstPtsMs) {
        firstPtsMs = ms;
      }
      if (lastPtsMs === undefined || ms > lastPtsMs) {
        lastPtsMs = ms;
      }
      if (prevMs !== undefined) {
        const delta = ms - prevMs;
        if (delta > maxGap) {
          maxGap = delta;
        }
      }
      prevMs = ms;
    };

    const child = spawn('ffprobe', [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'packet=pts_time,dts_time',
      '-of',
      'csv=p=0',
      filePath,
    ]);

    const finish = (res: PacketGapCheckResult | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on('data', chunk => {
      partial += chunk.toString();
      let nlIdx = partial.indexOf('\n');
      while (nlIdx !== -1) {
        consumeLine(partial.slice(0, nlIdx));
        partial = partial.slice(nlIdx + 1);
        nlIdx = partial.indexOf('\n');
      }
    });
    child.on('error', () => finish(null));
    child.on('close', code => {
      if (timedOut || code !== 0) {
        finish(null);
        return;
      }
      if (partial.trim()) {
        consumeLine(partial);
        partial = '';
      }
      if (packetCount === 0) {
        finish({ maxVideoGapMs: 0, packetCount: 0 });
        return;
      }
      finish({
        maxVideoGapMs: maxGap,
        packetCount,
        firstPtsMs,
        lastPtsMs,
      });
    });
  });
}

/**
 * Attempts a non-destructive remux salvage of a truncated/unfinalized Matroska
 * segment into a separate output path, then re-probes to confirm decodable video.
 */
export async function salvageCorruptMatroskaSegment(
  inputPath: string,
  salvagedOutputPath: string,
  timeoutMs = 15_000
): Promise<{ salvaged: boolean; probe?: MediaProbeResult }> {
  await fs.rm(salvagedOutputPath, { force: true }).catch(() => undefined);

  const remuxOk = await new Promise<boolean>(resolve => {
    let timedOut = false;
    let settled = false;
    const child = spawn('ffmpeg', [
      '-v',
      'error',
      '-err_detect',
      'ignore_err',
      '-fflags',
      '+genpts+discardcorrupt',
      '-i',
      inputPath,
      '-map',
      '0:v:0',
      '-map',
      '0:a:0?',
      '-c',
      'copy',
      '-avoid_negative_ts',
      'make_zero',
      '-y',
      salvagedOutputPath,
    ]);

    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }, timeoutMs);
    timer.unref?.();

    child.on('error', () => done(false));
    child.on('close', code => {
      done(!timedOut && code === 0);
    });
  });

  if (!remuxOk) {
    await fs.rm(salvagedOutputPath, { force: true }).catch(() => undefined);
    return { salvaged: false };
  }

  const stat = await fs.stat(salvagedOutputPath).catch(() => null);
  if (!stat || stat.size <= 0) {
    await fs.rm(salvagedOutputPath, { force: true }).catch(() => undefined);
    return { salvaged: false };
  }

  const probe = await probeMediaFile(salvagedOutputPath);
  const packetCheck =
    probe.status === 'ok'
      ? await inspectVideoPacketGaps(salvagedOutputPath)
      : null;
  const effectiveDurationMs =
    probe.durationMs ??
    (packetCheck &&
    packetCheck.lastPtsMs !== undefined &&
    packetCheck.firstPtsMs !== undefined
      ? Math.max(0, packetCheck.lastPtsMs - packetCheck.firstPtsMs)
      : 0);

  if (
    probe.status !== 'ok' ||
    !probe.hasVideo ||
    (packetCheck !== null && packetCheck.packetCount === 0) ||
    effectiveDurationMs < 200
  ) {
    await fs.rm(salvagedOutputPath, { force: true }).catch(() => undefined);
    return { salvaged: false };
  }

  return {
    salvaged: true,
    probe: {
      ...probe,
      durationMs: probe.durationMs || effectiveDurationMs,
    },
  };
}

/**
 * Capped coverage tolerance (BLOCKER-05 fix): never exceeds 3,000ms even on
 * multi-hour VODs, so a 5.45s silently dropped tail segment is always caught.
 */
export function computeMergeCoverageToleranceMs(
  expectedDurationMs: number
): number {
  if (!Number.isFinite(expectedDurationMs) || expectedDurationMs <= 0) {
    return 1000;
  }
  return Math.min(
    3000,
    Math.max(800, Math.round(expectedDurationMs * 0.002))
  );
}

export interface VerifiedMergeOptions {
  segments: string[];
  durationsMs?: (number | undefined)[];
  outputPath: string;
  /**
   * When false (default), an unrecoverable corrupt/empty input segment throws
   * `FFmpeg merge failed: ...` rather than silently excising content from the output.
   */
  allowQuarantineSkip?: boolean;
  withProcessSlot?: <T>(fn: () => Promise<T>) => Promise<T>;
  applyThreadCap?: (args: string[]) => string[];
  onWarn?: (msg: string, meta?: Record<string, unknown>) => void;
}

export interface VerifiedMergeResult {
  duration: number;
  fileSize: number;
  usedTranscodeFallback: boolean;
  quarantinedInputs: string[];
  missingDurationMs: number;
}

/**
 * Shared verified concat pipeline used across BilibiliSubmissionService,
 * VideoMergeService, and FFmpegService:
 * 1. Pre-validates input files (salvaging or isolating corrupt Matroska segments).
 * 2. Detects heterogeneous codec/resolution fingerprints across segments.
 * 3. Runs strict concat copy -> tolerant concat copy -> probes output video track &
 *    verifies output duration against frozen expected valid duration (<= 3s cap).
 * 4. On heterogeneous streams or silent concat truncation (e.g. 2c1c3120),
 *    normalizes each segment to uniform H.264/AAC MKV, concats, and RE-VERIFIES!
 */
export async function mergeAndVerifyVideoSegments(
  options: VerifiedMergeOptions
): Promise<VerifiedMergeResult> {
  const {
    segments,
    durationsMs = [],
    outputPath,
    allowQuarantineSkip = false,
    withProcessSlot = fn => fn(),
    applyThreadCap = args => args,
    onWarn,
  } = options;

  if (segments.length === 0) {
    throw new Error('No input segments provided for merge');
  }

  const workDir = path.dirname(outputPath);
  const tempArtifacts: string[] = [];
  const validSegments: string[] = [];
  const validDurationsMs: (number | undefined)[] = [];
  const validProbes: MediaProbeResult[] = [];
  const quarantinedInputs: string[] = [];
  let frozenRawExpectedMs = 0;
  let validExpectedMs = 0;
  let maxInputVideoGapMs = 2500;

  try {
    for (let i = 0; i < segments.length; i++) {
      const segPath = segments[i];
      const rawHint = durationsMs[i];
      const hintMs =
        typeof rawHint === 'number' && Number.isFinite(rawHint) && rawHint > 0
          ? rawHint
          : undefined;
      if (hintMs !== undefined) {
        frozenRawExpectedMs += hintMs;
      }

      const isRealMkv = await hasMatroskaEbmlHeader(segPath);
      if (!isRealMkv) {
        // Non-EBML file: check non-empty; probe to see if it's MP4/TS or corrupt
        const st = await fs.stat(segPath).catch(() => null);
        if (!st || st.size === 0) {
          if (!allowQuarantineSkip) {
            throw new Error(
              `FFmpeg merge failed: empty or missing input segment ${segPath}`
            );
          }
          quarantinedInputs.push(segPath);
          onWarn?.('Skipping empty segment before merge', { segPath });
          continue;
        }
      }

      const probe = await probeMediaFile(segPath);
      if (probe.status === 'probe_unavailable') {
        throw new Error(
          `FFmpeg merge failed: media probe unavailable/timed out on ${segPath} (${probe.error || 'probe_unavailable'})`
        );
      }

      if (probe.status === 'ok' && probe.hasVideo) {
        const segDur = hintMs ?? probe.durationMs;
        if (typeof segDur === 'number' && segDur > 13_500) {
          const inGap = await inspectVideoPacketGaps(segPath, 8_000);
          if (inGap && inGap.maxVideoGapMs > maxInputVideoGapMs) {
            maxInputVideoGapMs = inGap.maxVideoGapMs;
          }
        }
        validSegments.push(segPath);
        validDurationsMs.push(segDur);
        validProbes.push(probe);
        if (typeof segDur === 'number' && segDur > 0) {
          validExpectedMs += segDur;
          if (hintMs === undefined) {
            frozenRawExpectedMs += segDur;
          }
        }
        continue;
      }

      // Corrupt input detected: freeze original duration hint/probe before salvage so
      // salvage cannot silently lower the expected baseline in strict mode.
      if (hintMs === undefined && typeof probe.durationMs === 'number' && probe.durationMs > 0) {
        frozenRawExpectedMs += probe.durationMs;
      }

      const salvagedPath = path.join(
        workDir,
        `salvaged_${i}_${path.basename(segPath)}`
      );
      tempArtifacts.push(salvagedPath);
      const salvage = await salvageCorruptMatroskaSegment(
        segPath,
        salvagedPath
      );
      if (salvage.salvaged && salvage.probe) {
        const salvagedDur = salvage.probe.durationMs ?? hintMs;
        onWarn?.('Salvaged unfinalized video segment before merge', {
          segPath,
          salvagedDurationMs: salvagedDur,
        });
        validSegments.push(salvagedPath);
        validDurationsMs.push(salvagedDur);
        validProbes.push(salvage.probe);
        if (typeof salvagedDur === 'number' && salvagedDur > 0) {
          validExpectedMs += salvagedDur;
          if (hintMs === undefined && !(typeof probe.durationMs === 'number' && probe.durationMs > 0)) {
            frozenRawExpectedMs += salvagedDur;
          }
        }
      } else {
        if (!allowQuarantineSkip) {
          throw new Error(
            `FFmpeg merge failed: unrecoverable corrupt input segment ${segPath} (${probe.error || 'invalid_media'})`
          );
        }
        quarantinedInputs.push(segPath);
        onWarn?.('Quarantined unrecoverable corrupt video segment before merge', {
          segPath,
          probeError: probe.error,
        });
      }
    }

    if (validSegments.length === 0) {
      throw new Error(
        'All input video segments failed integrity validation before merge'
      );
    }
    if (!allowQuarantineSkip && validSegments.length !== segments.length) {
      throw new Error(
        `FFmpeg merge failed: expected ${segments.length} valid input segments, got ${validSegments.length}`
      );
    }

    // In strict mode (default), freeze the acceptance baseline to frozenRawExpectedMs
    // so no fallback path can ever downgrade the expected total duration.
    const acceptanceExpectedMs = !allowQuarantineSkip
      ? Math.max(frozenRawExpectedMs, validExpectedMs)
      : validExpectedMs;
    const packetInspectTimeoutMs = Math.min(
      60_000,
      Math.max(12_000, validSegments.length * 200)
    );

    const fingerprints = new Set(
      validProbes.map(p => p.codecFingerprint).filter(Boolean)
    );
    const hasHeterogeneousStreams = fingerprints.size > 1;

    const verifyOutput = async (candidatePath: string): Promise<{
      ok: boolean;
      durationMs: number;
      fileSize: number;
      reason?: string;
    }> => {
      const stats = await fs.stat(candidatePath).catch(() => null);
      if (!stats || stats.size <= 0) {
        return { ok: false, durationMs: 0, fileSize: 0, reason: 'empty_output' };
      }
      const outProbe = await probeMediaFile(candidatePath);
      if (outProbe.status !== 'ok' || !outProbe.hasVideo) {
        return {
          ok: false,
          durationMs: outProbe.durationMs ?? 0,
          fileSize: stats.size,
          reason: outProbe.error || 'missing_or_unverified_video_stream',
        };
      }

      // Always verify actual video packet coverage & internal video holes across the entire output
      // so neither audio duration nor intact endpoints with a missing middle hole can pass silently.
      const pkt = await inspectVideoPacketGaps(
        candidatePath,
        packetInspectTimeoutMs
      );
      if (!pkt) {
        return {
          ok: false,
          durationMs: 0,
          fileSize: stats.size,
          reason: 'video_packet_inspection_failed',
        };
      }
      if (pkt.packetCount === 0) {
        return {
          ok: false,
          durationMs: 0,
          fileSize: stats.size,
          reason: 'zero_video_packets',
        };
      }

      const toleranceMs = computeMergeCoverageToleranceMs(acceptanceExpectedMs);
      const allowedInternalGapMs = Math.max(
        3500,
        maxInputVideoGapMs + toleranceMs
      );
      if (pkt.maxVideoGapMs > allowedInternalGapMs) {
        return {
          ok: false,
          durationMs: 0,
          fileSize: stats.size,
          reason: `internal_video_gap_exceeded: maxGap=${pkt.maxVideoGapMs}ms > allowed=${allowedInternalGapMs}ms`,
        };
      }
      const containerMs = outProbe.durationMs ?? 0;
      const pktSpanMs =
        pkt.lastPtsMs !== undefined && pkt.firstPtsMs !== undefined
          ? Math.max(0, pkt.lastPtsMs - pkt.firstPtsMs) + 100
          : 0;
      const measuredMs =
        containerMs > 0 && containerMs - pktSpanMs <= toleranceMs
          ? containerMs
          : pktSpanMs;

      if (measuredMs <= 0) {
        return {
          ok: false,
          durationMs: 0,
          fileSize: stats.size,
          reason: 'zero_measured_video_duration',
        };
      }

      if (
        acceptanceExpectedMs > 0 &&
        (acceptanceExpectedMs - measuredMs > toleranceMs ||
          acceptanceExpectedMs - pktSpanMs > toleranceMs)
      ) {
        return {
          ok: false,
          durationMs: Math.min(measuredMs, pktSpanMs),
          fileSize: stats.size,
          reason: `coverage_shortfall: expected ${acceptanceExpectedMs}ms, container=${containerMs}ms, videoPacketSpan=${pktSpanMs}ms (tolerance ${toleranceMs}ms)`,
        };
      }

      return {
        ok: true,
        durationMs: measuredMs,
        fileSize: stats.size,
      };
    };

    const runConcatCopy = async (strict: boolean): Promise<void> => {
      const listFile = path.join(
        workDir,
        `concat_${strict ? 'strict' : 'tolerant'}_${Date.now()}.txt`
      );
      tempArtifacts.push(listFile);
      const useDurations = validDurationsMs.every(
        d => typeof d === 'number' && Number.isFinite(d) && d > 0
      )
        ? validDurationsMs
        : [];
      await fs.writeFile(
        listFile,
        videoConcatList(validSegments, useDurations)
      );

      await withProcessSlot(
        () =>
          new Promise<void>((resolve, reject) => {
            const args: string[] = [];
            if (strict) {
              args.push('-xerror');
            }
            args.push(
              '-fflags',
              strict ? '+genpts' : '+genpts+igndts',
              '-f',
              'concat',
              '-safe',
              '0',
              '-i',
              listFile,
              '-map',
              '0:v:0',
              '-map',
              '0:a:0?',
              '-c',
              'copy',
              '-avoid_negative_ts',
              'make_zero',
              '-y',
              outputPath
            );
            const child = spawn('ffmpeg', applyThreadCap(args));
            let stderr = '';
            child.stderr?.on('data', d => {
              stderr += d.toString();
            });
            child.on('error', reject);
            child.on('close', code => {
              if (code === 0) {
                resolve();
              } else {
                const err = new Error(
                  `FFmpeg concat copy failed with code ${code}: ${stderr}`
                ) as Error & { stderr?: string };
                err.stderr = stderr;
                reject(err);
              }
            });
          })
      );
    };

    let usedTranscodeFallback = false;

    if (!hasHeterogeneousStreams) {
      let copySucceeded = false;
      try {
        await runConcatCopy(true);
        copySucceeded = true;
      } catch (strictErr) {
        const stderr =
          (strictErr as Error & { stderr?: string })?.stderr || '';
        if (
          /Non-monotonic DTS|out of order|Error muxing a packet/i.test(stderr)
        ) {
          onWarn?.('Strict concat failed on DTS jitter, retrying tolerant copy', {
            outputPath,
          });
          await fs.rm(outputPath, { force: true }).catch(() => undefined);
          try {
            await runConcatCopy(false);
            copySucceeded = true;
          } catch {
            copySucceeded = false;
          }
        }
      }

      if (copySucceeded) {
        const check = await verifyOutput(outputPath);
        if (check.ok) {
          return {
            duration: check.durationMs,
            fileSize: check.fileSize,
            usedTranscodeFallback: false,
            quarantinedInputs,
            missingDurationMs: Math.max(
              0,
              frozenRawExpectedMs - check.durationMs
            ),
          };
        }
        onWarn?.(
          'Concat copy output failed coverage verification; falling back to normalized transcode',
          { outputPath, reason: check.reason }
        );
      }
    } else {
      onWarn?.(
        'Heterogeneous codec/resolution detected across segments; normalizing before concat',
        { fingerprints: Array.from(fingerprints) }
      );
    }

    // Normalized per-segment transcode fallback (handles H.264 + HEVC mix,
    // mid-stream resolution changes, and broken packet timestamps)
    usedTranscodeFallback = true;
    await fs.rm(outputPath, { force: true }).catch(() => undefined);
    const primaryWidth = validProbes.find(p => p.width)?.width || 1280;
    const primaryHeight = validProbes.find(p => p.height)?.height || 720;
    const evenW = primaryWidth % 2 === 0 ? primaryWidth : primaryWidth + 1;
    const evenH = primaryHeight % 2 === 0 ? primaryHeight : primaryHeight + 1;

    const normalizedFiles: string[] = [];
    const normalizedDurations: number[] = [];

    for (let i = 0; i < validSegments.length; i++) {
      const src = validSegments[i];
      const normPath = path.join(workDir, `norm_${i}_${Date.now()}.mkv`);
      tempArtifacts.push(normPath);

      const hasAudio = validProbes[i]?.hasAudio ?? true;
      await withProcessSlot(
        () =>
          new Promise<void>((resolve, reject) => {
            const vf = `scale=${evenW}:${evenH}:force_original_aspect_ratio=decrease,pad=${evenW}:${evenH}:(ow-iw)/2:(oh-ih)/2,setsar=1`;
            const args = hasAudio
              ? [
                  '-fflags',
                  '+genpts+discardcorrupt',
                  '-err_detect',
                  'ignore_err',
                  '-i',
                  src,
                  '-map',
                  '0:v:0',
                  '-map',
                  '0:a:0?',
                  '-vf',
                  vf,
                  '-c:v',
                  'libx264',
                  '-preset',
                  'veryfast',
                  '-crf',
                  '20',
                  '-pix_fmt',
                  'yuv420p',
                  '-c:a',
                  'aac',
                  '-ar',
                  '48000',
                  '-ac',
                  '2',
                  '-y',
                  normPath,
                ]
              : [
                  '-fflags',
                  '+genpts+discardcorrupt',
                  '-err_detect',
                  'ignore_err',
                  '-i',
                  src,
                  '-f',
                  'lavfi',
                  '-i',
                  'anullsrc=channel_layout=stereo:sample_rate=48000',
                  '-map',
                  '0:v:0',
                  '-map',
                  '1:a:0',
                  '-shortest',
                  '-vf',
                  vf,
                  '-c:v',
                  'libx264',
                  '-preset',
                  'veryfast',
                  '-crf',
                  '20',
                  '-pix_fmt',
                  'yuv420p',
                  '-c:a',
                  'aac',
                  '-ar',
                  '48000',
                  '-ac',
                  '2',
                  '-y',
                  normPath,
                ];
            const child = spawn('ffmpeg', applyThreadCap(args));
            let stderr = '';
            child.stderr?.on('data', d => {
              stderr += d.toString();
            });
            child.on('error', reject);
            child.on('close', code => {
              if (code === 0) resolve();
              else
                reject(
                  new Error(
                    `Normalized segment transcode failed (${code}): ${stderr}`
                  )
                );
            });
          })
      );

      const normProbe = await probeMediaFile(normPath);
      if (normProbe.status === 'ok' && normProbe.hasVideo) {
        normalizedFiles.push(normPath);
        if (normProbe.durationMs) {
          normalizedDurations.push(normProbe.durationMs);
        }
      } else {
        if (!allowQuarantineSkip) {
          throw new Error(
            `FFmpeg merge failed: normalized segment failed integrity probe ${src} (${normProbe.error || 'missing_video'})`
          );
        }
        quarantinedInputs.push(src);
      }
    }

    if (normalizedFiles.length === 0) {
      throw new Error('Normalized transcode produced zero valid segments');
    }
    if (!allowQuarantineSkip && normalizedFiles.length !== validSegments.length) {
      throw new Error(
        `FFmpeg merge failed: normalized segment count mismatch (${normalizedFiles.length}/${validSegments.length})`
      );
    }

    const normListFile = path.join(workDir, `concat_norm_${Date.now()}.txt`);
    tempArtifacts.push(normListFile);
    await fs.writeFile(
      normListFile,
      videoConcatList(
        normalizedFiles,
        normalizedDurations.length === normalizedFiles.length
          ? normalizedDurations
          : []
      )
    );

    await withProcessSlot(
      () =>
        new Promise<void>((resolve, reject) => {
          const args = [
            '-fflags',
            '+genpts',
            '-f',
            'concat',
            '-safe',
            '0',
            '-i',
            normListFile,
            '-c',
            'copy',
            '-avoid_negative_ts',
            'make_zero',
            '-y',
            outputPath,
          ];
          const child = spawn('ffmpeg', applyThreadCap(args));
          let stderr = '';
          child.stderr?.on('data', d => {
            stderr += d.toString();
          });
          child.on('error', reject);
          child.on('close', code => {
            if (code === 0) resolve();
            else
              reject(
                new Error(
                  `Normalized concat failed (${code}): ${stderr}`
                )
              );
          });
        })
    );

    // Mandatory post-fallback re-verification against the FROZEN pre-transcode baseline!
    const finalCheck = await verifyOutput(outputPath);
    if (!finalCheck.ok) {
      throw new Error(
        `Merged video failed post-fallback integrity verification: ${finalCheck.reason}`
      );
    }

    return {
      duration: finalCheck.durationMs,
      fileSize: finalCheck.fileSize,
      usedTranscodeFallback,
      quarantinedInputs,
      missingDurationMs: Math.max(
        0,
        frozenRawExpectedMs - finalCheck.durationMs
      ),
    };
  } finally {
    await Promise.all(
      tempArtifacts.map(p => fs.rm(p, { force: true }).catch(() => undefined))
    );
  }
}
