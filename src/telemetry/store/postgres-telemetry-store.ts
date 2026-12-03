import { EntityManager } from 'typeorm';
import { TelemetryReading } from '../telemetry-reading.entity';
import {
  BucketAggregate, MachineRef, NewReading, Queryable, Reading, TelemetrySegment, TelemetryStore,
} from './telemetry-store';

const segmentParams = (segments: TelemetrySegment[]) => [
  segments.map((s) => s.signal), segments.map((s) => s.imei),
  segments.map((s) => s.from), segments.map((s) => s.to),
];

const latestParams = (tenantId: string, segments: TelemetrySegment[], at: Date) => [
  tenantId, ...segmentParams(segments), new Date(Math.min(...segments.map((s) => s.from.getTime()))), at,
];

/** The segments joined as a set, so one query reads every (signal, device, window). */
const SEGMENTS_JOIN = `
  JOIN unnest($2::text[], $3::text[], $4::timestamptz[], $5::timestamptz[]) AS seg(signal, imei, seg_from, seg_to)
    ON r."signal" = seg.signal AND r."imei" = seg.imei
   AND r."source_timestamp" >= seg.seg_from AND (seg.seg_to IS NULL OR r."source_timestamp" < seg.seg_to)`;

/**
 * One query per `(imei[], signal[], window)`, never per signal (task QCE2 §3) —
 * a plan referencing several signals, or a page asking for twenty KPIs, shares
 * this single round trip rather than issuing one per widget.
 *
 * `source_timestamp` is bound on both ends so the partition-pruning QPART1 built
 * actually fires — see `explainPartitions` below, which is how that claim is
 * checked rather than assumed.
 */
export class PostgresTelemetryStore implements TelemetryStore {
  private static readonly QUERY = `
    SELECT "signal", "value", "source_timestamp" AS at
      FROM "telemetry_reading"
     WHERE "tenant_id" = $1 AND "imei" = ANY($2::text[]) AND "signal" = ANY($3::text[])
       AND "source_timestamp" >= $4 AND "source_timestamp" <= $5
     ORDER BY "signal", "source_timestamp" ASC`;

  async read(
    m: Queryable, tenantId: string, imeis: string[], signals: string[], from: Date, to: Date,
  ): Promise<Map<string, Reading[]>> {
    const bySignal = new Map<string, Reading[]>();
    if (!imeis.length || !signals.length) return bySignal;

    const rows: { signal: string; value: string; at: Date }[] = await m.query(
      PostgresTelemetryStore.QUERY, [tenantId, imeis, signals, from, to],
    );
    for (const r of rows) {
      const list = bySignal.get(r.signal) ?? [];
      list.push({ at: new Date(r.at), value: Number(r.value) });
      bySignal.set(r.signal, list);
    }
    return bySignal;
  }

  /**
   * The single latest reading per signal, unbounded on the early side (task
   * Q08S s3) — deliberately not window-bound, which is what makes it able to
   * tell `stale` (readings exist, none recently) apart from `no_readings`
   * (none ever). `read()`'s window-bound query cannot answer this: a reading
   * older than the window's lower bound is invisible to it, which is exactly
   * the conflation this method exists to avoid. One `DISTINCT ON` per
   * evaluation, not one per signal.
   */
  async latestPerSignal(
    m: Queryable, tenantId: string, imeis: string[], signals: string[],
  ): Promise<Map<string, Date>> {
    const result = new Map<string, Date>();
    if (!imeis.length || !signals.length) return result;
    const rows: { signal: string; latest: Date }[] = await m.query(
      `SELECT DISTINCT ON ("signal") "signal", "source_timestamp" AS latest
         FROM "telemetry_reading"
        WHERE "tenant_id" = $1 AND "imei" = ANY($2::text[]) AND "signal" = ANY($3::text[])
        ORDER BY "signal", "source_timestamp" DESC`,
      [tenantId, imeis, signals],
    );
    for (const r of rows) result.set(r.signal, new Date(r.latest));
    return result;
  }

  private static readonly BUCKETED_QUERY = `
    SELECT "signal",
           to_timestamp(floor(extract(epoch from "source_timestamp") / $4::double precision) * $4::double precision)
             AS bucket,
           avg("value") AS avg, min("value") AS min, max("value") AS max, sum("value") AS sum,
           count(*) AS count,
           (array_agg("value" ORDER BY "source_timestamp" ASC))[1] AS first,
           (array_agg("value" ORDER BY "source_timestamp" DESC))[1] AS last
      FROM "telemetry_reading"
     WHERE "tenant_id" = $1 AND "imei" = ANY($2::text[]) AND "signal" = ANY($3::text[])
       AND "source_timestamp" >= $5 AND "source_timestamp" <= $6
     GROUP BY "signal", bucket
     ORDER BY "signal", bucket ASC`;

  /**
   * One bucket per signal per `bucketSeconds`, aggregated in the database
   * (task QCE2.1 §3) — never fetch every raw reading and bucket in Node, which
   * would move a whole window of rows across the wire to throw most of them
   * away. `source_timestamp` stays bound on both ends inside the same scan the
   * bucketing runs over, so partition pruning still fires — see
   * `explainBucketed`, which is how that claim is checked, not assumed.
   *
   * All seven per-bucket aggregates are computed unconditionally; the caller
   * picks which column answers its plan's own outer operator (§3's "aggregation
   * inside a bucket uses the plan's own operator") rather than this method
   * guessing which one matters.
   */
  async readBucketed(
    m: Queryable, tenantId: string, imeis: string[], signals: string[],
    bucketSeconds: number, from: Date, to: Date,
  ): Promise<Map<string, BucketAggregate[]>> {
    const bySignal = new Map<string, BucketAggregate[]>();
    if (!imeis.length || !signals.length) return bySignal;

    const rows: {
      signal: string; bucket: Date; avg: string; min: string; max: string;
      sum: string; count: string; first: string; last: string;
    }[] = await m.query(
      PostgresTelemetryStore.BUCKETED_QUERY, [tenantId, imeis, signals, bucketSeconds, from, to],
    );
    for (const r of rows) {
      const list = bySignal.get(r.signal) ?? [];
      list.push({
        bucket: new Date(r.bucket), avg: Number(r.avg), min: Number(r.min), max: Number(r.max),
        sum: Number(r.sum), count: Number(r.count), first: Number(r.first), last: Number(r.last),
      });
      bySignal.set(r.signal, list);
    }
    return bySignal;
  }

  // ------------------------------------------------- by binding (QFIX-DEVICES)
  // The same three reads, keyed by the signal's bindings instead of a device list.
  // A device list answers "which devices are on this machine now"; a binding answers
  // "which device produced this signal on this machine, and when" — the only form
  // that attributes history correctly when a device moves between machines.
  // `source_timestamp` stays bound on both ends of the outer scan, so pruning fires.

  async readSegments(
    m: Queryable, tenantId: string, segments: TelemetrySegment[], from: Date, to: Date,
  ): Promise<Map<string, Reading[]>> {
    const bySignal = new Map<string, Reading[]>();
    if (!segments.length) return bySignal;
    const rows: { signal: string; value: string; at: Date }[] = await m.query(
      `SELECT r."signal", r."value", r."source_timestamp" AS at
         FROM "telemetry_reading" r ${SEGMENTS_JOIN}
        WHERE r."tenant_id" = $1 AND r."source_timestamp" >= $6 AND r."source_timestamp" <= $7
        ORDER BY r."signal", r."source_timestamp" ASC`,
      [tenantId, ...segmentParams(segments), from, to],
    );
    for (const r of rows) {
      const list = bySignal.get(r.signal) ?? [];
      list.push({ at: new Date(r.at), value: Number(r.value) });
      bySignal.set(r.signal, list);
    }
    return bySignal;
  }

  /**
   * One index probe per segment (task QPERF-COVERAGE): the newest reading inside it,
   * then the newest across a signal's segments — a signal moved between devices has
   * several.
   *
   * It used to join every reading in the segments and sort them to keep one per
   * signal: 77,766 rows sorted for 6 on one demo machine, and growing with every day of
   * history. Walking `ix_telemetry_reading_lookup` backwards and stopping at the first
   * row reads one row per segment however long the machine has been reporting.
   *
   * The upper bound is `< COALESCE(seg_to, 'infinity')`, not `seg_to IS NULL OR ...`:
   * the OR form cannot bound the index scan, so a closed segment on a device still
   * reporting elsewhere would walk back through every later reading to find its own.
   * `$6`/`$7` stay as plain bounds so the planner prunes partitions outside the
   * bindings, as the other two queries here do.
   */
  private static readonly LATEST_QUERY = `
    SELECT seg.signal, max(latest.ts) AS latest
      FROM unnest($2::text[], $3::text[], $4::timestamptz[], $5::timestamptz[]) AS seg(signal, imei, seg_from, seg_to)
      CROSS JOIN LATERAL (
        SELECT r."source_timestamp" AS ts
          FROM "telemetry_reading" r
         WHERE r."tenant_id" = $1 AND r."imei" = seg.imei AND r."signal" = seg.signal
           AND r."source_timestamp" >= seg.seg_from
           AND r."source_timestamp" < COALESCE(seg.seg_to, 'infinity'::timestamptz)
           AND r."source_timestamp" >= $6 AND r."source_timestamp" <= $7
         ORDER BY r."source_timestamp" DESC
         LIMIT 1
      ) latest
     GROUP BY seg.signal`;

  /** The latest reading per signal that this machine's bindings account for, up to
   * `at` — bounded below by the earliest binding, because a device's readings from
   * before it was fitted here belong to the machine it was on then. */
  async latestPerSignalInSegments(
    m: Queryable, tenantId: string, segments: TelemetrySegment[], at: Date,
  ): Promise<Map<string, Date>> {
    const result = new Map<string, Date>();
    if (!segments.length) return result;
    const rows: { signal: string; latest: Date }[] = await m.query(
      PostgresTelemetryStore.LATEST_QUERY, latestParams(tenantId, segments, at),
    );
    for (const r of rows) result.set(r.signal, new Date(r.latest));
    return result;
  }

  /** `EXPLAIN (ANALYZE, BUFFERS)` of exactly what `latestPerSignalInSegments` issues —
   * how the spec shows the work is one probe per segment rather than asserting a time. */
  async explainLatest(
    m: Queryable, tenantId: string, segments: TelemetrySegment[], at: Date,
  ): Promise<string> {
    const rows: { 'QUERY PLAN': string }[] = await m.query(
      `EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT) ${PostgresTelemetryStore.LATEST_QUERY}`, latestParams(tenantId, segments, at),
    );
    return rows.map((r) => r['QUERY PLAN']).join('\n');
  }

  async readBucketedSegments(
    m: Queryable, tenantId: string, segments: TelemetrySegment[],
    bucketSeconds: number, from: Date, to: Date,
  ): Promise<Map<string, BucketAggregate[]>> {
    const bySignal = new Map<string, BucketAggregate[]>();
    if (!segments.length) return bySignal;
    const rows: {
      signal: string; bucket: Date; avg: string; min: string; max: string;
      sum: string; count: string; first: string; last: string;
    }[] = await m.query(
      `SELECT r."signal",
              to_timestamp(floor(extract(epoch from r."source_timestamp") / $8::double precision) * $8::double precision)
                AS bucket,
              avg(r."value") AS avg, min(r."value") AS min, max(r."value") AS max, sum(r."value") AS sum,
              count(*) AS count,
              (array_agg(r."value" ORDER BY r."source_timestamp" ASC))[1] AS first,
              (array_agg(r."value" ORDER BY r."source_timestamp" DESC))[1] AS last
         FROM "telemetry_reading" r ${SEGMENTS_JOIN}
        WHERE r."tenant_id" = $1 AND r."source_timestamp" >= $6 AND r."source_timestamp" <= $7
        GROUP BY r."signal", bucket
        ORDER BY r."signal", bucket ASC`,
      [tenantId, ...segmentParams(segments), from, to, bucketSeconds],
    );
    for (const r of rows) {
      const list = bySignal.get(r.signal) ?? [];
      list.push({
        bucket: new Date(r.bucket), avg: Number(r.avg), min: Number(r.min), max: Number(r.max),
        sum: Number(r.sum), count: Number(r.count), first: Number(r.first), last: Number(r.last),
      });
      bySignal.set(r.signal, list);
    }
    return bySignal;
  }

  /** Same partition-pruning check as `explainPartitions`, for the bucketed
   * query (task QCE2.1 §6). */
  async explainBucketed(
    m: Queryable, tenantId: string, imeis: string[], signals: string[],
    bucketSeconds: number, from: Date, to: Date,
  ): Promise<{ partitions: string[]; planText: string }> {
    const rows: { 'QUERY PLAN': string }[] = await m.query(
      `EXPLAIN (FORMAT TEXT) ${PostgresTelemetryStore.BUCKETED_QUERY}`,
      [tenantId, imeis, signals, bucketSeconds, from, to],
    );
    const planText = rows.map((r) => r['QUERY PLAN']).join('\n');
    const partitions = [...new Set(
      [...planText.matchAll(/telemetry_reading_(\d{4}_\d{2})/g)].map((m2) => m2[1]),
    )].sort();
    return { partitions, planText };
  }

  /** Runs `EXPLAIN` on the exact query `read()` issues and names which monthly
   * partitions it touched — reported in QCE2's §3, not assumed from the shape of
   * the SQL. A query that touches every partition is a pruning bug, not a detail
   * to note in passing. */
  async explainPartitions(
    m: Queryable, tenantId: string, imeis: string[], signals: string[], from: Date, to: Date,
  ): Promise<{ partitions: string[]; planText: string }> {
    const rows: { 'QUERY PLAN': string }[] = await m.query(
      `EXPLAIN (FORMAT TEXT) ${PostgresTelemetryStore.QUERY}`,
      [tenantId, imeis, signals, from, to],
    );
    const planText = rows.map((r) => r['QUERY PLAN']).join('\n');
    const partitions = [...new Set(
      [...planText.matchAll(/telemetry_reading_(\d{4}_\d{2})/g)].map((m2) => m2[1]),
    )].sort();
    return { partitions, planText };
  }

  /**
   * Every reading the segments account for, with the logger that sent it (task QGEN1):
   * what historical replay windows, read once for the whole replay rather than once per
   * shift. The logger matters because a threshold rule groups by it (D34).
   */
  private static readonly SEGMENT_ROWS_QUERY = `
    SELECT r."imei", r."signal", r."value", r."unit", r."source_timestamp" AS at
      FROM "telemetry_reading" r ${SEGMENTS_JOIN}
     WHERE r."tenant_id" = $1 AND r."source_timestamp" >= $6 AND r."source_timestamp" <= $7
     ORDER BY r."source_timestamp" ASC`;

  async readSegmentRows(
    m: Queryable, tenantId: string, segments: TelemetrySegment[], from: Date, to: Date,
  ): Promise<{ imei: string; signal: string; value: number; unit: string | null; at: Date }[]> {
    if (!segments.length) return [];
    const rows: { imei: string; signal: string; value: string; unit: string | null; at: Date }[] = await m.query(
      PostgresTelemetryStore.SEGMENT_ROWS_QUERY, [tenantId, ...segmentParams(segments), from, to],
    );
    return rows.map((r) => ({ imei: r.imei, signal: r.signal, value: Number(r.value), unit: r.unit, at: new Date(r.at) }));
  }

  /** The partitions `readSegmentRows` touches for these bounds — checked, not assumed. */
  async explainSegmentRows(
    m: Queryable, tenantId: string, segments: TelemetrySegment[], from: Date, to: Date,
  ): Promise<{ partitions: string[]; planText: string }> {
    const rows: { 'QUERY PLAN': string }[] = await m.query(
      `EXPLAIN (FORMAT TEXT) ${PostgresTelemetryStore.SEGMENT_ROWS_QUERY}`, [tenantId, ...segmentParams(segments), from, to],
    );
    const planText = rows.map((r) => r['QUERY PLAN']).join('\n');
    const partitions = [...new Set(
      [...planText.matchAll(/telemetry_reading_(\d{4}_\d{2})/g)].map((m2) => m2[1]),
    )].sort();
    return { partitions, planText };
  }

  // ------------------------------------------------- newest values
  // Each statement below moved here unchanged from the caller named on it (task QGDB2).

  /** The machine's live strip (`page/live-machine.ts`): the newest reading per device and signal. */
  async latestPerDeviceSignal<T>(m: Queryable, tenantId: string, imeis: string[], since: Date): Promise<T[]> {
    return m.query(
      `SELECT DISTINCT ON (imei, signal) imei, signal, unit, value, source_timestamp AS at
         FROM "telemetry_reading"
        WHERE tenant_id = $1 AND imei = ANY($2::text[]) AND source_timestamp > $3
        ORDER BY imei, signal, source_timestamp DESC`,
      [tenantId, imeis, since],
    );
  }

  /** Where each device last said it was (`geofence/fleet-status.service.ts`). */
  async latestPositions<T>(m: Queryable, tenantId: string, imeis: string[], since: Date, until: Date): Promise<T[]> {
    return m.query(
      `SELECT DISTINCT ON (imei, signal) imei, signal, value, source_timestamp AS at
         FROM telemetry_reading
        WHERE tenant_id = $1 AND imei = ANY($2::text[]) AND signal IN ('latitude', 'longitude')
          AND source_timestamp > $3 AND source_timestamp <= $4
        ORDER BY imei, signal, source_timestamp DESC`,
      [tenantId, imeis, since, until],
    );
  }

  /**
   * One row per signal, the most recent by the logger's clock (`prediction.service.ts`).
   * DISTINCT ON is the reason this is raw SQL: the alternative is a query per signal,
   * which is fine on a fixture and is a hundred round trips on a real asset.
   */
  async latestValuePerSignal<T>(m: Queryable, tenantId: string, imeis: string[], signals: string[]): Promise<T[]> {
    return m.query(
      `SELECT DISTINCT ON ("signal") "signal", "value", "source_timestamp", "source"
         FROM "telemetry_reading"
        WHERE "tenant_id" = $1 AND "imei" = ANY($2::text[]) AND "signal" = ANY($3::text[])
        ORDER BY "signal", "source_timestamp" DESC`,
      [tenantId, imeis, signals],
    );
  }

  /** The site twin's newest value per machine and role, through its bindings (`page.service.ts`). */
  async latestPerBoundRole<T>(m: Queryable, tenantId: string, machines: MachineRef[], at: Date, roles: string[]): Promise<T[]> {
    return m.query(
      `SELECT DISTINCT ON (b.source_system, b.external_id, b.measurement_role)
              b.source_system, b.external_id, b.measurement_role AS role, r.value, r.source_timestamp
         FROM signal_binding_version b
         JOIN unnest($2::text[], $3::text[]) AS e(source_system, external_id)
           ON b.source_system = e.source_system AND b.external_id = e.external_id
         JOIN telemetry_reading r
           ON r.tenant_id = b.tenant_id AND r.imei = b.imei AND r.signal = b.signal_key
          AND r.source_timestamp >= b.valid_from AND (b.valid_to IS NULL OR r.source_timestamp < b.valid_to)
          AND r.source_timestamp <= $4
        WHERE b.tenant_id = $1 AND b.measurement_role = ANY($5::text[]) AND b.is_primary AND b.status = 'active'
          AND b.imei IS NOT NULL AND b.component_id = ''
        ORDER BY b.source_system, b.external_id, b.measurement_role, r.source_timestamp DESC`,
      [tenantId, machines.map((r) => r.sourceSystem), machines.map((r) => r.externalId), at, roles],
    );
  }

  /**
   * The newest reading of one signal per machine (`service-forecast.service.ts`), through
   * the bindings (task QFIX-DEVICES-2): an hour-meter reading belongs to the machine its
   * device was bound to when it was taken, so a logger moved between machines does not
   * carry one machine's hours onto the other.
   */
  async latestBoundSignalPerMachine<T>(m: Queryable, tenantId: string, signal: string): Promise<T[]> {
    return m.query(
      `SELECT DISTINCT ON (b."external_id")
              b."external_id" AS external_id, r."value", r."source_timestamp"
         FROM "telemetry_reading" r
         JOIN "signal_binding_version" b
           ON b."imei" = r."imei" AND b."tenant_id" = r."tenant_id"
          AND b."is_primary" AND b."status" = 'active'
          AND r."source_timestamp" >= b."valid_from"
          AND (b."valid_to" IS NULL OR r."source_timestamp" < b."valid_to")
        WHERE r."tenant_id" = $1 AND r."signal" = $2
        ORDER BY b."external_id", r."source_timestamp" DESC`,
      [tenantId, signal],
    );
  }

  /** The oldest reading any of these devices sent (`recommendation.service.ts`). */
  async firstReadingAt(m: EntityManager, tenantId: string, imeis: string[]): Promise<Date | null> {
    const [row] = await m.getRepository(TelemetryReading).find({
      where: imeis.map((imei) => ({ imei, tenantId })),
      order: { sourceTimestamp: 'ASC' },
      take: 1,
    });
    return row?.sourceTimestamp ?? null;
  }

  // ------------------------------------------------- windows and aggregates

  /** A baseline's statistics per signal (`prediction/services/baseline.service.ts`). */
  async baselineAggregates<T>(
    m: Queryable, tenantId: string, imeis: string[], from: Date, to: Date, machine: MachineRef,
    periods: { start: Date; end: Date }[] | null,
  ): Promise<T[]> {
    return m.query(
      `SELECT "signal",
              avg("value")                                            AS mean,
              coalesce(stddev_samp("value"), 0)                        AS stddev,
              count(*)::int                                            AS sample_count,
              min("source_timestamp")                                  AS first_at,
              max("source_timestamp")                                  AS last_at,
              count(DISTINCT date_trunc('day', "source_timestamp"))::int AS days_with_data,
              count(*) FILTER (WHERE "source" = 'live')::int            AS live_count,
              count(*) FILTER (WHERE "source" <> 'live')::int           AS other_count
         FROM "telemetry_reading" r
        WHERE r."tenant_id" = $1
          AND r."imei" = ANY($2::text[])
          AND r."source_timestamp" >= $3
          AND r."source_timestamp" <= $4
          -- Only while a binding had the device on this machine (task QFIX-DEVICES-2):
          -- a logger moved here mid-window brings none of its earlier readings.
          AND EXISTS (
            SELECT 1 FROM "signal_binding_version" b
             WHERE b."tenant_id" = r."tenant_id" AND b."imei" = r."imei"
               AND b."source_system" = $5 AND b."external_id" = $6
               AND b."is_primary" AND b."status" = 'active'
               AND r."source_timestamp" >= b."valid_from"
               AND (b."valid_to" IS NULL OR r."source_timestamp" < b."valid_to"))
          -- Inside an operating period, when there is a schedule to say what that is.
          AND ($7::timestamptz[] IS NULL OR EXISTS (
            SELECT 1 FROM unnest($7::timestamptz[], $8::timestamptz[]) AS p(s, e)
             WHERE r."source_timestamp" >= p.s AND r."source_timestamp" < p.e))
        GROUP BY "signal"`,
      [tenantId, imeis, from, to, machine.sourceSystem, machine.externalId,
        periods && periods.map((p) => p.start), periods && periods.map((p) => p.end)],
    );
  }

  /** An influence model's window, oldest first and capped (`prediction.service.ts`). */
  async influenceWindow<T>(
    m: Queryable, tenantId: string, imeis: string[], signals: string[], from: Date, to: Date, cap: number,
  ): Promise<T[]> {
    return m.query(
      `SELECT "signal", "value", "source_timestamp", "source"
         FROM "telemetry_reading"
        WHERE "tenant_id" = $1 AND "imei" = ANY($2::text[]) AND "signal" = ANY($3::text[])
          AND "source_timestamp" > $4 AND "source_timestamp" <= $5
        ORDER BY "source_timestamp" ASC
        LIMIT ${cap}`,
      [tenantId, imeis, signals, from, to],
    );
  }

  /**
   * Buckets counted back from `to`, not aligned to the clock (`prediction.service.ts`):
   * each is dated by its newest reading, so the last point is the reading a verdict is about.
   */
  async bucketsBackFrom<T>(
    m: Queryable, tenantId: string, imeis: string[], signal: string, from: Date, to: Date, bucketSeconds: number,
  ): Promise<T[]> {
    return m.query(
      `SELECT max("source_timestamp") AS "at",
              avg("value")::float8 AS "avg", min("value")::float8 AS "min",
              max("value")::float8 AS "max", count(*)::int AS "count"
         FROM "telemetry_reading"
        WHERE "tenant_id" = $1 AND "imei" = ANY($2::text[]) AND "signal" = $3
          AND "source_timestamp" > $4 AND "source_timestamp" <= $5
        GROUP BY floor(extract(epoch FROM ($5::timestamptz - "source_timestamp")) / $6)
        ORDER BY 1`,
      [tenantId, imeis, signal, from, to, bucketSeconds],
    );
  }

  /**
   * A shift window's readings for one machine through its bindings (`shift/services/own-telemetry.ts`):
   * after `from`, up to and including `to`, oldest first and capped.
   */
  async boundWindow<T>(m: Queryable, tenantId: string, machine: MachineRef, from: Date, to: Date, cap: number): Promise<T[]> {
    return m.query(
      `SELECT r."imei", r."signal", r."value", r."unit", r."source_timestamp", r."source"
         FROM "telemetry_reading" r
        WHERE r."tenant_id" = $1
          AND r."source_timestamp" > $4 AND r."source_timestamp" <= $5
          AND EXISTS (
            SELECT 1 FROM "signal_binding_version" b
             WHERE b."tenant_id" = r."tenant_id" AND b."source_system" = $2 AND b."external_id" = $3
               AND b."imei" = r."imei"
               AND b."is_primary" AND b."status" = 'active'
               AND r."source_timestamp" >= b."valid_from"
               AND (b."valid_to" IS NULL OR r."source_timestamp" < b."valid_to"))
        ORDER BY r."source_timestamp"
        LIMIT ${cap}`,
      [tenantId, machine.sourceSystem, machine.externalId, from, to],
    );
  }

  /**
   * A machine's readings since a moment through its bindings, newest first and capped
   * (`intelligence/services/chain.service.ts`): a reading counts for this machine only
   * while a binding had its device here.
   */
  async boundSince<T>(m: Queryable, tenantId: string, machine: MachineRef, since: Date, cap: number): Promise<T[]> {
    return m.query(
      `SELECT r."signal", r."value", r."source_timestamp"
         FROM "telemetry_reading" r
        WHERE r."tenant_id" = $1
          AND EXISTS (
            SELECT 1 FROM "signal_binding_version" b
             WHERE b."tenant_id" = r."tenant_id" AND b."imei" = r."imei"
               AND b."source_system" = $2 AND b."external_id" = $3
               AND b."is_primary" AND b."status" = 'active'
               AND r."source_timestamp" >= b."valid_from"
               AND (b."valid_to" IS NULL OR r."source_timestamp" < b."valid_to"))
          AND r."source_timestamp" >= $4
        ORDER BY r."source_timestamp" DESC
        LIMIT ${cap}`,
      [tenantId, machine.sourceSystem, machine.externalId, since],
    );
  }

  /**
   * Readings that reached 2.0 after a watermark, by 2.0's own arrival clock, through the
   * machine's bindings (`shift/services/own-telemetry.ts`, G06's late arrivals).
   */
  async boundLateArrivals<T>(m: Queryable, tenantId: string, machine: MachineRef, since: Date, upTo: Date): Promise<T[]> {
    return m.query(
      `SELECT min(r."source_timestamp") AS earliest, max(r."received_at") AS seen_through, count(*)::int AS count
         FROM "telemetry_reading" r
        WHERE r."tenant_id" = $1
          AND r."received_at" > $4 AND r."received_at" <= $5
          AND EXISTS (
            SELECT 1 FROM "signal_binding_version" b
             WHERE b."tenant_id" = r."tenant_id" AND b."source_system" = $2 AND b."external_id" = $3
               AND b."imei" = r."imei"
               AND b."is_primary" AND b."status" = 'active'
               AND r."source_timestamp" >= b."valid_from"
               AND (b."valid_to" IS NULL OR r."source_timestamp" < b."valid_to"))`,
      [tenantId, machine.sourceSystem, machine.externalId, since, upTo],
    );
  }

  /** One device's readings in a window, oldest first (`motor-ingest.service.ts`, live alerts). */
  async deviceWindow<T>(m: Queryable, tenantId: string, imei: string, since: Date, until: Date): Promise<T[]> {
    return m.query(
      `SELECT "imei", "signal", "value"::float8 AS "value", "unit", "source_timestamp" AS "at"
         FROM "telemetry_reading"
        WHERE "tenant_id" = $1 AND "imei" = $2 AND "source_timestamp" > $3 AND "source_timestamp" <= $4
        ORDER BY "source_timestamp"`, [tenantId, imei, since, until],
    );
  }

  /** Starts in the hour ending at each minute (`motor-ingest.service.ts`, POC T8). */
  async startsInHourBefore<T>(m: Queryable, tenantId: string, imei: string, minutes: Date[]): Promise<T[]> {
    return m.query(
      `SELECT j."source_timestamp" AS "minute", coalesce(sum(t."value"), 0) AS "starts"
         FROM "telemetry_reading" j
         JOIN "telemetry_reading" t
           ON t."tenant_id" = j."tenant_id" AND t."imei" = j."imei" AND t."signal" = 'motor_starts'
          AND t."source_timestamp" > j."source_timestamp" - interval '60 minutes' AND t."source_timestamp" <= j."source_timestamp"
        WHERE j."tenant_id" = $1 AND j."imei" = $2 AND j."signal" = 'motor_starts'
          AND j."source_timestamp" = ANY($3::timestamptz[])
        GROUP BY j."source_timestamp"`,
      [tenantId, imei, minutes],
    );
  }

  /** Whether any of these accounts holds a simulated reading in the window (the two eval replays). */
  async anySimulated(m: Queryable, tenantIds: string[], from: Date, to: Date): Promise<boolean> {
    const rows = await m.query(`
      SELECT 1 FROM "telemetry_reading"
       WHERE "tenant_id" = ANY($1) AND "source" = 'simulated' AND "source_timestamp" >= $2 AND "source_timestamp" < $3
       LIMIT 1`, [tenantIds, from, to]);
    return rows.length > 0;
  }

  /** How many of these keys are already stored, by the dedupe key (`readings-import.service.ts`). */
  async countStored(m: Queryable, tenantId: string, imeis: string[], signals: string[], at: string[]): Promise<number> {
    const [row] = await m.query(
      `SELECT count(*)::int AS n
         FROM unnest($2::text[], $3::text[], $4::timestamptz[]) AS k(imei, signal, ts)
        WHERE EXISTS (SELECT 1 FROM "telemetry_reading" r
                       WHERE r."tenant_id" = $1 AND r."imei" = k.imei AND r."signal" = k.signal AND r."source_timestamp" = k.ts)`,
      [tenantId, imeis, signals, at],
    );
    return row.n;
  }

  /**
   * The site twin's engine-load devices (`site-twin/site-twin-demo.ts`): each machine's own
   * bound device, only for machines that reported their engine running in the last two minutes.
   */
  async twinEngineLoadTargets<T>(m: Queryable, tenantId: string, now: Date): Promise<T[]> {
    return m.query(
      `SELECT b.imei, b.signal_key, b.external_id
         FROM signal_binding_version b
         JOIN equipment_profile e ON e.tenant_id = b.tenant_id AND e.source_system = b.source_system AND e.external_id = b.external_id
        WHERE b.tenant_id = $1 AND b.measurement_role = 'engine_load' AND b.is_primary AND b.status = 'active'
          AND b.imei IS NOT NULL AND e.plant_id IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM signal_binding_version rs
              JOIN telemetry_reading r ON r.tenant_id = rs.tenant_id AND r.imei = rs.imei AND r.signal = rs.signal_key
             WHERE rs.tenant_id = b.tenant_id AND rs.source_system = b.source_system AND rs.external_id = b.external_id
               AND rs.measurement_role = 'engine_running_status' AND rs.is_primary AND rs.status = 'active'
               AND r.value <> 0 AND r.source_timestamp > $2::timestamptz - interval '2 minutes' AND r.source_timestamp <= $2)`,
      [tenantId, now],
    );
  }

  /** Seeds' "where did this device stop" (`seed-demo.ts`, `demo-geofence.ts`). */
  async newestReadingAt(
    m: Queryable, tenantId: string, imei: string, opts: { signals?: string[]; exceptSignals?: string[]; notAfter?: Date } = {},
  ): Promise<Date | null> {
    const [row] = await m.query(
      `SELECT max("source_timestamp") AS last FROM "telemetry_reading"
        WHERE "tenant_id" = $1 AND "imei" = $2
          AND ($3::text[] IS NULL OR "signal" = ANY($3::text[]))
          AND ($4::text[] IS NULL OR NOT ("signal" = ANY($4::text[])))
          AND ($5::timestamptz IS NULL OR "source_timestamp" <= $5)`,
      [tenantId, imei, opts.signals ?? null, opts.exceptSignals ?? null, opts.notAfter ?? null],
    );
    return row?.last ? new Date(row.last) : null;
  }

  // ------------------------------------------------- writes

  /** Ingest's, the seeds' and the import's rule: the unique index decides, not a prior read. */
  async insertReadings(m: Queryable, rows: NewReading[]): Promise<number> {
    if (!rows.length) return 0;
    const inserted: unknown[] = await m.query(
      `INSERT INTO "telemetry_reading" ("tenant_id", "imei", "signal", "value", "unit", "source_timestamp", "received_at", "source")
         ${ROWS}
       ON CONFLICT DO NOTHING
       RETURNING 1`,
      columns(rows),
    );
    return inserted.length;
  }

  /** An import's chunk; the duplicates are the rows `RETURNING` did not hand back (`readings-import.service.ts`). */
  async insertImported(
    m: Queryable, tenantId: string, receivedAt: Date, source: string,
    rows: { imeis: string[]; signals: string[]; values: number[]; units: (string | null)[]; at: string[] },
  ): Promise<number> {
    const inserted: unknown[] = await m.query(
      `INSERT INTO "telemetry_reading" ("tenant_id", "imei", "signal", "value", "unit", "source_timestamp", "received_at", "source")
         SELECT $1, imei, signal, value, unit, ts, $2, $3
           FROM unnest($4::text[], $5::text[], $6::double precision[], $7::text[], $8::timestamptz[])
                AS r(imei, signal, value, unit, ts)
       ON CONFLICT DO NOTHING
       RETURNING 1`,
      [tenantId, receivedAt, source, rows.imeis, rows.signals, rows.values, rows.units, rows.at],
    );
    return inserted.length;
  }

  /**
   * Motor ingest's minutes, written over what was there (`motor-ingest.service.ts`): a
   * minute's first write is a partial and the next pass completes it.
   */
  async upsertMinutes(m: Queryable, rows: NewReading[]): Promise<void> {
    if (!rows.length) return;
    await m.query(
      `INSERT INTO "telemetry_reading" ("tenant_id", "imei", "signal", "value", "unit", "source_timestamp", "received_at", "source")
         ${ROWS}
       ON CONFLICT ("imei", "signal", "source_timestamp") DO UPDATE
         SET "value" = EXCLUDED."value", "received_at" = EXCLUDED."received_at"`,
      columns(rows),
    );
  }

  /** Motor ingest's logger counters: two uploads in one minute add up, not replace (`motor-ingest.service.ts`). */
  async addToMinutes(m: Queryable, rows: NewReading[]): Promise<void> {
    if (!rows.length) return;
    await m.query(
      `INSERT INTO "telemetry_reading" ("tenant_id", "imei", "signal", "value", "unit", "source_timestamp", "received_at", "source")
         ${ROWS}
       ON CONFLICT ("imei", "signal", "source_timestamp") DO UPDATE
         SET "value" = "telemetry_reading"."value" + EXCLUDED."value", "received_at" = EXCLUDED."received_at"`,
      columns(rows),
    );
  }

  /** A site-twin demo machine's working value for one role (`site-twin/site-twin-demo.ts`). */
  async insertTwinReading(
    m: Queryable, tenantId: string, imei: string, signal: string, value: number, unit: string | null, at: Date,
  ): Promise<void> {
    await m.query(
      `INSERT INTO telemetry_reading (tenant_id, imei, signal, value, unit, source_timestamp, received_at, source)
       VALUES ($1, $2, $3, $4, $5, $6, $6, 'live') ON CONFLICT DO NOTHING`,
      [tenantId, imei, signal, value, unit, at],
    );
  }

  /** A site-twin demo machine's engine load, in percent (`site-twin/site-twin-demo.ts`). */
  async insertTwinLoad(m: Queryable, tenantId: string, imei: string, signal: string, value: number, at: Date): Promise<void> {
    await m.query(
      `INSERT INTO telemetry_reading (tenant_id, imei, signal, value, unit, source_timestamp, received_at, source)
       VALUES ($1, $2, $3, $4, '%', $5, $5, 'live') ON CONFLICT DO NOTHING`,
      [tenantId, imei, signal, value, at],
    );
  }

  async trimBefore(m: Queryable, tenantId: string, imei: string, before: Date): Promise<number> {
    const result = await m.query(
      `DELETE FROM "telemetry_reading" WHERE "tenant_id" = $1 AND "imei" = $2 AND "source_timestamp" < $3`,
      [tenantId, imei, before],
    );
    // TypeORM hands back [rows, count] for a DELETE on Postgres.
    return Array.isArray(result) ? Number(result[1] ?? 0) : 0;
  }
}

/** Column arrays for `unnest`, in the insert's column order. */
/**
 * Rows as the three writes above take them: each series once, and per row only its
 * series' index, value and times. Not eight arrays of one entry per row: node-postgres
 * quotes every element of a text array in JavaScript, and a top-up's 86,000 rows spent
 * about two seconds re-sending the same five strings (CI's `seed-demo-top-up` timed out
 * on it). Times go as ISO text, which costs a third of what formatting a `Date` does.
 * The caller's row order is kept, since writers sort for lock order.
 */
const ROWS = `SELECT k.tenant_id, k.imei, k.signal, r.value, k.unit, r.at, r.received, k.source
           FROM unnest($1::int[], $2::double precision[], $3::timestamptz[], $4::timestamptz[]) WITH ORDINALITY AS r(k, value, at, received, i)
           JOIN unnest($5::text[], $6::text[], $7::text[], $8::text[], $9::text[]) WITH ORDINALITY AS k(tenant_id, imei, signal, unit, source, n)
             ON k.n = r.k
          ORDER BY r.i`;

function columns(rows: NewReading[]): unknown[] {
  const series = new Map<string, number>();
  const keys: (string | null)[][] = [[], [], [], [], []];
  const index = rows.map((r) => {
    const id = JSON.stringify([r.tenantId, r.imei, r.signal, r.unit, r.source]);
    let n = series.get(id);
    if (n === undefined) {
      n = series.size + 1;
      series.set(id, n);
      [r.tenantId, r.imei, r.signal, r.unit, r.source].forEach((v, i) => keys[i].push(v ?? null));
    }
    return n;
  });
  return [
    index, rows.map((r) => r.value), rows.map((r) => r.at.toISOString()), rows.map((r) => r.receivedAt.toISOString()),
    ...keys,
  ];
}
