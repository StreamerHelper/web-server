import { ILogger, Inject, Logger, Provide, Scope, ScopeEnum } from '@midwayjs/core';
import { execFile } from 'child_process';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import type { CoverLayoutConfig, CoverSettings } from '../interface';
import { FFmpegService } from './ffmpeg.service';
import { StorageService } from './storage.service';

const execFileAsync = promisify(execFile);

const COVER_WIDTH = 1280;
const COVER_HEIGHT = 720;

export interface GenerateCoverOptions {
  coverConfig?: CoverSettings | null;
  frameLocalPath?: string | null;
  customCoverS3Key?: string | null;
  titleText?: string | null;
  eyebrowText?: string | null;
  outputLocalPath: string;
}

function escapeAssText(raw: string): string {
  return raw
    .replace(/\\/g, '\\\\')
    .replace(/\{/g, '\\{')
    .replace(/\}/g, '\\}')
    .replace(/\r?\n/g, '\\N');
}

function escapeFilterPath(filePath: string): string {
  return filePath
    .replace(/\\/g, '\\\\')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'");
}

function formatCoverTitleLines(rawTitle: string): string[] {
  const cleaned = rawTitle
    .replace(/^【[^】]{1,18}】\s*/, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return [];

  if (cleaned.includes('\n')) {
    return cleaned
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean)
      .slice(0, 2);
  }

  const maxLineChars = 13;
  if (cleaned.length <= maxLineChars) {
    return [cleaned];
  }

  const midpoint = Math.ceil(cleaned.length / 2);
  let splitIdx = -1;
  let bestDist = Infinity;
  for (let i = 4; i < cleaned.length - 3; i++) {
    const ch = cleaned[i];
    if (/[ ，,！!？?：:·|/、]/.test(ch)) {
      const dist = Math.abs(i - midpoint);
      if (dist < bestDist) {
        bestDist = dist;
        splitIdx = i + 1;
      }
    }
  }
  if (splitIdx === -1) {
    splitIdx = Math.min(maxLineChars, midpoint);
  }

  const line1 = cleaned.slice(0, splitIdx).trim().slice(0, 15);
  const line2 = cleaned.slice(splitIdx).trim().slice(0, 15);
  return [line1, line2].filter(Boolean);
}

/**
 * Pure-VOD Cover Composer:
 * Supports custom uploaded background or extracted video frame with optional bold Chinese title overlay.
 */
@Provide()
@Scope(ScopeEnum.Singleton)
export class CoverGeneratorService {
  @Logger()
  private logger: ILogger;

  @Inject()
  storageService: StorageService;

  async generateCover(options: GenerateCoverOptions): Promise<boolean> {
    const cfg: CoverSettings = options.coverConfig || {
      mode: 'custom_upload',
      titleOverlayEnabled: false,
      textColor: 'gold',
    };

    const mode = cfg.mode === 'video_frame_title' ? 'video_frame_title' : 'custom_upload';
    const titleOverlayEnabled = Boolean(cfg.titleOverlayEnabled);
    const titleLines = titleOverlayEnabled
      ? formatCoverTitleLines(options.titleText || '')
      : [];
    const eyebrow = titleOverlayEnabled
      ? (options.eyebrowText || '').trim().slice(0, 36)
      : '';

    const workDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'sh-cover-compose-')
    );
    try {
      let bgLocalPath: string | null = null;
      if (mode === 'custom_upload' && options.customCoverS3Key) {
        bgLocalPath = await this.downloadS3ToFile(
          options.customCoverS3Key,
          path.join(workDir, 'custom_bg.img')
        );
      }
      if (!bgLocalPath && options.frameLocalPath) {
        bgLocalPath = options.frameLocalPath;
      }
      if (!bgLocalPath && options.customCoverS3Key) {
        bgLocalPath = await this.downloadS3ToFile(
          options.customCoverS3Key,
          path.join(workDir, 'fallback_bg.img')
        );
      }
      if (!bgLocalPath) {
        return false;
      }

      if (mode === 'custom_upload' && !titleOverlayEnabled) {
        await this.runFfmpeg([
          '-y',
          '-i',
          bgLocalPath,
          '-vf',
          `scale=${COVER_WIDTH}:${COVER_HEIGHT}:force_original_aspect_ratio=increase,crop=${COVER_WIDTH}:${COVER_HEIGHT}`,
          '-frames:v',
          '1',
          '-q:v',
          '2',
          options.outputLocalPath,
        ]);
        return true;
      }

      const layout = this.resolveLayout(cfg.layout);
      let assPath: string | null = null;
      if (titleOverlayEnabled && (titleLines.length > 0 || eyebrow)) {
        assPath = path.join(workDir, 'title.ass');
        await fs.writeFile(
          assPath,
          this.buildCoverAss({
            eyebrow,
            titleLines,
            textColor: cfg.textColor || 'gold',
            layout,
          }),
          'utf8'
        );
      }

      const bgEffects = titleOverlayEnabled
        ? ',eq=brightness=-0.08:contrast=1.05:saturation=1.04'
        : '';
      const filterSteps: string[] = [
        `[0:v]scale=${COVER_WIDTH}:${COVER_HEIGHT}:force_original_aspect_ratio=increase,crop=${COVER_WIDTH}:${COVER_HEIGHT}${bgEffects}[bg0]`,
      ];
      let currentLabel = 'bg0';
      if (assPath) {
        filterSteps.push(
          `[${currentLabel}]ass='${escapeFilterPath(assPath)}'[outv]`
        );
        currentLabel = 'outv';
      }

      await this.runFfmpeg([
        '-y',
        '-i',
        bgLocalPath,
        '-filter_complex',
        filterSteps.join(';'),
        '-map',
        `[${currentLabel}]`,
        '-frames:v',
        '1',
        '-q:v',
        '2',
        options.outputLocalPath,
      ]);

      return true;
    } catch (error) {
      this.logger?.warn('Cover composition failed, falling back to base cover', {
        mode,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    } finally {
      await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  private resolveLayout(
    raw: CoverLayoutConfig | undefined
  ): Required<CoverLayoutConfig> {
    const clamp = (v: unknown, min: number, max: number, fallback: number) => {
      const n = Number(v);
      return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
    };
    return {
      titleCenterX: clamp(raw?.titleCenterX, 10, 90, 50),
      titleCenterY: clamp(raw?.titleCenterY, 15, 88, 56),
      titleScale: clamp(raw?.titleScale, 0.5, 1.8, 1.0),
      eyebrowCenterX: clamp(raw?.eyebrowCenterX, 10, 90, 50),
      eyebrowCenterY: clamp(raw?.eyebrowCenterY, 4, 40, 8.5),
      eyebrowScale: clamp(raw?.eyebrowScale, 0.6, 1.6, 1.0),
    };
  }

  private buildCoverAss(params: {
    eyebrow: string;
    titleLines: string[];
    textColor: 'gold' | 'white';
    layout: Required<CoverLayoutConfig>;
  }): string {
    const primaryTitleColor =
      params.textColor === 'white' ? '&H00FFFFFF' : '&H0045E8FF';
    const eyebrowColor = '&H006BF0FF';
    const outlineColor = '&H00080A0F';
    const shadowColor = '&H96000000';

    const baseTitleSize = params.titleLines.some(l => l.length > 12) ? 94 : 106;
    const titleFontSize = Math.max(
      44,
      Math.round(baseTitleSize * params.layout.titleScale)
    );
    const titleOutline = Math.max(4, Math.round(titleFontSize * 0.08));
    const eyebrowFontSize = Math.max(
      24,
      Math.round(44 * params.layout.eyebrowScale)
    );
    const eyebrowOutline = Math.max(3, Math.round(eyebrowFontSize * 0.11));

    const titleX = Math.round((params.layout.titleCenterX / 100) * COVER_WIDTH);
    const titleY = Math.round((params.layout.titleCenterY / 100) * COVER_HEIGHT);
    const eyebrowX = Math.round(
      (params.layout.eyebrowCenterX / 100) * COVER_WIDTH
    );
    const eyebrowY = Math.round(
      (params.layout.eyebrowCenterY / 100) * COVER_HEIGHT
    );

    const events: string[] = [];
    if (params.eyebrow) {
      events.push(
        `Dialogue: 1,0:00:00.00,0:00:05.00,Eyebrow,,0,0,0,,{\\an5\\pos(${eyebrowX},${eyebrowY})}${escapeAssText(
          params.eyebrow
        )}`
      );
    }
    if (params.titleLines.length > 0) {
      events.push(
        `Dialogue: 2,0:00:00.00,0:00:05.00,MainTitle,,0,0,0,,{\\an5\\pos(${titleX},${titleY})}${params.titleLines
          .map(escapeAssText)
          .join('\\N')}`
      );
    }

    return [
      '[Script Info]',
      'ScriptType: v4.00+',
      `PlayResX: ${COVER_WIDTH}`,
      `PlayResY: ${COVER_HEIGHT}`,
      'WrapStyle: 2',
      'ScaledBorderAndShadow: yes',
      '',
      '[V4+ Styles]',
      'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
      `Style: Eyebrow,Noto Sans CJK SC,${eyebrowFontSize},${eyebrowColor},&H00FFFFFF,${outlineColor},${shadowColor},-1,0,0,0,100,100,2,0,1,${eyebrowOutline},2,5,24,24,24,1`,
      `Style: MainTitle,Noto Sans CJK SC,${titleFontSize},${primaryTitleColor},&H00FFFFFF,${outlineColor},${shadowColor},-1,0,0,0,100,100,2,0,1,${titleOutline},4,5,24,24,24,1`,
      '',
      '[Events]',
      'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
      ...events,
      '',
    ].join('\n');
  }

  private async downloadS3ToFile(
    s3Key: string,
    destPath: string
  ): Promise<string | null> {
    try {
      const buf = await this.storageService.download(s3Key);
      if (!buf || buf.length < 128) return null;
      await fs.writeFile(destPath, buf);
      return destPath;
    } catch {
      return null;
    }
  }

  private async runFfmpeg(args: string[]): Promise<void> {
    await FFmpegService.withProcessSlot(() =>
      execFileAsync('ffmpeg', FFmpegService.applyThreadCapToArgs(args), {
        maxBuffer: 10 * 1024 * 1024,
        timeout: 30_000,
      })
    );
  }
}
