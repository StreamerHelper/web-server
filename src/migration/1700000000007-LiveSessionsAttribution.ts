import { MigrationInterface, QueryRunner } from 'typeorm';

export class LiveSessionsAttribution1700000000007
  implements MigrationInterface
{
  name = 'LiveSessionsAttribution1700000000007';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "live_sessions" (
        "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        "platform" VARCHAR(32) NOT NULL,
        "streamer_id" VARCHAR(128) NOT NULL,
        "streamer_name" VARCHAR(255) NOT NULL DEFAULT '',
        "room_id" VARCHAR(128) NOT NULL DEFAULT '',
        "platform_session_key" VARCHAR(192) NULL,
        "primary_title" VARCHAR(500) NULL,
        "started_at" TIMESTAMPTZ NOT NULL,
        "last_seen_live_at" TIMESTAMPTZ NOT NULL,
        "ended_at" TIMESTAMPTZ NULL,
        "job_count" INTEGER NOT NULL DEFAULT 1 CHECK ("job_count" >= 1),
        "recorded_duration_ms" BIGINT NOT NULL DEFAULT 0 CHECK ("recorded_duration_ms" >= 0),
        "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        "updated_at" TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_live_sessions_streamer_started"
        ON "live_sessions" ("platform", "streamer_id", "started_at" DESC);
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_live_sessions_platform_key"
        ON "live_sessions" ("platform", "streamer_id", "platform_session_key")
        WHERE "platform_session_key" IS NOT NULL;
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "live_session_jobs" (
        "job_uuid" UUID PRIMARY KEY,
        "live_session_id" UUID NOT NULL REFERENCES "live_sessions" ("id") ON DELETE CASCADE,
        "part_index" INTEGER NOT NULL DEFAULT 1 CHECK ("part_index" >= 1),
        "job_display_id" VARCHAR(64) NOT NULL DEFAULT '',
        "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_live_session_jobs_session_id"
        ON "live_session_jobs" ("live_session_id", "part_index" ASC);
    `);

    // Backfill existing `jobs` rows into `live_sessions` + `live_session_jobs` using the 30-minute reconnect merge window
    await queryRunner.query(`
      WITH ordered_jobs AS (
        SELECT
          j."id" AS job_uuid,
          j."job_id" AS job_display_id,
          j."platform"::text AS platform,
          j."streamer_id" AS streamer_id,
          COALESCE(j."streamer_name", '') AS streamer_name,
          COALESCE(j."room_id", '') AS room_id,
          j."room_name" AS room_name,
          j."status"::text AS status,
          GREATEST(0, COALESCE(j."duration", 0))::bigint AS duration_ms,
          COALESCE(j."start_time", j."created_at") AS eff_start,
          COALESCE(
            j."end_time",
            CASE
              WHEN j."status"::text IN ('recording', 'pending', 'stopping', 'processing')
                THEN GREATEST(j."updated_at", NOW())
              ELSE COALESCE(j."start_time", j."created_at")
                   + (GREATEST(0, COALESCE(j."duration", 0))::text || ' milliseconds')::interval
            END
          ) AS eff_end,
          j."created_at" AS created_at
        FROM "jobs" j
        WHERE NOT EXISTS (
          SELECT 1 FROM "live_session_jobs" lsj WHERE lsj."job_uuid" = j."id"
        )
      ),
      lagged AS (
        SELECT
          oj.*,
          MAX(oj.eff_end) OVER (
            PARTITION BY oj.platform, oj.streamer_id
            ORDER BY oj.eff_start ASC, oj.created_at ASC, oj.job_uuid ASC
            ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
          ) AS prev_max_end
        FROM ordered_jobs oj
      ),
      clustered AS (
        SELECT
          l.*,
          SUM(
            CASE
              WHEN l.prev_max_end IS NULL THEN 1
              WHEN l.eff_start - l.prev_max_end > INTERVAL '30 minutes' THEN 1
              ELSE 0
            END
          ) OVER (
            PARTITION BY l.platform, l.streamer_id
            ORDER BY l.eff_start ASC, l.created_at ASC, l.job_uuid ASC
          ) AS cluster_seq
        FROM lagged l
      ),
      session_groups AS (
        SELECT
          gen_random_uuid() AS session_id,
          c.platform,
          c.streamer_id,
          MAX(c.streamer_name) AS streamer_name,
          MAX(c.room_id) AS room_id,
          (ARRAY_REMOVE(ARRAY_AGG(c.room_name ORDER BY c.eff_start DESC), NULL))[1] AS primary_title,
          MIN(c.eff_start) AS started_at,
          MAX(c.eff_end) AS last_seen_live_at,
          CASE
            WHEN BOOL_OR(c.status IN ('recording', 'pending', 'stopping', 'processing'))
              THEN NULL
            ELSE MAX(c.eff_end)
          END AS ended_at,
          COUNT(*)::int AS job_count,
          SUM(c.duration_ms)::bigint AS recorded_duration_ms,
          c.cluster_seq
        FROM clustered c
        GROUP BY c.platform, c.streamer_id, c.cluster_seq
      ),
      inserted_sessions AS (
        INSERT INTO "live_sessions" (
          "id",
          "platform",
          "streamer_id",
          "streamer_name",
          "room_id",
          "primary_title",
          "started_at",
          "last_seen_live_at",
          "ended_at",
          "job_count",
          "recorded_duration_ms"
        )
        SELECT
          sg.session_id,
          sg.platform,
          sg.streamer_id,
          sg.streamer_name,
          sg.room_id,
          sg.primary_title,
          sg.started_at,
          sg.last_seen_live_at,
          sg.ended_at,
          sg.job_count,
          sg.recorded_duration_ms
        FROM session_groups sg
        RETURNING "id"
      )
      INSERT INTO "live_session_jobs" (
        "job_uuid",
        "live_session_id",
        "part_index",
        "job_display_id"
      )
      SELECT
        c.job_uuid,
        sg.session_id,
        ROW_NUMBER() OVER (
          PARTITION BY c.platform, c.streamer_id, c.cluster_seq
          ORDER BY c.eff_start ASC, c.created_at ASC, c.job_uuid ASC
        )::int AS part_index,
        c.job_display_id
      FROM clustered c
      JOIN session_groups sg
        ON sg.platform = c.platform
       AND sg.streamer_id = c.streamer_id
       AND sg.cluster_seq = c.cluster_seq
      ON CONFLICT ("job_uuid") DO NOTHING;
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "live_session_jobs";`);
    await queryRunner.query(`DROP TABLE IF EXISTS "live_sessions";`);
  }
}
