import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * The queue that carries readings to GridDB during D65's overlap (task QGDB3).
 *
 * Six code paths insert into `telemetry_reading` today — ingest, motor ingest, readings
 * import and three demo writers. A statement trigger on the table catches every one of
 * them without touching any, and catches only what was actually inserted: a duplicate
 * that `ON CONFLICT DO NOTHING` skipped never reaches the transition table, so the
 * first copy of a reading is the only copy GridDB is ever offered. That is the D65
 * first-wins rule enforced where the dedupe already is, not re-implemented beside it.
 *
 * The trigger enqueues only while `griddb_mirror_state.heartbeat_at` is under ten
 * minutes old, and the mirror moves the heartbeat only after it has reached GridDB. So
 * a dead mirror, or a GridDB that has stopped answering, stops the queue growing within
 * ten minutes. The alternative is a queue that grows until the volume is full — which is
 * how the demo stream died on 28 November — and a gap in GridDB is the cheaper failure:
 * it is visible, emailed, and back-fillable from the readings that are still here.
 *
 * The queue is written only through the trigger function, which runs as its owner with
 * `ta.bypass` set, because one insert statement can carry several accounts' readings and
 * there is no single tenant session it could pass the policy under. `ta_app` may read
 * and delete queue rows, never insert them.
 */
export class GriddbMirror1766800000000 implements MigrationInterface {
  name = 'GriddbMirror1766800000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE "griddb_mirror_state" (
        "id" smallint PRIMARY KEY DEFAULT 1,
        "heartbeat_at" timestamptz,
        "last_ok_at" timestamptz,
        "failing_since" timestamptz,
        "last_error" text,
        "alerted_down_at" timestamptz,
        CONSTRAINT "ck_griddb_mirror_state_single" CHECK ("id" = 1)
      )`);
    // Null heartbeat: nothing is enqueued until a mirror has actually reached GridDB.
    await q.query(`INSERT INTO "griddb_mirror_state" ("id") VALUES (1)`);
    await q.query(`GRANT SELECT, UPDATE ON "griddb_mirror_state" TO "ta_app"`);

    await q.query(`
      CREATE TABLE "griddb_mirror_queue" (
        "id" bigserial PRIMARY KEY,
        "tenant_id" text NOT NULL,
        "imei" text NOT NULL,
        "signal" text NOT NULL,
        "value" double precision NOT NULL,
        "unit" text,
        "source_timestamp" timestamptz NOT NULL,
        "received_at" timestamptz NOT NULL,
        "source" text NOT NULL,
        "enqueued_at" timestamptz NOT NULL DEFAULT now()
      )`);
    await q.query(`ALTER TABLE "griddb_mirror_queue" ENABLE ROW LEVEL SECURITY`);
    await q.query(`ALTER TABLE "griddb_mirror_queue" FORCE ROW LEVEL SECURITY`);
    await q.query(`
      CREATE POLICY "tenant_isolation" ON "griddb_mirror_queue"
        USING (current_setting('ta.bypass', true) = 'on' OR "tenant_id" = current_setting('ta.tenant_id', true))
        WITH CHECK (current_setting('ta.bypass', true) = 'on')`);
    await q.query(`GRANT SELECT, DELETE ON "griddb_mirror_queue" TO "ta_app"`);
    // `FOR UPDATE SKIP LOCKED` needs UPDATE on at least one column. Granted on the one
    // column whose change alters no reading, so the role still cannot edit what GridDB gets.
    await q.query(`GRANT UPDATE ("enqueued_at") ON "griddb_mirror_queue" TO "ta_app"`);
    await q.query(`GRANT USAGE ON SEQUENCE "griddb_mirror_queue_id_seq" TO "ta_app"`);

    await q.query(`
      CREATE FUNCTION griddb_mirror_enqueue() RETURNS trigger
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp SET "ta.bypass" = 'on' AS $$
      BEGIN
        IF EXISTS (SELECT 1 FROM griddb_mirror_state WHERE heartbeat_at > now() - interval '10 minutes') THEN
          INSERT INTO griddb_mirror_queue (tenant_id, imei, signal, value, unit, source_timestamp, received_at, source)
          SELECT tenant_id, imei, signal, value, unit, source_timestamp, received_at, source FROM inserted;
        END IF;
        RETURN NULL;
      END $$`);
    // Statement-level with a transition table: one queue insert per statement, not one
    // per row, and declared on the parent so every partition — including those the
    // maintenance task creates later — is covered.
    await q.query(`
      CREATE TRIGGER "tr_telemetry_reading_griddb_mirror"
        AFTER INSERT ON "telemetry_reading"
        REFERENCING NEW TABLE AS inserted
        FOR EACH STATEMENT EXECUTE FUNCTION griddb_mirror_enqueue()`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TRIGGER IF EXISTS "tr_telemetry_reading_griddb_mirror" ON "telemetry_reading"`);
    await q.query(`DROP FUNCTION IF EXISTS griddb_mirror_enqueue()`);
    await q.query(`DROP TABLE IF EXISTS "griddb_mirror_queue"`);
    await q.query(`DROP TABLE IF EXISTS "griddb_mirror_state"`);
  }
}
