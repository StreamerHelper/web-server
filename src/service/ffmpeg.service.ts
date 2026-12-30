import { mergeAndVerifyVideoSegments } from '../utils/media-probe';
import { ILogger } from '@midwayjs/core';
import { AsyncLocalStorage } from 'async_hooks';
import { ChildProcess, spawn } from 'child_process';
import { EventEmitter } from 'events';
import * as fsPromises from 'fs/promises';
import * as path from 'path';
import { createInterface } from 'readline';
import { getConfig } from '../config/loader';
import { Platform, RecordingQuality } from '../interface';
import {
  sanitizeStreamUrl,
  sanitizeUrlQueriesInText,
} from '../utils/sensitive-url';
import { VIDEO_SEGMENT_TIME_ZONE } from '../utils/video-segment-time';

/**
 * FFmpeg 启动选项
 */
export interface FFmpegStartOptions {
  streamUrl: string;
  /** Ephemeral platform request headers. Values can contain credentials. */
  headers?: Record<string, string>;
  outputDir: string;
  segmentTime: number;
  listFilePath: string;
  platform?: Platform;
  roomId?: string;
  requestedQuality?: RecordingQuality;
  effectiveQuality?: RecordingQuality;
  logger?: ILogger;
  failureLogger?: ILogger;
  id?: string; // 用于日志记录
  /**
   * 进程运行代次（从 1 开始递增）。传入时使用 `segment_g0001_%06d.mkv` 零碰撞序号命名，
   * 避免 `-strftime 1` 在同秒切分或重启时发生同名覆盖。
   */
  runGeneration?: number;
  /**
   * FFmpeg 有输出时的回调
   * 用于外部维护心跳，避免轮询
   */
  onOutput?: (message: string) => void;
  /**
   * 当识别到上游流/HLS 播放列表明确失效（如 m3u8 403/404/Failed to reload playlist）时回调
   */
  onStreamExpired?: (reason: string) => void;
}

/**
 * FFmpeg 进程退出事件
 */
export interface FFmpegExitEvent {
  code: number | null;
  signal: NodeJS.Signals | null;
  isNatural: boolean; // 是否为自然退出（直播结束）
}

type FFmpegStderrLevel = 'debug' | 'warn' | 'error';

interface FFmpegStderrClassification {
  level: FFmpegStderrLevel;
  recoverable: boolean;
}

/**
 * FFmpeg 服务
 *
 * 职责：
 * - 启动和停止 FFmpeg 进程
 * - 构建 FFmpeg 命令行参数
 * - 通过回调通知 FFmpeg 输出和退出事件
 *
 * 设计说明：
 * - FFmpegService 不维护心跳状态，只负责通知
 * - 心跳维护由外部（Recording）通过 onOutput 回调处理
 * - 符合观察者模式和依赖倒置原则
 */
export class FFmpegService extends EventEmitter {
  static readonly EVENT_EXIT = 'exit' as const;
  static readonly EVENT_STREAM_EXPIRED = 'stream_expired' as const;
  private static readonly STDERR_BUFFER_LIMIT = 80;
  private static activeBatchProcesses = 0;
  private static readonly batchWaitQueue: Array<() => void> = [];
  private static readonly slotContext = new AsyncLocalStorage<boolean>();

  static getConfiguredFfmpegThreads(): number {
    const raw = Number(
      process.env.FFMPEG_THREADS ||
        getConfig().mediaWorker?.ffmpegThreads ||
        2
    );
    return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 2;
  }

  static getConfiguredMaxConcurrency(): number {
    const raw = Number(
      process.env.MEDIA_MAX_CONCURRENCY ||
        getConfig().mediaWorker?.maxConcurrency ||
        2
    );
    return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 2;
  }

  static getActiveBatchProcessCount(): number {
    return FFmpegService.activeBatchProcesses;
  }

  /**
   * Re-entrant container-wide counting semaphore shared across ALL non-recording
   * FFmpeg/FFprobe batch entrypoints (FFmpegService, VideoMergeService, BilibiliSubmissionService,
   * and Stage 1.2 AudioMetrics / ClipRender / ReplayPrep processors).
   */
  static async withProcessSlot<T>(task: () => Promise<T>): Promise<T> {
    if (FFmpegService.slotContext.getStore() === true) {
      return await task();
    }
    const maxSlots = FFmpegService.getConfiguredMaxConcurrency();
    if (FFmpegService.activeBatchProcesses < maxSlots) {
      FFmpegService.activeBatchProcesses += 1;
    } else {
      // Wait for an active holder to transfer its already-counted slot directly to us
      await new Promise<void>(resolve => {
        FFmpegService.batchWaitQueue.push(resolve);
      });
    }
    try {
      return await FFmpegService.slotContext.run(true, task);
    } finally {
      const currentMax = FFmpegService.getConfiguredMaxConcurrency();
      if (
        FFmpegService.batchWaitQueue.length > 0 &&
        FFmpegService.activeBatchProcesses <= currentMax
      ) {
        const next = FFmpegService.batchWaitQueue.shift()!;
        // Direct slot handoff: activeBatchProcesses stays unchanged so no newcomer can steal the slot
        next();
      } else {
        FFmpegService.activeBatchProcesses = Math.max(
          0,
          FFmpegService.activeBatchProcesses - 1
        );
      }
    }
  }

  /**
   * Enforces BOTH decoder (every input region before each `-i <input>`) and encoder
   * (output region before output path) thread limits, clamping any caller-supplied
   * `-threads 0` or `-threads > max` down to `maxThreads`.
   */
  static applyThreadCapToArgs(rawArgs: readonly string[]): string[] {
    const maxThreads = FFmpegService.getConfiguredFfmpegThreads();
    const maxStr = String(maxThreads);
    const args = [...rawArgs];
    if (args.length === 0) {
      return ['-threads', maxStr];
    }

    const clampRegion = (
      region: string[]
    ): {
      out: string[];
      hadThreads: boolean;
      hadFilterThreads: boolean;
      hadFilterComplexThreads: boolean;
      hasFilterGraph: boolean;
    } => {
      const out: string[] = [];
      let hadThreads = false;
      let hadFilterThreads = false;
      let hadFilterComplexThreads = false;
      let hasFilterGraph = false;
      for (let i = 0; i < region.length; i++) {
        const token = region[i]!;
        if (
          (token === '-threads' ||
            token === '-filter_threads' ||
            token === '-filter_complex_threads') &&
          i + 1 < region.length
        ) {
          if (token === '-threads') hadThreads = true;
          if (token === '-filter_threads') hadFilterThreads = true;
          if (token === '-filter_complex_threads') hadFilterComplexThreads = true;
          const parsed = Number(region[i + 1]);
          const clamped =
            !Number.isFinite(parsed) || parsed <= 0 || parsed > maxThreads
              ? maxStr
              : String(Math.floor(parsed));
          out.push(token, clamped);
          i += 1;
        } else {
          if (
            token === '-vf' ||
            token === '-af' ||
            token === '-lavfi' ||
            token === '-filter' ||
            token.startsWith('-filter:') ||
            token === '-filter_complex'
          ) {
            hasFilterGraph = true;
          }
          out.push(token);
        }
      }
      return {
        out,
        hadThreads,
        hadFilterThreads,
        hadFilterComplexThreads,
        hasFilterGraph,
      };
    };

    const inputIndices: number[] = [];
    for (let i = 0; i < args.length - 1; i++) {
      if (args[i] === '-i') {
        inputIndices.push(i);
        i += 1; // skip input filename token
      }
    }

    if (inputIndices.length === 0) {
      const clamped = clampRegion(args);
      const base = clamped.hadThreads
        ? clamped.out
        : ['-threads', maxStr, ...clamped.out];
      if (!clamped.hasFilterGraph) {
        return base;
      }
      const filterCaps: string[] = [];
      if (!clamped.hadFilterThreads) filterCaps.push('-filter_threads', maxStr);
      if (!clamped.hadFilterComplexThreads) {
        filterCaps.push('-filter_complex_threads', maxStr);
      }
      return [...filterCaps, ...base];
    }

    // Cap EVERY input region independently so multi-input FFmpeg commands cap every decoder
    const finalInputs: string[] = [];
    let anyInputFilterGraph = false;
    let anyInputFilterThreads = false;
    let anyInputFilterComplexThreads = false;
    let cursor = 0;
    for (const inputIdx of inputIndices) {
      const preInputOpts = args.slice(cursor, inputIdx);
      const inputSource = args[inputIdx + 1]!;
      const clampedPre = clampRegion(preInputOpts);
      if (clampedPre.hasFilterGraph) anyInputFilterGraph = true;
      if (clampedPre.hadFilterThreads) anyInputFilterThreads = true;
      if (clampedPre.hadFilterComplexThreads) anyInputFilterComplexThreads = true;
      if (clampedPre.hadThreads) {
        finalInputs.push(...clampedPre.out, '-i', inputSource);
      } else {
        finalInputs.push(...clampedPre.out, '-threads', maxStr, '-i', inputSource);
      }
      cursor = inputIdx + 2;
    }

    const outputRegion = args.slice(cursor);
    if (outputRegion.length === 0) {
      return finalInputs;
    }

    const outputTarget = outputRegion[outputRegion.length - 1]!;
    const outputOptions = outputRegion.slice(0, -1);
    const clampedOutput = clampRegion(outputOptions);
    const filterCaps: string[] = [];
    if (anyInputFilterGraph || clampedOutput.hasFilterGraph) {
      if (!anyInputFilterThreads && !clampedOutput.hadFilterThreads) {
        filterCaps.push('-filter_threads', maxStr);
      }
      if (
        !anyInputFilterComplexThreads &&
        !clampedOutput.hadFilterComplexThreads
      ) {
        filterCaps.push('-filter_complex_threads', maxStr);
      }
    }
    const finalOutputOpts = clampedOutput.hadThreads
      ? [...filterCaps, ...clampedOutput.out]
      : [...filterCaps, ...clampedOutput.out, '-threads', maxStr];

    return [...finalInputs, ...finalOutputOpts, outputTarget];
  }

  static getTempRootDir(): string {
    const override = process.env.TEMP_DIR?.trim();
    return override ? path.resolve(override) : path.join(process.cwd(), 'temp');
  }

  /** Report muxed output time on a dedicated pipe, independent of stderr logs. */
  static runMatchRender(
    args: readonly string[],
    options: {
      label: string;
      onTimeMs?: (ms: number) => void;
      timeoutMs?: number;
    }
  ): Promise<void> {
    return FFmpegService.withProcessSlot(
      () =>
        new Promise<void>((resolve, reject) => {
          const proc = spawn(
            'ffmpeg',
            FFmpegService.applyThreadCapToArgs([
              '-hide_banner',
              '-loglevel',
              'error',
              '-nostats',
              '-progress',
              'pipe:1',
              ...args,
            ])
          );
          let lastMs = 0;
          const lines = createInterface({ input: proc.stdout });
          lines.on('line', line => {
            const field = /^out_time_us=(\d+)$/.exec(line);
            if (!field) return;
            const ms = Math.floor(Number(field[1]) / 1000);
            if (!Number.isSafeInteger(ms) || ms <= lastMs) return;
            lastMs = ms;
            options.onTimeMs?.(ms);
          });
          const timeout = options.timeoutMs
            ? setTimeout(() => proc.kill('SIGKILL'), options.timeoutMs)
            : undefined;
          let stderr = '';
          proc.stderr.on('data', data => {
            stderr = (stderr + data.toString()).slice(-360);
          });
          proc.on('error', err => {
            clearTimeout(timeout);
            reject(err);
          });
          proc.on('close', code => {
            clearTimeout(timeout);
            if (code === 0) resolve();
            else reject(new Error(`FFmpeg ${options.label} failed (${code}): ${stderr}`));
          });
        })
    );
  }

  private process: ChildProcess | null = null;
  private processGeneration = 0;
  private streamExpiredEmittedForGen = 0;
  private isStopping = false;
  private stopPromise: Promise<void> | null = null;
  private exitHandler:
    | ((code: number | null, signal: NodeJS.Signals | null) => void)
    | null = null;
  private logger?: ILogger;
  private failureLogger?: ILogger;
  private id?: string;
  private onOutputCallback?: (message: string) => void;
  private onStreamExpiredCallback?: (reason: string) => void;
  private lastRecoverableWarningAt = 0;
  private suppressedRecoverableWarnings = 0;
  private recentStderrLines: string[] = [];
  private streamUrl?: string;
  private platform?: Platform;
  private roomId?: string;
  private requestedQuality?: RecordingQuality;
  private effectiveQuality?: RecordingQuality;
  private outputDir?: string;
  private listFilePath?: string;
  private segmentTime?: number;
  private ffmpegArgs: string[] = [];

  /**
   * 启动 FFmpeg 进程
   */
  async start(options: FFmpegStartOptions): Promise<void> {
    const {
      streamUrl,
      headers,
      outputDir,
      segmentTime,
      listFilePath,
      platform,
      roomId,
      requestedQuality,
      effectiveQuality,
      logger,
      failureLogger,
      id,
      runGeneration,
      onOutput,
      onStreamExpired,
    } = options;
    if (this.stopPromise) {
      await this.stopPromise.catch(() => undefined);
    }
    this.logger = logger;
    this.failureLogger = failureLogger;
    this.id = id;
    this.onOutputCallback = onOutput;
    this.onStreamExpiredCallback = onStreamExpired;
    this.lastRecoverableWarningAt = 0;
    this.suppressedRecoverableWarnings = 0;
    this.recentStderrLines = [];
    this.streamUrl = streamUrl;
    this.platform = platform;
    this.roomId = roomId;
    this.requestedQuality = requestedQuality;
    this.effectiveQuality = effectiveQuality;
    this.outputDir = outputDir;
    this.listFilePath = listFilePath;
    this.segmentTime = segmentTime;

    if (this.process) {
      throw new Error('FFmpeg process already running');
    }

    this.isStopping = false;
    const currentGen = ++this.processGeneration;
    const useSequencePattern =
      typeof runGeneration === 'number' &&
      Number.isFinite(runGeneration) &&
      runGeneration >= 1;
    const outputPattern = useSequencePattern
      ? path.join(
          outputDir,
          `segment_g${String(Math.floor(runGeneration)).padStart(4, '0')}_%06d.mkv`
        )
      : path.join(outputDir, 'segment_%Y%m%d_%H%M%S.mkv');
    const ffmpegArgs = this.buildArgs(
      streamUrl,
      segmentTime,
      outputPattern,
      listFilePath,
      requestedQuality,
      effectiveQuality,
      headers,
      !useSequencePattern
    );
    this.ffmpegArgs = this.redactSensitiveArgs(ffmpegArgs);

    this.logger?.debug('FFmpeg command prepared', {
      id: this.id,
      platform,
      runGeneration,
      hasPlatformHeaders: Boolean(headers && Object.keys(headers).length),
    });

    this.process = spawn('ffmpeg', ffmpegArgs, {
      env: this.buildSegmentProcessEnvironment(),
    });
    const currentProcess = this.process;

    // 按具体子进程与代次绑定监听器，绝不串扰后续重启的新进程
    const boundExitHandler = (
      code: number | null,
      signal: NodeJS.Signals | null
    ) => this.handleExit(code, signal, currentProcess, currentGen);
    this.exitHandler = boundExitHandler;
    currentProcess.on('exit', boundExitHandler);

    // 监听 stderr 输出，直接回调外部
    currentProcess.stderr?.on('data', data => {
      if (currentGen !== this.processGeneration) {
        return;
      }
      const message = data.toString();
      this.handleStderrOutput(message, currentGen);

      // 通知外部（用于心跳维护）
      this.onOutputCallback?.(message);
    });

    await new Promise<void>((resolve, reject) => {
      const handleSpawn = () => {
        cleanup();
        resolve();
      };

      const handleError = (err: Error) => {
        cleanup();
        this.logger?.error('Failed to start FFmpeg process', {
          id: this.id,
          error: sanitizeUrlQueriesInText(err.message),
        });
        this.logFailureExit('spawn_error', {
          error: sanitizeUrlQueriesInText(err.message),
        });

        if (this.exitHandler) {
          currentProcess.off('exit', this.exitHandler);
        }

        if (this.process === currentProcess) {
          this.process = null;
        }
        this.exitHandler = null;
        this.onOutputCallback = undefined;
        reject(err);
      };

      const cleanup = () => {
        currentProcess.off('spawn', handleSpawn);
        currentProcess.off('error', handleError);
      };

      currentProcess.once('spawn', handleSpawn);
      currentProcess.once('error', handleError);
    });

    this.logger?.debug('FFmpeg started', { id: this.id });
  }

  /**
   * 停止 FFmpeg 进程（三级升级：q -> SIGTERM -> SIGKILL，且必须等待真实退出确认）
   */
  async stop(): Promise<void> {
    if (this.stopPromise) {
      return this.stopPromise;
    }
    const child = this.process;
    if (!child) {
      return;
    }

    this.logger?.info('Stopping FFmpeg', { id: this.id });
    this.isStopping = true;

    if (this.exitHandler) {
      child.off('exit', this.exitHandler);
      this.exitHandler = null;
    }

    const activeStop = (async () => {
      let confirmedExited =
        child.exitCode !== null || child.signalCode !== null;

      if (!confirmedExited) {
        const waitForChildExit = (timeoutMs?: number) =>
          new Promise<boolean>(resolve => {
            if (child.exitCode !== null || child.signalCode !== null) {
              resolve(true);
              return;
            }
            let timer: NodeJS.Timeout | undefined;
            const onDone = () => {
              if (timer) clearTimeout(timer);
              child.off('exit', onDone);
              child.off('close', onDone);
              resolve(true);
            };
            child.once('exit', onDone);
            child.once('close', onDone);
            if (timeoutMs !== undefined) {
              timer = setTimeout(() => {
                child.off('exit', onDone);
                child.off('close', onDone);
                resolve(false);
              }, timeoutMs);
              timer.unref?.();
            }
          });

        // Stage 1: 请求优雅退出，尽量让 segment muxer 写完 MKV Trailer 与 CSV
        try {
          const stdin = child.stdin;
          if (stdin && !stdin.destroyed) {
            stdin.write('q\n');
          }
        } catch {
          // ignore
        }

        confirmedExited = await waitForChildExit(2500);

        // Stage 2: 当 FFmpeg 阻塞在网络读取未轮询 stdin 时，发送 SIGTERM 触发信号收尾
        if (!confirmedExited) {
          try {
            child.kill('SIGTERM');
          } catch {
            // ignore
          }
          confirmedExited = await waitForChildExit(1500);
        }

        // Stage 3: 最终兜底 SIGKILL，且必须确认内核真正回收进程后才允许释放进程所有权与扫盘锁
        if (!confirmedExited) {
          this.logger?.warn('FFmpeg did not exit gracefully, force killing', {
            id: this.id,
          });
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
          confirmedExited = await waitForChildExit(3000);
        }
      }

      if (!confirmedExited && child.exitCode === null && child.signalCode === null) {
        // 严禁在未确认退出时清空 this.process 释放文件所有权；挂后台回收监听器并抛出阻断异常
        const reapWhenFinallyDead = () => {
          child.off('exit', reapWhenFinallyDead);
          child.off('close', reapWhenFinallyDead);
          if (this.process === child) {
            this.process = null;
          }
        };
        child.once('exit', reapWhenFinallyDead);
        child.once('close', reapWhenFinallyDead);
        throw new Error('FFmpeg exit not confirmed after SIGKILL');
      }

      if (this.process === child) {
        this.process = null;
        this.onOutputCallback = undefined;
        this.onStreamExpiredCallback = undefined;
      }
      this.logger?.info('FFmpeg stopped', { id: this.id });
    })().finally(() => {
      if (this.stopPromise === activeStop) {
        this.stopPromise = null;
      }
    });

    this.stopPromise = activeStop;
    return activeStop;
  }

  /**
   * 检查进程是否正在运行
   */
  isRunning(): boolean {
    return this.process !== null && !this.isStopping;
  }

  /**
   * 检查是否仍持有尚未确认退出的底层子进程句柄（包括 SIGKILL 后尚未被内核回收的停止中进程）
   */
  hasUnexitedProcess(): boolean {
    if (!this.process) {
      return false;
    }
    return this.process.exitCode === null && this.process.signalCode === null;
  }

  /**
   * 处理进程退出
   */
  private handleExit(
    code: number | null,
    signal: NodeJS.Signals | null,
    exitedProcess?: ChildProcess,
    exitedGen?: number
  ): void {
    if (
      (exitedProcess && this.process && exitedProcess !== this.process) ||
      (exitedGen !== undefined && exitedGen !== this.processGeneration)
    ) {
      return;
    }
    const isNaturalExit = !this.isStopping && code === 0;
    this.process = null;
    this.exitHandler = null;

    const event: FFmpegExitEvent = {
      code,
      signal,
      isNatural: isNaturalExit,
    };

    this.emit(FFmpegService.EVENT_EXIT, event);

    if (isNaturalExit) {
      this.logger?.info('FFmpeg process exited naturally', {
        id: this.id,
        code,
        signal,
      });
    } else if (this.isStopping) {
      this.logger?.info('FFmpeg process exited - stopped by user', {
        id: this.id,
        code,
        signal,
      });
    } else {
      this.logger?.warn('FFmpeg process exited abnormally', {
        id: this.id,
        code,
        signal,
      });
      this.logFailureExit('abnormal_exit', { code, signal });
    }
  }

  /**
   * 固定视频分片文件名使用 UTC，避免继承宿主机时区。
   */
  private buildSegmentProcessEnvironment(): NodeJS.ProcessEnv {
    return {
      ...process.env,
      TZ: VIDEO_SEGMENT_TIME_ZONE,
    };
  }

  /**
   * 构建 FFmpeg 命令行参数
   */
  private buildArgs(
    streamUrl: string,
    segmentTime: number,
    outputPattern: string,
    listPath: string,
    requestedQuality?: RecordingQuality,
    effectiveQuality?: RecordingQuality,
    platformHeaders?: Record<string, string>,
    useStrftime = true
  ): string[] {
    const headers = this.buildHttpHeaders(
      streamUrl,
      this.platform,
      this.roomId,
      platformHeaders
    );
    const metadataComment = this.buildMetadataComment(
      requestedQuality,
      effectiveQuality
    );
    const inputOptions = this.buildInputOptions(streamUrl, headers);

    const args = [
      ...inputOptions,
      '-i',
      streamUrl,
      '-map',
      '0:v:0',
      '-map',
      '0:a:0?',
      '-c',
      'copy',
      '-metadata',
      `comment=${metadataComment}`,
      '-f',
      'segment',
      '-segment_time',
      segmentTime.toString(),
      // Accept a keyframe just before the target despite timestamp rounding.
      // Missing it can otherwise postpone the cut by a whole GOP.
      '-segment_time_delta',
      '0.050',
      '-segment_format',
      'matroska',
      '-reset_timestamps',
      '1',
    ];
    if (useStrftime) {
      args.push('-strftime', '1');
    }
    args.push(
      '-segment_list',
      listPath,
      '-segment_list_type',
      'csv',
      // 保留每个已封口分片，允许录制器从上次读完的位置补读积压的 CSV 行。
      '-segment_list_size',
      '0',
      outputPattern
    );
    return args;
  }

  private buildMetadataComment(
    requestedQuality?: RecordingQuality,
    effectiveQuality?: RecordingQuality
  ): string {
    const parts = ['streamerhelper'];
    if (requestedQuality) {
      parts.push(`requested_quality=${requestedQuality}`);
    }
    if (effectiveQuality) {
      parts.push(`effective_quality=${effectiveQuality}`);
    }
    return parts.join(';');
  }

  /**
   * 构建伪装的 HTTP 请求头
   */
  private buildHttpHeaders(
    streamUrl: string,
    platform?: Platform,
    roomId?: string,
    platformHeaders?: Record<string, string>
  ): string {
    const headerObj = this.normalizePlatformHeaders(platformHeaders);
    if (!headerObj['User-Agent']) {
      headerObj['User-Agent'] =
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) ' +
        'AppleWebKit/537.36 (KHTML, like Gecko) ' +
        'Chrome/142.0.0.0 Safari/537.36';
    }
    if (!headerObj.Connection) {
      headerObj.Connection = 'keep-alive';
    }

    const referer = this.buildReferer(streamUrl, platform, roomId);
    const origin = this.buildOrigin(streamUrl, platform);

    if (referer && !headerObj.Referer) {
      headerObj['Referer'] = referer;
    }
    if (origin && !headerObj.Origin) {
      headerObj['Origin'] = origin;
    }

    return (
      Object.entries(headerObj)
        .map(([k, v]) => `${k}: ${v}`)
        .join('\r\n') + '\r\n'
    );
  }

  private normalizePlatformHeaders(
    headers?: Record<string, string>
  ): Record<string, string> {
    const normalized: Record<string, string> = {};
    for (const [name, value] of Object.entries(headers || {})) {
      if (
        /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) &&
        typeof value === 'string' &&
        !/[\r\n]/.test(value) &&
        !/^(host|content-length)$/i.test(name)
      ) {
        const lowerName = name.toLowerCase();
        const canonicalName =
          lowerName === 'user-agent'
            ? 'User-Agent'
            : lowerName === 'cookie'
            ? 'Cookie'
            : lowerName === 'referer'
            ? 'Referer'
            : lowerName === 'origin'
            ? 'Origin'
            : name;
        normalized[canonicalName] = value;
      }
    }
    return normalized;
  }

  private buildInputOptions(streamUrl: string, headers: string): string[] {
    const isHttp =
      streamUrl.startsWith('http://') || streamUrl.startsWith('https://');
    if (!isHttp) {
      return [];
    }

    const args = ['-headers', headers];

    if (this.isHlsStream(streamUrl)) {
      // HLS 播放列表本身具有正常 EOF，设置 8s 读取超时（严格小于外层 10s 心跳预算）。
      args.push('-rw_timeout', '8000000');
      return args;
    }

    // 实时 HTTP-FLV：单次读超时收敛至 6s（小于外层 10s 心跳预算），仅对短时网络抖动/5xx 做 1 次快速传输自救；
    // 禁用 -reconnect_at_eof 与 4xx 旧 URL 死磕，确保 CDN 踢流或签名过期时立即退出交由 Recording 刷新地址。
    return [
      ...args,
      '-seekable',
      '0',
      '-reconnect',
      '1',
      '-reconnect_streamed',
      '1',
      '-reconnect_on_network_error',
      '1',
      '-reconnect_on_http_error',
      '5xx',
      '-reconnect_delay_max',
      '2',
      '-reconnect_max_retries',
      '1',
      '-fflags',
      '+discardcorrupt',
      '-rw_timeout',
      '6000000',
      '-multiple_requests',
      '1',
    ];
  }

  private buildReferer(
    streamUrl: string,
    platform?: Platform,
    roomId?: string
  ): string | undefined {
    if (platform === 'bilibili' && roomId) {
      return `https://live.bilibili.com/${roomId}`;
    }
    if (platform === 'huya' && roomId) {
      return `https://www.huya.com/${roomId}`;
    }
    if (platform === 'douyu' && roomId) {
      return `https://www.douyu.com/${roomId}`;
    }
    if (platform === 'douyin' && roomId) {
      return `https://live.douyin.com/${roomId}`;
    }
    if (/bilivideo\.com/i.test(streamUrl)) {
      return 'https://live.bilibili.com/';
    }
    return undefined;
  }

  private buildOrigin(
    streamUrl: string,
    platform?: Platform
  ): string | undefined {
    if (platform === 'bilibili' || /bilivideo\.com/i.test(streamUrl)) {
      return 'https://live.bilibili.com';
    }
    if (platform === 'huya') {
      return 'https://www.huya.com';
    }
    if (platform === 'douyu') {
      return 'https://www.douyu.com';
    }
    if (platform === 'douyin') {
      return 'https://live.douyin.com';
    }
    return undefined;
  }

  private isHlsStream(streamUrl: string): boolean {
    return /\.m3u8(?:$|\?)/i.test(streamUrl);
  }

  private isFatalHlsPlaylistLine(line: string): boolean {
    if (!this.streamUrl || !this.isHlsStream(this.streamUrl)) {
      return false;
    }
    return (
      /Failed to reload playlist/i.test(line) ||
      /when parsing playlist.*(?:403|404|Forbidden|Not Found)/i.test(line) ||
      /\.m3u8\b.*(?:Server returned 40[134]|HTTP error 40[134])/i.test(line)
    );
  }

  private handleStderrOutput(message: string, gen = this.processGeneration): void {
    for (const rawLine of message.split(/\r?\n/)) {
      const line = sanitizeUrlQueriesInText(rawLine.trim());
      if (!line) {
        continue;
      }

      this.rememberStderrLine(line);

      if (
        !this.isStopping &&
        this.streamExpiredEmittedForGen !== gen &&
        this.isFatalHlsPlaylistLine(line)
      ) {
        this.streamExpiredEmittedForGen = gen;
        this.logger?.warn('FFmpeg detected expired/404 HLS playlist', {
          id: this.id,
          message: line,
        });
        this.emit(FFmpegService.EVENT_STREAM_EXPIRED, line);
        this.onStreamExpiredCallback?.(line);
      }

      const classification = this.classifyStderrLine(line);

      if (classification.recoverable) {
        this.logRecoverableNotice(line);
        continue;
      }

      if (classification.level === 'error') {
        this.logger?.error('FFmpeg error', { id: this.id, message: line });
      } else if (classification.level === 'warn') {
        this.logger?.warn('FFmpeg warning', { id: this.id, message: line });
      } else {
        this.logger?.debug('FFmpeg output', { id: this.id, message: line });
      }
    }
  }

  private classifyStderrLine(line: string): FFmpegStderrClassification {
    if (this.isProgressLine(line) || this.isExpectedLifecycleLine(line)) {
      return { level: 'debug', recoverable: false };
    }

    if (this.isRecoverableNetworkLine(line)) {
      return { level: 'warn', recoverable: true };
    }

    if (/\berror\b/i.test(line) || /\bfailed\b/i.test(line)) {
      return { level: 'error', recoverable: false };
    }

    return { level: 'debug', recoverable: false };
  }

  private isProgressLine(line: string): boolean {
    return (
      /^frame=\s*\d+/i.test(line) ||
      /^size=\s*/i.test(line) ||
      /^video:\s*/i.test(line) ||
      /^Stream mapping:/i.test(line)
    );
  }

  private isExpectedLifecycleLine(line: string): boolean {
    return (
      /Press \[q\] to stop/i.test(line) ||
      /^Input #/i.test(line) ||
      /^Output #/i.test(line) ||
      /^Metadata:/i.test(line) ||
      /^Duration:/i.test(line) ||
      /^Stream #/i.test(line)
    );
  }

  private isRecoverableNetworkLine(line: string): boolean {
    return [
      /Will reconnect .*error=End of file/i,
      /Will reconnect .*Connection reset by peer/i,
      /Will reconnect .*Broken pipe/i,
      /Will reconnect .*I\/O error/i,
      /Will reconnect .*timed out/i,
      /\berror=End of file\b/i,
    ].some(pattern => pattern.test(line));
  }

  private logRecoverableNotice(line: string): void {
    const now = Date.now();
    this.suppressedRecoverableWarnings++;

    if (
      this.lastRecoverableWarningAt === 0 ||
      now - this.lastRecoverableWarningAt >= 30000
    ) {
      this.logger?.warn('FFmpeg transient network issue, reconnecting', {
        id: this.id,
        message: line,
        suppressedSinceLastLog: Math.max(
          0,
          this.suppressedRecoverableWarnings - 1
        ),
      });
      this.lastRecoverableWarningAt = now;
      this.suppressedRecoverableWarnings = 0;
      return;
    }

    this.logger?.debug('FFmpeg transient reconnect notice', {
      id: this.id,
      message: line,
    });
  }

  private rememberStderrLine(line: string): void {
    this.recentStderrLines.push(line);
    if (this.recentStderrLines.length > FFmpegService.STDERR_BUFFER_LIMIT) {
      this.recentStderrLines.shift();
    }
  }

  private logFailureExit(
    reason: 'spawn_error' | 'abnormal_exit',
    details: {
      code?: number | null;
      signal?: NodeJS.Signals | null;
      error?: string;
    }
  ): void {
    this.failureLogger?.error('FFmpeg failure exit', {
      id: this.id,
      reason,
      code: details.code ?? null,
      signal: details.signal ?? null,
      error: details.error
        ? sanitizeUrlQueriesInText(details.error)
        : details.error,
      streamUrl: this.streamUrl
        ? sanitizeStreamUrl(this.streamUrl)
        : this.streamUrl,
      platform: this.platform,
      roomId: this.roomId,
      requestedQuality: this.requestedQuality,
      effectiveQuality: this.effectiveQuality,
      outputDir: this.outputDir,
      listFilePath: this.listFilePath,
      segmentTime: this.segmentTime,
      ffmpegArgs: this.redactSensitiveArgs(this.ffmpegArgs),
      recentStderrLines: [...this.recentStderrLines],
    });
  }

  private redactSensitiveArgs(args: string[]): string[] {
    const redacted = args.map(arg => sanitizeUrlQueriesInText(arg));
    const headerIndex = redacted.indexOf('-headers');
    if (headerIndex !== -1 && headerIndex + 1 < redacted.length) {
      redacted[headerIndex + 1] = '[REDACTED HTTP HEADERS]';
    }
    return redacted;
  }

  /**
   * 合并视频片段（共享完整性校验、异构参数归一化与覆盖度硬验收）
   */
  async mergeSegments(
    segments: string[],
    outputPath: string,
    durationsMs: (number | undefined)[] = []
  ): Promise<{ duration: number; fileSize: number }> {
    this.logger?.info('Merging segments', {
      segmentCount: segments.length,
      outputPath,
    });

    const result = await mergeAndVerifyVideoSegments({
      segments,
      durationsMs,
      outputPath,
      withProcessSlot: fn => FFmpegService.withProcessSlot(fn),
      applyThreadCap: args => FFmpegService.applyThreadCapToArgs(args),
      onWarn: (msg, meta) => this.logger?.warn(msg, { id: this.id, ...meta }),
    });
    return {
      duration: result.duration,
      fileSize: result.fileSize,
    };
  }

  /**
   * 裁剪视频
   */
  async clipVideo(
    input: string,
    output: string,
    start: number,
    end: number
  ): Promise<{ duration: number; fileSize: number }> {
    this.logger?.info('Clipping video', { input, output, start, end });

    const duration = (end - start) / 1000; // 转换为秒

    return FFmpegService.withProcessSlot(
      () =>
        new Promise((resolve, reject) => {
          const args = FFmpegService.applyThreadCapToArgs([
            '-ss',
            (start / 1000).toString(),
            '-i',
            input,
            '-t',
            duration.toString(),
            '-c',
            'copy',
            output,
          ]);
          const ffmpeg = spawn('ffmpeg', args);

          ffmpeg.stderr?.on('data', data => {
            this.logger?.debug('FFmpeg clip output', {
              message: data.toString(),
            });
          });

          ffmpeg.on('close', async code => {
            if (code === 0) {
              try {
                const stats = await fsPromises.stat(output);
                resolve({ duration: end - start, fileSize: stats.size });
              } catch (statErr) {
                reject(statErr);
              }
            } else {
              reject(new Error(`FFmpeg clip failed with code ${code}`));
            }
          });
        })
    );
  }
}
