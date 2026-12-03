import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Writers record their own series in the catalog (D65, the write flip).
 *
 * Until now only the mirror wrote `telemetry_series_month`, tenant-spanning. After the
 * flip every writer puts readings into GridDB itself, and some of them run in a tenant
 * session (the readings import, for one), where the catalog's policy refuses the write.
 * The policy is right to: a tenant session must not list series for another account.
 *
 * So the write goes through this function, which checks what the policy would have
 * checked and nothing less: the series' tenant is the session's own, or the session is
 * tenant-spanning. Only then does it lift the policy, for its one statement, and put the
 * caller's setting back. It does not use a `SET` clause for that, because the clause
 * would replace the setting before the check could read it.
 *
 * Upserted in key order, as the mirror does, so two writers that touch the same series
 * take its rows in one order and cannot deadlock.
 */
export class TelemetrySeriesNote1767200000000 implements MigrationInterface {
  name = 'TelemetrySeriesNote1767200000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE FUNCTION telemetry_series_note(
        p_tenant text, p_imei text[], p_signal text[], p_at timestamptz[], p_received timestamptz[]
      ) RETURNS void
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
      DECLARE was text := current_setting('ta.bypass', true);
      BEGIN
        IF NOT (coalesce(was, '') = 'on' OR p_tenant = current_setting('ta.tenant_id', true)) THEN
          RAISE EXCEPTION 'telemetry_series_note: series of % cannot be recorded from this session', p_tenant
            USING ERRCODE = 'insufficient_privilege';
        END IF;
        PERFORM set_config('ta.bypass', 'on', true);
        INSERT INTO telemetry_series_month (tenant_id, imei, signal, month, first_at, last_at, last_received_at)
        SELECT p_tenant, imei, signal, (date_trunc('month', at AT TIME ZONE 'UTC'))::date, min(at), max(at), max(received)
          FROM unnest(p_imei, p_signal, p_at, p_received) AS r(imei, signal, at, received)
         GROUP BY 1, 2, 3, 4
         ORDER BY 1, 2, 3, 4
        ON CONFLICT (tenant_id, imei, signal, month) DO UPDATE
          SET first_at = least(telemetry_series_month.first_at, EXCLUDED.first_at),
              last_at = greatest(telemetry_series_month.last_at, EXCLUDED.last_at),
              last_received_at = greatest(telemetry_series_month.last_received_at, EXCLUDED.last_received_at);
        PERFORM set_config('ta.bypass', coalesce(was, ''), true);
      END $$`);
    await q.query(`REVOKE ALL ON FUNCTION telemetry_series_note(text, text[], text[], timestamptz[], timestamptz[]) FROM PUBLIC`);
    await q.query(`GRANT EXECUTE ON FUNCTION telemetry_series_note(text, text[], text[], timestamptz[], timestamptz[]) TO "ta_app"`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP FUNCTION IF EXISTS telemetry_series_note(text, text[], text[], timestamptz[], timestamptz[])`);
  }
}
