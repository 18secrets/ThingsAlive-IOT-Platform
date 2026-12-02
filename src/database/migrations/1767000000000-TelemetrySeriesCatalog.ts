import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Which months of which series GridDB holds, and when each month last received a reading
 * (D65, task QGDB3-read).
 *
 * GridDB keeps a series' month in one container and has no cheap way to list containers
 * by prefix. Several reads ask for "every signal this device sent", or the newest
 * reading however far back it is, and without a list the GridDB store would have to
 * probe a container per signal per month. This table is that list. It lives in Postgres
 * because it is metadata about series, as bindings are, and the reads that use it
 * already run in a Postgres session, under its row-level policy.
 *
 * `last_received_at` per month is what lets the late-arrival sweep run against GridDB at
 * all. That sweep looks for readings by arrival time, which a GridDB container is not
 * ordered by; the store scans only the months that received something in the sweep's
 * window instead of every month of every series.
 *
 * Written by the GridDB mirror, in the same transaction that writes the container and
 * under the same per-container advisory lock, so the list says what GridDB holds and two
 * passes cannot contend for a row. Not by a trigger on `telemetry_reading`: that would
 * make every ingest statement update a shared row per series, so two ingest transactions
 * on one series would queue behind each other, and two that touched two series in
 * opposite orders could deadlock. Ingest is the one path that must not stall for this.
 * Once Postgres stops holding readings, the ingest write path keeps it instead (QGDB4).
 *
 * Months are UTC calendar months, the same as the GridDB container names.
 */
export class TelemetrySeriesCatalog1767000000000 implements MigrationInterface {
  name = 'TelemetrySeriesCatalog1767000000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE "telemetry_series_month" (
        "tenant_id" text NOT NULL,
        "imei" text NOT NULL,
        "signal" text NOT NULL,
        "month" date NOT NULL,
        "first_at" timestamptz NOT NULL,
        "last_at" timestamptz NOT NULL,
        "last_received_at" timestamptz NOT NULL,
        PRIMARY KEY ("tenant_id", "imei", "signal", "month"),
        CONSTRAINT "ck_telemetry_series_month_first" CHECK ("month" = date_trunc('month', "month")),
        CONSTRAINT "ck_telemetry_series_month_order" CHECK ("first_at" <= "last_at")
      )`);
    // The read path looks a device's series up by IMEI first, across its months.
    await q.query(`CREATE INDEX "ix_telemetry_series_month_imei" ON "telemetry_series_month" ("tenant_id", "imei", "month")`);
    await q.query(`ALTER TABLE "telemetry_series_month" ENABLE ROW LEVEL SECURITY`);
    await q.query(`ALTER TABLE "telemetry_series_month" FORCE ROW LEVEL SECURITY`);
    await q.query(`
      CREATE POLICY "tenant_isolation" ON "telemetry_series_month"
        USING (current_setting('ta.bypass', true) = 'on' OR "tenant_id" = current_setting('ta.tenant_id', true))
        WITH CHECK (current_setting('ta.bypass', true) = 'on')`);
    // The mirror writes it as ta_app inside its tenant-spanning transaction; the policy's
    // WITH CHECK refuses the same write from any tenant session.
    await q.query(`GRANT SELECT, INSERT, UPDATE ON "telemetry_series_month" TO "ta_app"`);

    // Rebuilds the list from the readings Postgres holds: a repair, for when the list and
    // GridDB are known to hold the same months (after a full back-fill). Owner only, the
    // same as griddb_mirror_requeue.
    await q.query(`
      CREATE FUNCTION telemetry_series_rebuild() RETURNS bigint
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp SET "ta.bypass" = 'on' AS $$
      DECLARE n bigint;
      BEGIN
        INSERT INTO telemetry_series_month (tenant_id, imei, signal, month, first_at, last_at, last_received_at)
        SELECT tenant_id, imei, signal, (date_trunc('month', source_timestamp AT TIME ZONE 'UTC'))::date,
               min(source_timestamp), max(source_timestamp), max(received_at)
          FROM telemetry_reading
         GROUP BY 1, 2, 3, 4
         ORDER BY 1, 2, 3, 4
        ON CONFLICT (tenant_id, imei, signal, month) DO UPDATE
          SET first_at = least(telemetry_series_month.first_at, EXCLUDED.first_at),
              last_at = greatest(telemetry_series_month.last_at, EXCLUDED.last_at),
              last_received_at = greatest(telemetry_series_month.last_received_at, EXCLUDED.last_received_at);
        GET DIAGNOSTICS n = ROW_COUNT;
        RETURN n;
      END $$`);
    await q.query(`REVOKE ALL ON FUNCTION telemetry_series_rebuild() FROM PUBLIC`);
    // Not called here. On Dev it would group 18M readings, minutes of work that would hold
    // the api's boot, and GridDB does not hold those months yet. The list fills as the
    // mirror writes; the full back-fill fills the rest through the same path.
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP FUNCTION IF EXISTS telemetry_series_rebuild()`);
    await q.query(`DROP TABLE IF EXISTS "telemetry_series_month"`);
  }
}
