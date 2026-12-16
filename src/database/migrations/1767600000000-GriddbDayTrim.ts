import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * D66's strict hot window: GridDB keeps 90 days, not 90 days rounded up to whole months.
 * Each pass trims every month back to a day's start, the readings before it archived first,
 * under the same rule `griddb_expire_month` holds a whole month to: nothing leaves GridDB
 * unless every account's readings of it are in a verified archive of exactly that many.
 *
 * `telemetry_archive.trimmed_before` says which archives are a trim's (the readings of the
 * month before that instant) rather than the whole month's. A whole-month expiry must not
 * take a trim's archive as its proof, nor the other way round: the counts would only match
 * by accident. So `griddb_expire_month_write` is redefined to accept whole-month archives
 * only, and `griddb_trim_month` accepts only an archive of its own edge.
 *
 * `griddb_trim_month` refuses unless:
 *
 * - the edge is a day's start (UTC), inside or after the month, and at least D64's 31-day
 *   floor ago, so no configuration and no bug trims a reading that is still hot;
 * - every series the catalog lists for the month with a reading before the edge is one the
 *   caller counted, so a writer that started one after the caller listed them is refused
 *   rather than left behind;
 * - every account among them has a total, equal to its newest verified archive of exactly
 *   this month and this edge.
 *
 * Then, in the transaction that still holds the containers' locks, it moves the catalog:
 * a series month with nothing at or after the edge goes, the rest start at the edge. The
 * service trims GridDB before committing it. GridDB has no transaction across containers,
 * so a trim that fails part way rolls the catalog back here, and the next pass finds fewer
 * readings than the archive and archives the rest again as a new part: never a reading
 * removed without one.
 *
 * Two functions, as `griddb_expire_month` is: the wrapper checks the session is
 * tenant-spanning, and the writer lifts the catalog's policy with a `SET` clause.
 */
export class GriddbDayTrim1767600000000 implements MigrationInterface {
  name = 'GriddbDayTrim1767600000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "telemetry_archive" ADD COLUMN "trimmed_before" timestamptz`);
    await q.query(`
      ALTER TABLE "telemetry_archive" ADD CONSTRAINT "ck_telemetry_archive_trim_store"
        CHECK ("trimmed_before" IS NULL OR "store" = 'griddb')`);

    await q.query(`
      CREATE TABLE "griddb_trim" (
        "month" date NOT NULL,
        "trimmed_before" timestamptz NOT NULL,
        "rows_removed" bigint NOT NULL,
        "series" int NOT NULL,
        "proved_by" jsonb NOT NULL,
        "trimmed_at" timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY ("month", "trimmed_before"),
        CONSTRAINT "ck_griddb_trim_month" CHECK (extract(day FROM "month") = 1)
      )`);
    await q.query(`GRANT SELECT ON "griddb_trim" TO "ta_app"`);

    await q.query(expireMonthWrite(`AND x."trimmed_before" IS NULL`));

    await q.query(`
      CREATE FUNCTION "griddb_trim_month_write"(p_month date, p_before timestamptz, p_counts jsonb, p_series jsonb) RETURNS bigint
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp SET "ta.bypass" = 'on' AS $$
      DECLARE
        v_total bigint := 0;
        v_proof jsonb := '[]'::jsonb;
        v_rows  bigint;
        r       record;
        a       record;
      BEGIN
        IF extract(day FROM p_month) <> 1 THEN
          RAISE EXCEPTION 'griddb_trim_month: % is not the first of a month', p_month;
        END IF;
        IF extract(epoch FROM p_before)::numeric % 86400 <> 0 THEN
          RAISE EXCEPTION 'griddb_trim_month: % is not the start of a UTC day', p_before;
        END IF;
        IF p_before <= p_month::timestamp AT TIME ZONE 'UTC' THEN
          RAISE EXCEPTION 'griddb_trim_month: % is not after the start of %; nothing to trim', p_before, p_month;
        END IF;
        IF p_before > now() - interval '31 days' THEN
          RAISE EXCEPTION 'griddb_trim_month: % is less than 31 days ago; refusing to trim', p_before;
        END IF;
        IF EXISTS (
          SELECT 1 FROM "telemetry_series_month" c
           WHERE c."month" = p_month AND c."first_at" < p_before
             AND NOT EXISTS (SELECT 1 FROM jsonb_to_recordset(p_series) AS e("tenantId" text, "imei" text, "signal" text)
                              WHERE e."tenantId" = c."tenant_id" AND e."imei" = c."imei" AND e."signal" = c."signal")) THEN
          RAISE EXCEPTION 'griddb_trim_month: % has series before % the caller did not count; refusing to trim', p_month, p_before;
        END IF;
        FOR r IN SELECT DISTINCT e."tenantId" AS tenant_id
                   FROM jsonb_to_recordset(p_series) AS e("tenantId" text) ORDER BY 1 LOOP
          v_rows := (SELECT (c->>'rows')::bigint FROM jsonb_array_elements(p_counts) c WHERE c->>'tenantId' = r.tenant_id);
          IF v_rows IS NULL THEN
            RAISE EXCEPTION 'griddb_trim_month: no recount for account % in %; refusing to trim', r.tenant_id, p_month;
          END IF;
          SELECT * INTO a FROM "telemetry_archive" x
           WHERE x."tenant_id" = r.tenant_id AND x."month" = p_month AND x."store" = 'griddb'
             AND x."trimmed_before" = p_before AND x."verified_at" IS NOT NULL
           ORDER BY x."part" DESC LIMIT 1;
          IF NOT FOUND OR a."row_count" <> v_rows THEN
            RAISE EXCEPTION 'griddb_trim_month: GridDB holds % row(s) for account % in % before % with no verified archive of exactly that many; refusing to trim',
              v_rows, r.tenant_id, p_month, p_before;
          END IF;
          v_total := v_total + v_rows;
          v_proof := v_proof || jsonb_build_object('tenantId', r.tenant_id, 'rows', v_rows,
            'archive', jsonb_build_object('objectKey', a."object_key", 'checksum', a."checksum", 'part', a."part"));
        END LOOP;
        DELETE FROM "telemetry_series_month" c
         USING jsonb_to_recordset(p_series) AS e("tenantId" text, "imei" text, "signal" text)
         WHERE c."month" = p_month AND c."tenant_id" = e."tenantId" AND c."imei" = e."imei" AND c."signal" = e."signal"
           AND c."last_at" < p_before;
        UPDATE "telemetry_series_month" c SET "first_at" = p_before
          FROM jsonb_to_recordset(p_series) AS e("tenantId" text, "imei" text, "signal" text)
         WHERE c."month" = p_month AND c."tenant_id" = e."tenantId" AND c."imei" = e."imei" AND c."signal" = e."signal"
           AND c."first_at" < p_before;
        INSERT INTO "griddb_trim" ("month", "trimmed_before", "rows_removed", "series", "proved_by")
          VALUES (p_month, p_before, v_total, jsonb_array_length(p_series), v_proof)
        ON CONFLICT ("month", "trimmed_before") DO UPDATE
          SET "rows_removed" = "griddb_trim"."rows_removed" + EXCLUDED."rows_removed",
              "series" = "griddb_trim"."series" + EXCLUDED."series",
              "proved_by" = "griddb_trim"."proved_by" || EXCLUDED."proved_by",
              "trimmed_at" = EXCLUDED."trimmed_at";
        RETURN v_total;
      END $$`);
    await q.query(`REVOKE ALL ON FUNCTION "griddb_trim_month_write"(date, timestamptz, jsonb, jsonb) FROM PUBLIC`);
    await q.query(`
      CREATE FUNCTION "griddb_trim_month"(p_month date, p_before timestamptz, p_counts jsonb, p_series jsonb) RETURNS bigint
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
      BEGIN
        IF coalesce(current_setting('ta.bypass', true), '') <> 'on' THEN
          RAISE EXCEPTION 'griddb_trim_month: only a tenant-spanning session may trim a month'
            USING ERRCODE = 'insufficient_privilege';
        END IF;
        RETURN griddb_trim_month_write(p_month, p_before, p_counts, p_series);
      END $$`);
    await q.query(`REVOKE ALL ON FUNCTION "griddb_trim_month"(date, timestamptz, jsonb, jsonb) FROM PUBLIC`);
    await q.query(`GRANT EXECUTE ON FUNCTION "griddb_trim_month"(date, timestamptz, jsonb, jsonb) TO "ta_app"`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP FUNCTION IF EXISTS "griddb_trim_month"(date, timestamptz, jsonb, jsonb)`);
    await q.query(`DROP FUNCTION IF EXISTS "griddb_trim_month_write"(date, timestamptz, jsonb, jsonb)`);
    await q.query(expireMonthWrite(''));
    await q.query(`DROP TABLE IF EXISTS "griddb_trim"`);
    await q.query(`ALTER TABLE "telemetry_archive" DROP CONSTRAINT IF EXISTS "ck_telemetry_archive_trim_store"`);
    await q.query(`ALTER TABLE "telemetry_archive" DROP COLUMN IF EXISTS "trimmed_before"`);
  }
}

/**
 * `griddb_expire_month_write` as `1767300000000-GriddbExpiry` defined it, with
 * `archiveFilter` added to the archive it accepts as proof. Up passes the whole-month
 * filter; down passes none, which is the original.
 */
function expireMonthWrite(archiveFilter: string): string {
  return `
      CREATE OR REPLACE FUNCTION "griddb_expire_month_write"(p_month date, p_counts jsonb, p_series jsonb) RETURNS bigint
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
                 ${archiveFilter}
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
      END $$`;
}
