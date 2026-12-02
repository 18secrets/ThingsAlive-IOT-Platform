import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Old motor logger readings may be deleted — through one function, on its terms (D64).
 *
 * `motor_sensor_records` is the receiver's landing table: one row per reading, a few a
 * second per logger, and nothing ever removed. The platform's own copy of what matters
 * is the one-minute telemetry the motor job writes from it, which D14 already archives
 * and drops. Past that, the raw rows are only bulk.
 *
 * `prune_motor_sensor_records(before, max_rows)` deletes, and the rules go with it so no
 * caller can skip them:
 *   - A row whose `reading_at` is null is never touched. That is the motor job's queue
 *     (MotorLoggerIngest): a reading not yet turned into telemetry exists nowhere else,
 *     and deleting it loses it — the way an outage backlog would be lost to a pass that
 *     ran while the job was off.
 *   - `before` must be at least 31 days back. A setting of "6" meant as "60" would
 *     otherwise empty the table to last week; refused, nothing goes.
 *   - At most 50 000 rows a call, the oldest first, and rows another call holds are
 *     skipped rather than waited on. A first pass over months of backlog becomes many
 *     short transactions, not one that holds locks while the receiver keeps writing,
 *     and two passes at once delete each row once.
 * SECURITY DEFINER because `ta_app` has no DELETE here, and keeps none: this function is
 * the only way a row leaves.
 *
 * The partial index is the function's: without it every call is a scan of the whole
 * table to find the oldest placed rows. Built here, not CONCURRENTLY — a migration is a
 * transaction — so the receiver's inserts wait while it builds, seconds on Dev's table.
 * The receiver ACKs after commit, so a logger whose POST waits retries; nothing is lost.
 */
export class MotorRecordRetention1766600000000 implements MigrationInterface {
  name = 'MotorRecordRetention1766600000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE INDEX IF NOT EXISTS "ix_motor_sensor_records_placed_at"
        ON "motor_sensor_records" ("reading_at") WHERE "reading_at" IS NOT NULL`);

    await q.query(`
      CREATE FUNCTION "prune_motor_sensor_records"(p_before timestamptz, p_max_rows integer) RETURNS bigint
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
      DECLARE
        v_deleted bigint;
      BEGIN
        IF p_before IS NULL OR p_before > transaction_timestamp() - interval '31 days' THEN
          RAISE EXCEPTION 'prune_motor_sensor_records: % is less than 31 days back; refusing to delete', p_before;
        END IF;
        IF p_max_rows IS NULL OR p_max_rows < 1 OR p_max_rows > 50000 THEN
          RAISE EXCEPTION 'prune_motor_sensor_records: max_rows % is outside 1..50000', p_max_rows;
        END IF;

        WITH doomed AS (
          SELECT "device_id", "seq" FROM "motor_sensor_records"
           WHERE "reading_at" IS NOT NULL AND "reading_at" < p_before AND "received_at" < p_before
           ORDER BY "reading_at"
           LIMIT p_max_rows
           FOR UPDATE SKIP LOCKED
        )
        DELETE FROM "motor_sensor_records" r
         USING doomed d
         WHERE r."device_id" = d."device_id" AND r."seq" = d."seq";
        GET DIAGNOSTICS v_deleted = ROW_COUNT;
        RETURN v_deleted;
      END $$`);
    await q.query(`REVOKE ALL ON FUNCTION "prune_motor_sensor_records"(timestamptz, integer) FROM PUBLIC`);
    await q.query(`GRANT EXECUTE ON FUNCTION "prune_motor_sensor_records"(timestamptz, integer) TO "ta_app"`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP FUNCTION IF EXISTS "prune_motor_sensor_records"(timestamptz, integer)`);
    await q.query(`DROP INDEX IF EXISTS "ix_motor_sensor_records_placed_at"`);
  }
}
