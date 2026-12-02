import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Copying history into GridDB, a month at a time (D65, before the read flip).
 *
 * The mirror carries what arrives from now on. What Postgres already held when the mirror
 * started has to be copied separately: put through the mirror's queue it would take about
 * fifteen hours on Dev, and the queue's own "ten minutes behind" alert would fire for the
 * whole of it. So the scheduler copies it directly, a chunk per tick, through the same
 * write as the mirror: Postgres's current value, under the container's advisory lock,
 * with the series catalog updated in the same transaction. The two can run side by side
 * on one series and still leave GridDB with what Postgres holds.
 *
 * One row per month. The cursor is the last `(imei, signal, source_timestamp)` copied,
 * saved in the transaction that copied it, so a restart resumes where it stopped and
 * never copies a chunk twice or skips one. A month is `done` only when every series in it
 * has the same count in both stores; otherwise it is `mismatch`, with the series named.
 *
 * Requested by `griddb_backfill_request(from, to)`, owner only. Copying history is an
 * operator's decision, and it is the one GridDB write that is not a consequence of ingest.
 */
export class GriddbBackfill1767100000000 implements MigrationInterface {
  name = 'GriddbBackfill1767100000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE "griddb_backfill" (
        "month" date PRIMARY KEY,
        "status" text NOT NULL DEFAULT 'pending',
        "requested_at" timestamptz NOT NULL DEFAULT now(),
        "cursor_imei" text,
        "cursor_signal" text,
        "cursor_at" timestamptz,
        "copied" bigint NOT NULL DEFAULT 0,
        "postgres_rows" bigint,
        "griddb_rows" bigint,
        "mismatched" text,
        "finished_at" timestamptz,
        CONSTRAINT "ck_griddb_backfill_month" CHECK ("month" = date_trunc('month', "month")),
        CONSTRAINT "ck_griddb_backfill_status" CHECK ("status" IN ('pending', 'copying', 'verifying', 'done', 'mismatch')),
        -- A cursor is all three columns or none: half a cursor would resume from nowhere.
        CONSTRAINT "ck_griddb_backfill_cursor" CHECK (
          ("cursor_imei" IS NULL) = ("cursor_signal" IS NULL) AND ("cursor_imei" IS NULL) = ("cursor_at" IS NULL)),
        CONSTRAINT "ck_griddb_backfill_finished" CHECK (("status" IN ('done', 'mismatch')) = ("finished_at" IS NOT NULL))
      )`);
    // Platform plumbing with no tenant column, like griddb_mirror_state. The scheduler
    // moves the cursor and the status; it cannot add or remove a month.
    await q.query(`GRANT SELECT, UPDATE ON "griddb_backfill" TO "ta_app"`);

    await q.query(`
      CREATE FUNCTION griddb_backfill_request(first_month date, last_month date) RETURNS integer
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
      DECLARE n integer;
      BEGIN
        INSERT INTO griddb_backfill (month)
        SELECT generate_series(date_trunc('month', first_month), date_trunc('month', last_month), interval '1 month')::date
        ON CONFLICT (month) DO NOTHING;
        GET DIAGNOSTICS n = ROW_COUNT;
        RETURN n;
      END $$`);
    await q.query(`REVOKE ALL ON FUNCTION griddb_backfill_request(date, date) FROM PUBLIC`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP FUNCTION IF EXISTS griddb_backfill_request(date, date)`);
    await q.query(`DROP TABLE IF EXISTS "griddb_backfill"`);
  }
}
