import { MidwayConfig } from '@midwayjs/core';
import * as path from 'path';
import { getConfig } from './loader';

// 加载配置
const config = getConfig();
const isProduction = config.app.nodeEnv === 'production';
const logDir =
  process.env.LOG_DIR ||
  process.env.MIDWAY_LOGGER_DIR ||
  path.join(process.cwd(), 'logs');

export default {
  // Cookie 签名密钥
  keys: config.app.keys,

  koa: {
    port: config.app.port,
    proxy: config.security.trustProxy,
  },

  bodyParser: {
    jsonLimit: '8mb',
    formLimit: '1mb',
  },

  // TypeORM 配置
  typeorm: {
    dataSource: {
      default: {
        type: 'postgres',
        host: config.database.host,
        port: config.database.port,
        username: config.database.username,
        password: config.database.password,
        database: config.database.database,
        ssl: config.database.ssl,
        entities: ['**/entity/*.entity{.ts,.js}'],
        synchronize: false,
        // 迁移通过独立脚本执行，不在应用启动时自动运行
        // 避免 Midway 框架加载迁移类时出错
        migrations: [],
        migrationsRun: false,
        logging: !isProduction,
        extra: {
          timezone: 'UTC',
        },
      },
    },
  },

  // BullMQ 配置
  bullmq: {
    defaultConnection: {
      host: config.redis.host,
      port: config.redis.port,
      password: config.redis.password || undefined,
      db: config.redis.db,
    },
    defaultPrefix: '{streamerhelper}',
    defaultQueueOptions: {
      defaultJobOptions: {
        removeOnComplete: 10,
        removeOnFail: 50,
        attempts: 0,
        backoff: {
          type: 'exponential',
          delay: 1000,
        },
      },
    },
    // FlowProducer 配置
    flowProducer: {
      name: 'recording-flow',
    },
  },

  streamerhelper: {
    appRole:
      process.env.APP_ROLE === 'media-worker' ? 'media-worker' : 'backend',
    mediaWorkerDedicated: process.env.MEDIA_WORKER_DEDICATED === 'true',
    mediaWorker: config.mediaWorker,
    security: config.security,

    // S3/MinIO 配置
    s3: {
      endpoint: config.s3.endpoint,
      publicEndpoint: config.s3.publicEndpoint,
      region: config.s3.region,
      credentials: {
        accessKeyId: config.s3.accessKey,
        secretAccessKey: config.s3.secretKey,
      },
      bucket: config.s3.bucket,
      forcePathStyle: true,
    },

    // Redis 配置
    redis: {
      host: config.redis.host,
      port: config.redis.port,
      password: config.redis.password || undefined,
      db: config.redis.db,
      lockTTL: 300,
    },

    // 录制器配置
    recorder: {
      segmentDuration: config.recorder.segmentDuration,
      cacheMaxSegments: config.recorder.cacheMaxSegments,
      heartbeatInterval: config.recorder.heartbeatInterval,
      heartbeatTimeout: config.recorder.heartbeatTimeout,
      maxRecordingTime: config.recorder.maxRecordingTime,
    },

    // 轮询器配置
    poller: {
      checkInterval: config.poller.checkInterval,
      totalInstances: config.poller.totalInstances,
      concurrency: config.poller.concurrency,
    },

    // ASR 配置
    asr: {
      enabled: config.asr.enabled,
      provider: config.asr.provider,
      apiKey: config.asr.apiKey,
      apiKeyEnv: config.asr.apiKeyEnv,
      baseUrl: config.asr.baseUrl,
      model: config.asr.model,
      language: config.asr.language,
      chunkSeconds: config.asr.chunkSeconds,
      concurrency: config.asr.concurrency,
      transcribeRecordings: config.asr.transcribeRecordings,
    },

    // 日志配置
    logging: {
      level: isProduction ? 'info' : 'debug',
      pretty: !isProduction,
    },

    // 统一通知服务
    notice: config.notice,
  },

  // 投稿配置
  submission: {
    defaultTid: config.upload.defaultTid,
    defaultTitleTemplate: config.upload.defaultTitleTemplate,
  },

  // 日志配置
  midwayLogger: {
    default: {
      dir: logDir,
    },
    clients: {
      appLogger: {
        level: isProduction ? 'info' : 'debug',
        fileLogName: 'streamerhelper-app.log',
      },
      ffmpegExitLogger: {
        level: 'info',
        fileLogName: 'streamerhelper-ffmpeg-exit.log',
      },
      coreLogger: {
        level: 'warn',
        fileLogName: 'midway-core.log',
      },
      noticeInternalLogger: {
        level: 'warn',
        fileLogName: 'streamerhelper-notice.log',
      },
    },
  },
} as MidwayConfig;
