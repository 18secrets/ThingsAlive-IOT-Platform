import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * D14's expiry for GridDB (D65): a month leaves GridDB only once every account's readings
 * of it are in a verified archive of exactly that many rows. The same rule
 * `drop_archived_telemetry_partition` holds for Postgres, and refused the same way.
 *
 * Postgres could recount its own partition under its own lock. GridDB's rows are not in
 * Postgres, so the recount is the caller's: the expiry service takes every one of the
 * month's container locks (the ones each writer takes before it writes, so nothing lands
 * meanwhile), counts each container, and hands the totals to `griddb_expire_month`. The
 * function refuses unless:
 *
 * - the month ended at least D64's 31-day floor ago, so no configuration and no bug
 *   expires a month that is still hot;
 * - every account the catalog lists for the month has a total, so a caller cannot leave
 *   one out;
 * - each total equals that account's newest verified GridDB archive of the month;
 * - the series the caller counted are all the series the catalog lists for the month.
 *   A writer that started a new series after the caller listed them holds a lock the
 *   caller does not, so its series is refused here rather than removed from the catalog
 *   with its container left behind, unread and undropped.
 *
 * Then it removes exactly those series' rows from the catalog and logs the drop, in the
 * transaction that still holds the locks; the service drops their containers before
 * committing it. A series committed after this check keeps its catalog row and its
 * container, and is expired by a later pass.
 *
 * The caller supplies the counts, so who may call matters more than it does for
 * Postgres's drop: only a tenant-spanning session. `griddb_expire_month` checks that and
 * calls `griddb_expire_month_write`, which lifts the catalog's policy with a `SET` clause
 * and is granted to nobody: two functions, as `telemetry_series_note` is, because a `SET`
 * clause replaces the caller's setting before a check in the same function could read it.
 *
 * Archives now say which store they were taken from. Both stores hold the same months
 * while Postgres ages out, and an archive of one must not be the proof for dropping the
 * other: `drop_archived_telemetry_partition` is redefined to count Postgres's only.
 */
export class GriddbExpiry1767300000000 implements MigrationInterface {
  name = 'GriddbExpiry1767300000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "telemetry_archive" ADD COLUMN "store" text NOT NULL DEFAULT 'postgres'`);
    await q.query(`ALTER TABLE "telemetry_archive" ADD CONSTRAINT "ck_telemetry_archive_store" CHECK ("store" IN ('postgres', 'griddb'))`);

    await q.query(dropPartitionFunction(`AND a."store" = 'postgres'`));

    await q.query(`
      CREATE TABLE "griddb_month_drop" (
        "month" date PRIMARY KEY,
        "rows_dropped" bigint NOT NULL,
        "containers" int NOT NULL,
        "proved_by" jsonb NOT NULL,
        "dropped_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "ck_griddb_month_drop_month" CHECK (extract(day FROM "month") = 1)
      )`);
    await q.query(`GRANT SELECT ON "griddb_month_drop" TO "ta_app"`);

    await q.query(`
      CREATE FUNCTION "griddb_expire_month_write"(p_month date, p_counts jsonb, p_series jsonb) RETURNS bigint
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp SET "ta.bypass" = 'on' AS $$
      DECLARE
        v_total bigint := 0;
        v_proof jsonb := '[]'::jsonb;
        v_rows  bigint;
        r       record;
        a       record;
      BEGIN
        IF extract(day FROM p_month) <> 1 THEN
          RAISE EXCEPTION 'griddb_expire_month: % is not the first of a month', p_month;
        END IF;
        IF (p_month + interval '1 month') > now() - interval '31 days' THEN
          RAISE EXCEPTION 'griddb_expire_month: % ended less than 31 days ago; refusing to expire it', p_month;
        END IF;
        IF EXISTS (
          SELECT 1 FROM "telemetry_series_month" c
           WHERE c."month" = p_month
             AND NOT EXISTS (SELECT 1 FROM jsonb_to_recordset(p_series) AS e("tenantId" text, "imei" text, "signal" text)
                              WHERE e."tenantId" = c."tenant_id" AND e."imei" = c."imei" AND e."signal" = c."signal")) THEN
          RAISE EXCEPTION 'griddb_expire_month: % has series the caller did not count; refusing to expire', p_month;
        END IF;
        FOR r IN SELECT DISTINCT "tenant_id" FROM "telemetry_series_month" WHERE "month" = p_month ORDER BY 1 LOOP
          v_rows := (SELECT (c->>'rows')::bigint FROM jsonb_array_elements(p_counts) c WHERE c->>'tenantId' = r."tenant_id");
          IF v_rows IS NULL THEN
            RAISE EXCEPTION 'griddb_expire_month: no recount for account % in %; refusing to expire', r."tenant_id", p_month;
          END IF;
          SELECT * INTO a FROM "telemetry_archive" x
           WHERE x."tenant_id" = r."tenant_id" AND x."month" = p_month AND x."store" = 'griddb' AND x."verified_at" IS NOT NULL
           ORDER BY x."part" DESC LIMIT 1;
          IF NOT FOUND OR a."row_count" <> v_rows THEN
            RAISE EXCEPTION 'griddb_expire_month: GridDB holds % row(s) for account % in % with no verified archive of exactly that many; refusing to expire',
              v_rows, r."tenant_id", p_month;
          END IF;
          v_total := v_total + v_rows;
          v_proof := v_proof || jsonb_build_object('tenantId', r."tenant_id", 'rows', v_rows,
            'archive', jsonb_build_object('objectKey', a."object_key", 'checksum', a."checksum", 'part', a."part"));
        END LOOP;
        DELETE FROM "telemetry_series_month" c
         USING jsonb_to_recordset(p_series) AS e("tenantId" text, "imei" text, "signal" text)
         WHERE c."month" = p_month AND c."tenant_id" = e."tenantId" AND c."imei" = e."imei" AND c."signal" = e."signal";
        INSERT INTO "griddb_month_drop" ("month", "rows_dropped", "containers", "proved_by")
          VALUES (p_month, v_total, jsonb_array_length(p_series), v_proof)
        ON CONFLICT ("month") DO UPDATE
          SET "rows_dropped" = "griddb_month_drop"."rows_dropped" + EXCLUDED."rows_dropped",
              "containers" = "griddb_month_drop"."containers" + EXCLUDED."containers",
              "proved_by" = "griddb_month_drop"."proved_by" || EXCLUDED."proved_by",
              "dropped_at" = EXCLUDED."dropped_at";
        RETURN v_total;
      END $$`);
    await q.query(`REVOKE ALL ON FUNCTION "griddb_expire_month_write"(date, jsonb, jsonb) FROM PUBLIC`);
    await q.query(`
      CREATE FUNCTION "griddb_expire_month"(p_month date, p_counts jsonb, p_series jsonb) RETURNS bigint
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
      BEGIN
        IF coalesce(current_setting('ta.bypass', true), '') <> 'on' THEN
          RAISE EXCEPTION 'griddb_expire_month: only a tenant-spanning session may expire a month'
            USING ERRCODE = 'insufficient_privilege';
        END IF;
        RETURN griddb_expire_month_write(p_month, p_counts, p_series);
      END $$`);
    await q.query(`REVOKE ALL ON FUNCTION "griddb_expire_month"(date, jsonb, jsonb) FROM PUBLIC`);
    await q.query(`GRANT EXECUTE ON FUNCTION "griddb_expire_month"(date, jsonb, jsonb) TO "ta_app"`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP FUNCTION IF EXISTS "griddb_expire_month"(date, jsonb, jsonb)`);
    await q.query(`DROP FUNCTION IF EXISTS "griddb_expire_month_write"(date, jsonb, jsonb)`);
    await q.query(`DROP TABLE IF EXISTS "griddb_month_drop"`);
    await q.query(dropPartitionFunction(''));
    await q.query(`ALTER TABLE "telemetry_archive" DROP CONSTRAINT IF EXISTS "ck_telemetry_archive_store"`);
    await q.query(`ALTER TABLE "telemetry_archive" DROP COLUMN IF EXISTS "store"`);
  }
}

/**
 * `drop_archived_telemetry_partition` as `1760300000000-TelemetryArchive` defined it, with
 * `storeFilter` added to the archive it accepts as proof. Up passes the Postgres-only
 * filter; down passes none, which is the original.
 */
function dropPartitionFunction(storeFilter: string): string {
  return `
      CREATE OR REPLACE FUNCTION "drop_archived_telemetry_partition"(p_month date) RETURNS bigint
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp SET "ta.bypass" = 'on' AS $$
      DECLARE
        v_name   text := 'telemetry_reading_' || to_char(p_month, 'YYYY_MM');
        v_total  bigint := 0;
        v_proof  jsonb := '[]'::jsonb;
        r        record;
      BEGIN
        IF extract(day FROM p_month) <> 1 THEN
          RAISE EXCEPTION 'drop_archived_telemetry_partition: % is not the first of a month', p_month;
        END IF;
        IF to_regclass(v_name) IS NULL THEN
          RAISE EXCEPTION 'drop_archived_telemetry_partition: no partition % to drop', v_name;
        END IF;
        -- Nothing may land in the partition between the count and the drop.
        EXECUTE format('LOCK TABLE %I IN ACCESS EXCLUSIVE MODE', v_name);

        FOR r IN EXECUTE format('SELECT "tenant_id", count(*)::bigint AS n FROM %I GROUP BY "tenant_id"', v_name) LOOP
          PERFORM 1 FROM (
            SELECT a."row_count" FROM "telemetry_archive" a
             WHERE a."tenant_id" = r."tenant_id" AND a."month" = p_month AND a."verified_at" IS NOT NULL ${storeFilter}
             ORDER BY a."part" DESC LIMIT 1
          ) latest WHERE latest."row_count" = r.n;
          IF NOT FOUND THEN
            RAISE EXCEPTION 'drop_archived_telemetry_partition: % holds % row(s) for account % with no verified archive of exactly that many; refusing to drop',
              v_name, r.n, r."tenant_id";
          END IF;
          v_total := v_total + r.n;
          v_proof := v_proof || jsonb_build_object('tenantId', r."tenant_id", 'rows', r.n, 'archive', (
            SELECT jsonb_build_object('objectKey', a."object_key", 'checksum', a."checksum", 'part', a."part")
              FROM "telemetry_archive" a
             WHERE a."tenant_id" = r."tenant_id" AND a."month" = p_month AND a."verified_at" IS NOT NULL ${storeFilter}
             ORDER BY a."part" DESC LIMIT 1));
        END LOOP;

        EXECUTE format('ALTER TABLE "telemetry_reading" DETACH PARTITION %I', v_name);
        EXECUTE format('DROP TABLE %I', v_name);
        INSERT INTO "telemetry_partition_drop" ("partition_name", "month", "rows_dropped", "proved_by")
          VALUES (v_name, p_month, v_total, v_proof);
        RETURN v_total;
      END $$`;
}
