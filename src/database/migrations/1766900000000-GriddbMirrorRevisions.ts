import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * GridDB holds what Postgres holds, revisions included (D65, amended 2026-12-02).
 *
 * The first mirror queued inserts only, and GridDB kept the first copy it was offered.
 * That was right for a device re-sending a reading, which Postgres already drops with
 * `ON CONFLICT DO NOTHING`. It was wrong for motor ingest, which writes a minute as soon
 * as its first batch lands and rewrites it, `ON CONFLICT DO UPDATE`, when the next batch
 * completes it: GridDB kept the partial minute. Postgres is where the dedupe and the
 * revision rules live, so the mirror now carries both, and GridDB is never the judge.
 *
 * An update queues the row through the same function and the same heartbeat gate. The
 * mirror then writes the reading's current Postgres value, read under the container's
 * lock, so queue order cannot leave an older value in GridDB.
 *
 * `griddb_mirror_requeue(since)` re-offers every reading received since a moment, through
 * the same rule. It is how a gap is back-filled after an outage, and this migration uses
 * it once for the readings mirrored before revisions were, but only where a mirror has
 * ever run, so a fresh database queues nothing.
 */
export class GriddbMirrorRevisions1766900000000 implements MigrationInterface {
  name = 'GriddbMirrorRevisions1766900000000';

  public async up(q: QueryRunner): Promise<void> {
    // A separate trigger: Postgres refuses transition tables on a trigger with two events.
    // `ON CONFLICT DO UPDATE` fires statement-level UPDATE triggers with the updated rows.
    await q.query(`
      CREATE TRIGGER "tr_telemetry_reading_griddb_mirror_update"
        AFTER UPDATE ON "telemetry_reading"
        REFERENCING NEW TABLE AS inserted
        FOR EACH STATEMENT EXECUTE FUNCTION griddb_mirror_enqueue()`);

    await q.query(`
      CREATE FUNCTION griddb_mirror_requeue(since timestamptz) RETURNS bigint
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp SET "ta.bypass" = 'on' AS $$
      DECLARE n bigint;
      BEGIN
        INSERT INTO griddb_mirror_queue (tenant_id, imei, signal, value, unit, source_timestamp, received_at, source)
        SELECT tenant_id, imei, signal, value, unit, source_timestamp, received_at, source
          FROM telemetry_reading WHERE received_at >= since;
        GET DIAGNOSTICS n = ROW_COUNT;
        RETURN n;
      END $$`);
    // Owner only: re-offering readings is an operator's act, not the application's.
    await q.query(`REVOKE ALL ON FUNCTION griddb_mirror_requeue(timestamptz) FROM PUBLIC`);

    // Only what the first mirror can have sent: it went live on Dev at 09:22 UTC on
    // 2 December. Earlier readings were never mirrored, so they are a gap, not a wrong
    // value. Two days back would have queued 459k rows on Dev, about 23 minutes of
    // draining, and the mirror's own "ten minutes behind" alert would have fired for it.
    await q.query(`
      SELECT griddb_mirror_requeue('2026-12-02T09:00:00Z')
       WHERE EXISTS (SELECT 1 FROM griddb_mirror_state WHERE heartbeat_at IS NOT NULL)`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP FUNCTION IF EXISTS griddb_mirror_requeue(timestamptz)`);
    await q.query(`DROP TRIGGER IF EXISTS "tr_telemetry_reading_griddb_mirror_update" ON "telemetry_reading"`);
  }
}
