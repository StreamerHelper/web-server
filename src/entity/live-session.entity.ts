import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryColumn,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

@Entity('live_sessions')
@Index('IDX_live_sessions_streamer_started', [
  'platform',
  'streamerId',
  'startedAt',
])
export class LiveSessionEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'platform', type: 'varchar', length: 32 })
  platform: string;

  @Column({ name: 'streamer_id', type: 'varchar', length: 128 })
  streamerId: string;

  @Column({ name: 'streamer_name', type: 'varchar', length: 255, default: '' })
  streamerName: string;

  @Column({ name: 'room_id', type: 'varchar', length: 128, default: '' })
  roomId: string;

  @Column({
    name: 'platform_session_key',
    type: 'varchar',
    length: 192,
    nullable: true,
  })
  platformSessionKey: string | null;

  @Column({
    name: 'primary_title',
    type: 'varchar',
    length: 500,
    nullable: true,
  })
  primaryTitle: string | null;

  @Column({ name: 'started_at', type: 'timestamptz' })
  startedAt: Date;

  @Column({ name: 'last_seen_live_at', type: 'timestamptz' })
  lastSeenLiveAt: Date;

  @Column({ name: 'ended_at', type: 'timestamptz', nullable: true })
  endedAt: Date | null;

  @Column({ name: 'job_count', type: 'int', default: 1 })
  jobCount: number;

  @Column({ name: 'recorded_duration_ms', type: 'bigint', default: 0 })
  recordedDurationMs: number;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
}

/**
 * Maps each recording `Job` (`job_uuid`) to its real broadcast `LiveSessionEntity`.
 */
@Entity('live_session_jobs')
@Index('IDX_live_session_jobs_session_id', ['liveSessionId'])
export class LiveSessionJobEntity {
  @PrimaryColumn({ name: 'job_uuid', type: 'uuid' })
  jobUuid: string;

  @Column({ name: 'live_session_id', type: 'uuid' })
  liveSessionId: string;

  @Column({ name: 'part_index', type: 'int', default: 1 })
  partIndex: number;

  @Column({ name: 'job_display_id', type: 'varchar', length: 64, default: '' })
  jobDisplayId: string;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}

/**
 * Maps each `BilibiliSubmissionEntity` (`submission_id`) to its unified `LiveSessionEntity`.
 */
@Entity('live_session_submissions')
@Index('IDX_live_session_submissions_session_source', [
  'liveSessionId',
  'sourceType',
  'createdAt',
])
export class LiveSessionSubmissionEntity {
  @PrimaryColumn({ name: 'submission_id', type: 'uuid' })
  submissionId: string;

  @Column({ name: 'live_session_id', type: 'uuid' })
  liveSessionId: string;

  @Column({ name: 'source_type', type: 'varchar', length: 16, default: 'vod' })
  sourceType: 'vod' | 'clip';

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}
