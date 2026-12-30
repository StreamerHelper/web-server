import { MigrationInterface, QueryRunner } from 'typeorm';

export class LiveSessionUnifiedSubmissions1700000000008
  implements MigrationInterface
{
  name = 'LiveSessionUnifiedSubmissions1700000000008';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "live_session_submissions" (
        "submission_id" UUID PRIMARY KEY REFERENCES "bilibili_submissions" ("id") ON DELETE CASCADE,
        "live_session_id" UUID NOT NULL REFERENCES "live_sessions" ("id") ON DELETE CASCADE,
        "source_type" VARCHAR(16) NOT NULL DEFAULT 'vod',
        "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_live_session_submissions_session_source"
        ON "live_session_submissions" ("live_session_id", "source_type", "created_at" ASC);
    `);

    // Backfill existing VOD submissions into `live_session_submissions` via `bilibili_submissions.job_id -> jobs.id -> live_session_jobs`
    await queryRunner.query(`
      INSERT INTO "live_session_submissions" (
        "submission_id",
        "live_session_id",
        "source_type",
        "created_at"
      )
      SELECT
        s."id" AS submission_id,
        lsj."live_session_id" AS live_session_id,
        'vod' AS source_type,
        s."created_at" AS created_at
      FROM "bilibili_submissions" s
      JOIN "jobs" j ON j."job_id" = s."job_id"
      JOIN "live_session_jobs" lsj ON lsj."job_uuid" = j."id"
      ON CONFLICT ("submission_id") DO NOTHING;
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "live_session_submissions";`);
  }
}
