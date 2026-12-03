import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * `telemetry_series_note` let a session with no account set write any account's series.
 *
 * Its check, from `1767200000000-TelemetrySeriesNote`, was
 * `NOT (bypass = 'on' OR p_tenant = current_setting('ta.tenant_id', true))`. With no
 * tenant in the session the comparison is NULL, not false, so the whole condition is
 * NULL, and plpgsql's `IF NULL` does not raise. The catalog's own row policy denies that
 * session; the function meant to check what the policy checks was weaker than it. Found
 * when demo-stream's bare pool wrote the site-twin demo's series without being refused.
 *
 * Redefined so an unset tenant is a refusal: the comparison is coalesced to false. That
 * migration has run on Development, so it is replaced here, not edited.
 */
export class SeriesNoteUnsetTenant1767400000000 implements MigrationInterface {
  name = 'SeriesNoteUnsetTenant1767400000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(noteFunction(`coalesce(p_tenant = current_setting('ta.tenant_id', true), false)`));
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(noteFunction(`p_tenant = current_setting('ta.tenant_id', true)`));
  }
}

/** `telemetry_series_note` with `ownTenant` as the test for the session's own account. */
function noteFunction(ownTenant: string): string {
  return `
      CREATE OR REPLACE FUNCTION telemetry_series_note(
        p_tenant text, p_imei text[], p_signal text[], p_at timestamptz[], p_received timestamptz[]
      ) RETURNS void
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
      BEGIN
        IF NOT (coalesce(current_setting('ta.bypass', true), '') = 'on' OR ${ownTenant}) THEN
          RAISE EXCEPTION 'telemetry_series_note: series of % cannot be recorded from this session', p_tenant
            USING ERRCODE = 'insufficient_privilege';
        END IF;
        PERFORM telemetry_series_note_write(p_tenant, p_imei, p_signal, p_at, p_received);
      END $$`;
}
