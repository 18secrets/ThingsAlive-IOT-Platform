import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Postgres stops holding raw readings at all (D65, amended 2026-12-08).
 *
 * Since the flip every writer puts readings into GridDB and none into `telemetry_reading`;
 * demo-stream, the last writer that still did, moved on 8 Dec. What is dropped here is
 * the old home and the machinery that carried readings out of it: the table and its
 * monthly partitions, the mirror's queue and trigger, the history back-fill, the
 * function that built partitions, the one that dropped an archived partition, and the
 * one that rebuilt the series catalog from the table. The catalog itself
 * (`telemetry_series_month`), `griddb_mirror_state` (the writers' failure record the
 * health email reads) and the archive log stay: GridDB cannot keep any of them.
 *
 * D65 said no migration would delete the table, and that its partitions would age out
 * under D64. Tapas reversed that on 8 Dec: readings were not to live in two places
 * longer than it took to prove GridDB, and every month on Dev had been back-filled and
 * verified by count (2 Dec) with the mirror carrying the rest.
 *
 * Refused while the mirror's queue holds anything. A queued reading is one GridDB has
 * not been given yet, and after this migration nothing could give it; the check is here,
 * in the same transaction as the drop, so no write can slip between them.
 */
export class TelemetryOffPostgres1767500000000 implements MigrationInterface {
  name = 'TelemetryOffPostgres1767500000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`LOCK TABLE "griddb_mirror_queue", "telemetry_reading" IN ACCESS EXCLUSIVE MODE`);
    await q.query(`
      DO $$
      DECLARE n bigint;
      BEGIN
        SELECT count(*) INTO n FROM "griddb_mirror_queue";
        IF n > 0 THEN
          RAISE EXCEPTION 'griddb_mirror_queue still holds % reading(s) GridDB has not been given; run the mirror until it is empty first', n;
        END IF;
      END $$`);
    await q.query(`DROP FUNCTION "griddb_mirror_requeue"(timestamptz)`);
    await q.query(`DROP FUNCTION "telemetry_series_rebuild"()`);
    await q.query(`DROP FUNCTION "griddb_backfill_request"(date, date)`);
    await q.query(`DROP FUNCTION "drop_archived_telemetry_partition"(date)`);
    await q.query(`DROP FUNCTION "ensure_telemetry_partition"(date)`);
    // Not CASCADE: anything else still leaning on the table should stop this migration,
    // not vanish with it. The partitions go with their parent.
    await q.query(`DROP TABLE "telemetry_reading"`);
    await q.query(`DROP TABLE "griddb_mirror_queue"`);
    await q.query(`DROP TABLE "griddb_backfill"`);
    await q.query(`DROP FUNCTION "griddb_mirror_enqueue"()`);
    // The evaluation role read readings from `telemetry_reading` (Evaluation1761300000000);
    // the GridDB store reads the catalog first, through the same session, so the role needs
    // the catalog in its place. Missing since reads moved to GridDB on 3 Dec: every
    // backtest and replay failed with "permission denied for table telemetry_series_month".
    // The catalog's policy is the same one the table had, so the role sees no more than it did.
    await q.query(`GRANT SELECT ON "telemetry_series_month" TO "ta_eval"`);
  }

  /**
   * The empty structures back, as 1767400000000 left them, taken from a database migrated
   * to that point (pg_dump and pg_get_functiondef), not retyped. The readings do not come
   * back: they are in GridDB.
   */
  public async down(q: QueryRunner): Promise<void> {
    await q.query(`REVOKE SELECT ON "telemetry_series_month" FROM "ta_eval"`);
    await q.query(`CREATE TABLE public.griddb_backfill (
    month date NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    requested_at timestamp with time zone DEFAULT now() NOT NULL,
    cursor_imei text,
    cursor_signal text,
    cursor_at timestamp with time zone,
    copied bigint DEFAULT 0 NOT NULL,
    postgres_rows bigint,
    griddb_rows bigint,
    mismatched text,
    finished_at timestamp with time zone,
    CONSTRAINT ck_griddb_backfill_cursor CHECK ((((cursor_imei IS NULL) = (cursor_signal IS NULL)) AND ((cursor_imei IS NULL) = (cursor_at IS NULL)))),
    CONSTRAINT ck_griddb_backfill_finished CHECK (((status = ANY (ARRAY['done'::text, 'mismatch'::text])) = (finished_at IS NOT NULL))),
    CONSTRAINT ck_griddb_backfill_month CHECK ((month = date_trunc('month'::text, (month)::timestamp with time zone))),
    CONSTRAINT ck_griddb_backfill_status CHECK ((status = ANY (ARRAY['pending'::text, 'copying'::text, 'verifying'::text, 'done'::text, 'mismatch'::text])))
);`);
    await q.query(`CREATE TABLE public.griddb_mirror_queue (
    id bigint NOT NULL,
    tenant_id text NOT NULL,
    imei text NOT NULL,
    signal text NOT NULL,
    value double precision NOT NULL,
    unit text,
    source_timestamp timestamp with time zone NOT NULL,
    received_at timestamp with time zone NOT NULL,
    source text NOT NULL,
    enqueued_at timestamp with time zone DEFAULT now() NOT NULL
);`);
    await q.query(`CREATE SEQUENCE public.griddb_mirror_queue_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;`);
    await q.query(`ALTER SEQUENCE public.griddb_mirror_queue_id_seq OWNED BY public.griddb_mirror_queue.id;`);
    await q.query(`CREATE TABLE public.telemetry_reading (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    imei text NOT NULL,
    signal text NOT NULL,
    value double precision NOT NULL,
    unit text,
    source_timestamp timestamp with time zone NOT NULL,
    received_at timestamp with time zone DEFAULT now() NOT NULL,
    source text DEFAULT 'live'::text NOT NULL
)
PARTITION BY RANGE (source_timestamp);`);
    await q.query(`ALTER TABLE ONLY public.griddb_mirror_queue ALTER COLUMN id SET DEFAULT nextval('public.griddb_mirror_queue_id_seq'::regclass);`);
    await q.query(`ALTER TABLE ONLY public.griddb_backfill
    ADD CONSTRAINT griddb_backfill_pkey PRIMARY KEY (month);`);
    await q.query(`ALTER TABLE ONLY public.griddb_mirror_queue
    ADD CONSTRAINT griddb_mirror_queue_pkey PRIMARY KEY (id);`);
    await q.query(`ALTER TABLE ONLY public.telemetry_reading
    ADD CONSTRAINT telemetry_reading_pkey PRIMARY KEY (id, source_timestamp);`);
    await q.query(`CREATE INDEX ix_telemetry_reading_lookup ON ONLY public.telemetry_reading USING btree (tenant_id, imei, signal, source_timestamp);`);
    await q.query(`CREATE UNIQUE INDEX uq_telemetry_reading_dedupe ON ONLY public.telemetry_reading USING btree (imei, signal, source_timestamp);`);
    await q.query(`ALTER TABLE public.griddb_mirror_queue ENABLE ROW LEVEL SECURITY;`);
    await q.query(`ALTER TABLE public.telemetry_reading ENABLE ROW LEVEL SECURITY;`);
    await q.query(`CREATE POLICY tenant_isolation ON public.griddb_mirror_queue USING (((current_setting('ta.bypass'::text, true) = 'on'::text) OR (tenant_id = current_setting('ta.tenant_id'::text, true)))) WITH CHECK ((current_setting('ta.bypass'::text, true) = 'on'::text));`);
    await q.query(`CREATE POLICY tenant_isolation ON public.telemetry_reading USING (((current_setting('ta.bypass'::text, true) = 'on'::text) OR (tenant_id = current_setting('ta.tenant_id'::text, true)))) WITH CHECK (((current_setting('ta.bypass'::text, true) = 'on'::text) OR (tenant_id = current_setting('ta.tenant_id'::text, true))));`);
    await q.query(`GRANT SELECT,UPDATE ON TABLE public.griddb_backfill TO ta_app;`);
    await q.query(`GRANT SELECT,DELETE ON TABLE public.griddb_mirror_queue TO ta_app;`);
    await q.query(`GRANT UPDATE(enqueued_at) ON TABLE public.griddb_mirror_queue TO ta_app;`);
    await q.query(`GRANT USAGE ON SEQUENCE public.griddb_mirror_queue_id_seq TO ta_app;`);
    await q.query(`GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.telemetry_reading TO ta_app;`);
    await q.query(`GRANT SELECT ON TABLE public.telemetry_reading TO ta_eval;`);
    await q.query(`ALTER TABLE ONLY public.griddb_mirror_queue FORCE ROW LEVEL SECURITY;`);
    await q.query(`ALTER TABLE ONLY public.telemetry_reading FORCE ROW LEVEL SECURITY;`);
    await q.query(`CREATE OR REPLACE FUNCTION public.drop_archived_telemetry_partition(p_month date)
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
 SET "ta.bypass" TO 'on'
AS $function$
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
             WHERE a."tenant_id" = r."tenant_id" AND a."month" = p_month AND a."verified_at" IS NOT NULL AND a."store" = 'postgres'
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
             WHERE a."tenant_id" = r."tenant_id" AND a."month" = p_month AND a."verified_at" IS NOT NULL AND a."store" = 'postgres'
             ORDER BY a."part" DESC LIMIT 1));
        END LOOP;

        EXECUTE format('ALTER TABLE "telemetry_reading" DETACH PARTITION %I', v_name);
        EXECUTE format('DROP TABLE %I', v_name);
        INSERT INTO "telemetry_partition_drop" ("partition_name", "month", "rows_dropped", "proved_by")
          VALUES (v_name, p_month, v_total, v_proof);
        RETURN v_total;
      END $function$;`);
    await q.query(`CREATE OR REPLACE FUNCTION public.ensure_telemetry_partition(p_month date)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
      DECLARE
        v_start date := date_trunc('month', p_month)::date;
        v_end   date := (date_trunc('month', p_month) + interval '1 month')::date;
        v_name  text := 'telemetry_reading_' || to_char(v_start, 'YYYY_MM');
      BEGIN
        IF to_regclass('public.' || quote_ident(v_name)) IS NOT NULL THEN
          RETURN v_name;
        END IF;

        BEGIN
          EXECUTE format(
            'CREATE TABLE %I PARTITION OF "telemetry_reading" FOR VALUES FROM (%L) TO (%L)',
            v_name, v_start, v_end);
        EXCEPTION WHEN duplicate_table THEN
          RETURN v_name;
        END;

        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', v_name);
        EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', v_name);
        EXECUTE format($p$
          CREATE POLICY "tenant_isolation" ON %I
            USING (
              current_setting('ta.bypass', true) = 'on'
              OR "tenant_id" = current_setting('ta.tenant_id', true)
            )
            WITH CHECK (
              current_setting('ta.bypass', true) = 'on'
              OR "tenant_id" = current_setting('ta.tenant_id', true)
            )$p$, v_name);
        EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO "ta_app"', v_name);

        RETURN v_name;
      END;
      $function$;`);
    await q.query(`CREATE OR REPLACE FUNCTION public.griddb_backfill_request(first_month date, last_month date)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
      DECLARE n integer;
      BEGIN
        INSERT INTO griddb_backfill (month)
        SELECT generate_series(date_trunc('month', first_month), date_trunc('month', last_month), interval '1 month')::date
        ON CONFLICT (month) DO NOTHING;
        GET DIAGNOSTICS n = ROW_COUNT;
        RETURN n;
      END $function$;`);
    await q.query(`CREATE OR REPLACE FUNCTION public.griddb_mirror_enqueue()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
 SET "ta.bypass" TO 'on'
AS $function$
      BEGIN
        IF EXISTS (SELECT 1 FROM griddb_mirror_state WHERE heartbeat_at > now() - interval '10 minutes') THEN
          INSERT INTO griddb_mirror_queue (tenant_id, imei, signal, value, unit, source_timestamp, received_at, source)
          SELECT tenant_id, imei, signal, value, unit, source_timestamp, received_at, source FROM inserted;
        END IF;
        RETURN NULL;
      END $function$;`);
    await q.query(`CREATE OR REPLACE FUNCTION public.griddb_mirror_requeue(since timestamp with time zone)
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
 SET "ta.bypass" TO 'on'
AS $function$
      DECLARE n bigint;
      BEGIN
        INSERT INTO griddb_mirror_queue (tenant_id, imei, signal, value, unit, source_timestamp, received_at, source)
        SELECT tenant_id, imei, signal, value, unit, source_timestamp, received_at, source
          FROM telemetry_reading WHERE received_at >= since;
        GET DIAGNOSTICS n = ROW_COUNT;
        RETURN n;
      END $function$;`);
    await q.query(`CREATE OR REPLACE FUNCTION public.telemetry_series_rebuild()
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
 SET "ta.bypass" TO 'on'
AS $function$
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
      END $function$;`);
    await q.query(`REVOKE ALL ON FUNCTION public.griddb_backfill_request(date, date) FROM PUBLIC`);
    await q.query(`REVOKE ALL ON FUNCTION public.griddb_mirror_requeue(timestamp with time zone) FROM PUBLIC`);
    await q.query(`REVOKE ALL ON FUNCTION public.telemetry_series_rebuild() FROM PUBLIC`);
    await q.query(`REVOKE ALL ON FUNCTION public.drop_archived_telemetry_partition(date) FROM PUBLIC`);
    await q.query(`GRANT EXECUTE ON FUNCTION public.drop_archived_telemetry_partition(date) TO "ta_app"`);
    await q.query(`CREATE TRIGGER tr_telemetry_reading_griddb_mirror AFTER INSERT ON public.telemetry_reading REFERENCING NEW TABLE AS inserted FOR EACH STATEMENT EXECUTE FUNCTION public.griddb_mirror_enqueue()`);
    await q.query(`CREATE TRIGGER tr_telemetry_reading_griddb_mirror_update AFTER UPDATE ON public.telemetry_reading REFERENCING NEW TABLE AS inserted FOR EACH STATEMENT EXECUTE FUNCTION public.griddb_mirror_enqueue()`);
    // The months TelemetryPartitioning1758030000000 builds: two back, twelve ahead.
    await q.query(`
      DO $$
      DECLARE m date := (date_trunc('month', now()) - interval '2 months')::date;
      BEGIN
        WHILE m <= (date_trunc('month', now()) + interval '12 months')::date LOOP
          PERFORM ensure_telemetry_partition(m);
          m := (m + interval '1 month')::date;
        END LOOP;
      END $$`);
  }
}
