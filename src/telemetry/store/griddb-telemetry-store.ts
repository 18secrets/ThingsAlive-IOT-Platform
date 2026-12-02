import { SeriesBackend, SeriesKey, SeriesRow } from '../griddb/griddb-store';
import { BucketAggregate, Queryable, Reading, TelemetrySegment, TelemetryStore } from './telemetry-store';

/** A month of a series that the catalog says holds readings inside the asked window. */
interface SeriesMonth {
  imei: string;
  signal: string;
  month: Date;
  first_at: Date;
  last_at: Date;
}

/**
 * The methods this store answers from GridDB. Every other method of the port is passed
 * to the Postgres store it was built with, until QGDB3-read's second half moves it; the
 * comparing store checks only these, so a difference it logs is GridDB's, never a
 * pass-through's.
 */
export const GRIDDB_READ_METHODS = [
  'read', 'latestPerSignal', 'readBucketed', 'readSegments',
  'latestPerSignalInSegments', 'readBucketedSegments', 'readSegmentRows',
] as const;

/**
 * Raw readings from GridDB, everything else as before (D65, task QGDB3-read).
 *
 * Each method answers what its Postgres twin's SQL answers, bound for bound: the
 * inclusive and exclusive edges, the segment validity `[from, to)`, the bucket
 * arithmetic, and duplicates where two segments overlap, because the join there
 * duplicates too. The parity spec runs both stores over the same readings and compares.
 *
 * Which containers to read comes from `telemetry_series_month`, read through the
 * caller's session, so the tenant session's row-level policy decides which series this
 * tenant may see before GridDB is asked anything. GridDB itself has no such policy.
 */
export class GriddbTelemetryStore implements TelemetryStore {
  constructor(private readonly gd: SeriesBackend, private readonly pg: TelemetryStore) {}

  // ------------------------------------------------- KPI windows (task QCE2)

  async read(
    m: Queryable, tenantId: string, imeis: string[], signals: string[], from: Date, to: Date,
  ): Promise<Map<string, Reading[]>> {
    const bySignal = new Map<string, Reading[]>();
    if (!imeis.length || !signals.length) return bySignal;
    const rows = await this.rowsIn(m, tenantId, await this.months(m, tenantId, imeis, signals, from, to), from, to);
    for (const [signal, list] of groupBySignal(rows)) bySignal.set(signal, list.map(reading));
    return bySignal;
  }

  async latestPerSignal(m: Queryable, tenantId: string, imeis: string[], signals: string[]): Promise<Map<string, Date>> {
    const result = new Map<string, Date>();
    if (!imeis.length || !signals.length) return result;
    // The catalog's last_at is the newest reading's own timestamp; GridDB need not be asked.
    const rows: { signal: string; latest: Date }[] = await m.query(
      `SELECT "signal", max("last_at") AS latest FROM "telemetry_series_month"
        WHERE "tenant_id" = $1 AND "imei" = ANY($2::text[]) AND "signal" = ANY($3::text[])
        GROUP BY "signal" ORDER BY "signal"`,
      [tenantId, imeis, signals],
    );
    for (const r of rows) result.set(r.signal, new Date(r.latest));
    return result;
  }

  async readBucketed(
    m: Queryable, tenantId: string, imeis: string[], signals: string[], bucketSeconds: number, from: Date, to: Date,
  ): Promise<Map<string, BucketAggregate[]>> {
    if (!imeis.length || !signals.length) return new Map();
    const rows = await this.rowsIn(m, tenantId, await this.months(m, tenantId, imeis, signals, from, to), from, to);
    return bucketBySignal(rows, bucketSeconds);
  }

  async readSegments(
    m: Queryable, tenantId: string, segments: TelemetrySegment[], from: Date, to: Date,
  ): Promise<Map<string, Reading[]>> {
    const bySignal = new Map<string, Reading[]>();
    if (!segments.length) return bySignal;
    for (const [signal, list] of groupBySignal(await this.segmentRows(m, tenantId, segments, from, to))) {
      bySignal.set(signal, list.map(reading));
    }
    return bySignal;
  }

  async latestPerSignalInSegments(
    m: Queryable, tenantId: string, segments: TelemetrySegment[], at: Date,
  ): Promise<Map<string, Date>> {
    const result = new Map<string, Date>();
    if (!segments.length) return result;
    // The same bounds as LATEST_QUERY: inside the segment, after the earliest binding,
    // at or before `at`.
    const floor = new Date(Math.min(...segments.map((s) => s.from.getTime())));
    for (const s of segments) {
      const lo = maxDate(s.from, floor);
      // `< seg_to`: readings are millisecond-precise, so the last instant inside is seg_to - 1 ms.
      const hi = s.to && s.to.getTime() - 1 < at.getTime() ? new Date(s.to.getTime() - 1) : at;
      if (hi < lo) continue;
      const months = (await this.months(m, tenantId, [s.imei], [s.signal], lo, hi))
        .sort((a, b) => b.month.getTime() - a.month.getTime());
      for (const mo of months) {
        const row = await this.gd.newest(key(tenantId, mo), mo.month, lo, hi);
        if (row) {
          const held = result.get(s.signal);
          if (!held || row.at > held) result.set(s.signal, row.at);
          break;
        }
      }
    }
    return result;
  }

  async readBucketedSegments(
    m: Queryable, tenantId: string, segments: TelemetrySegment[], bucketSeconds: number, from: Date, to: Date,
  ): Promise<Map<string, BucketAggregate[]>> {
    if (!segments.length) return new Map();
    return bucketBySignal(await this.segmentRows(m, tenantId, segments, from, to), bucketSeconds);
  }

  async readSegmentRows(
    m: Queryable, tenantId: string, segments: TelemetrySegment[], from: Date, to: Date,
  ): Promise<{ imei: string; signal: string; value: number; unit: string | null; at: Date }[]> {
    if (!segments.length) return [];
    return (await this.segmentRows(m, tenantId, segments, from, to))
      .sort((a, b) => a.at.getTime() - b.at.getTime())
      .map((r) => ({ imei: r.imei, signal: r.signal, value: r.value, unit: r.unit, at: r.at }));
  }

  // ------------------------------------------------- not moved yet: Postgres answers

  latestPerDeviceSignal<T>(...a: Parameters<TelemetryStore['latestPerDeviceSignal']>): Promise<T[]> { return this.pg.latestPerDeviceSignal<T>(...a); }
  latestPositions<T>(...a: Parameters<TelemetryStore['latestPositions']>): Promise<T[]> { return this.pg.latestPositions<T>(...a); }
  latestValuePerSignal<T>(...a: Parameters<TelemetryStore['latestValuePerSignal']>): Promise<T[]> { return this.pg.latestValuePerSignal<T>(...a); }
  latestPerBoundRole<T>(...a: Parameters<TelemetryStore['latestPerBoundRole']>): Promise<T[]> { return this.pg.latestPerBoundRole<T>(...a); }
  latestBoundSignalPerMachine<T>(...a: Parameters<TelemetryStore['latestBoundSignalPerMachine']>): Promise<T[]> { return this.pg.latestBoundSignalPerMachine<T>(...a); }
  firstReadingAt(...a: Parameters<TelemetryStore['firstReadingAt']>): Promise<Date | null> { return this.pg.firstReadingAt(...a); }
  baselineAggregates<T>(...a: Parameters<TelemetryStore['baselineAggregates']>): Promise<T[]> { return this.pg.baselineAggregates<T>(...a); }
  influenceWindow<T>(...a: Parameters<TelemetryStore['influenceWindow']>): Promise<T[]> { return this.pg.influenceWindow<T>(...a); }
  bucketsBackFrom<T>(...a: Parameters<TelemetryStore['bucketsBackFrom']>): Promise<T[]> { return this.pg.bucketsBackFrom<T>(...a); }
  boundWindow<T>(...a: Parameters<TelemetryStore['boundWindow']>): Promise<T[]> { return this.pg.boundWindow<T>(...a); }
  boundSince<T>(...a: Parameters<TelemetryStore['boundSince']>): Promise<T[]> { return this.pg.boundSince<T>(...a); }
  boundLateArrivals<T>(...a: Parameters<TelemetryStore['boundLateArrivals']>): Promise<T[]> { return this.pg.boundLateArrivals<T>(...a); }
  deviceWindow<T>(...a: Parameters<TelemetryStore['deviceWindow']>): Promise<T[]> { return this.pg.deviceWindow<T>(...a); }
  startsInHourBefore<T>(...a: Parameters<TelemetryStore['startsInHourBefore']>): Promise<T[]> { return this.pg.startsInHourBefore<T>(...a); }
  anySimulated(...a: Parameters<TelemetryStore['anySimulated']>): Promise<boolean> { return this.pg.anySimulated(...a); }
  countStored(...a: Parameters<TelemetryStore['countStored']>): Promise<number> { return this.pg.countStored(...a); }
  twinEngineLoadTargets<T>(...a: Parameters<TelemetryStore['twinEngineLoadTargets']>): Promise<T[]> { return this.pg.twinEngineLoadTargets<T>(...a); }

  // Writes stay with Postgres until QGDB4: the mirror carries them to GridDB.
  insertImported(...a: Parameters<TelemetryStore['insertImported']>): Promise<number> { return this.pg.insertImported(...a); }
  upsertMinutes(...a: Parameters<TelemetryStore['upsertMinutes']>): Promise<void> { return this.pg.upsertMinutes(...a); }
  addToMinutes(...a: Parameters<TelemetryStore['addToMinutes']>): Promise<void> { return this.pg.addToMinutes(...a); }
  insertTwinReading(...a: Parameters<TelemetryStore['insertTwinReading']>): Promise<void> { return this.pg.insertTwinReading(...a); }
  insertTwinLoad(...a: Parameters<TelemetryStore['insertTwinLoad']>): Promise<void> { return this.pg.insertTwinLoad(...a); }

  // ------------------------------------------------- the two building blocks

  /** The months of these series that hold anything inside `[from, to]`. */
  private async months(
    m: Queryable, tenantId: string, imeis: string[], signals: string[], from: Date, to: Date,
  ): Promise<SeriesMonth[]> {
    const rows: SeriesMonth[] = await m.query(
      `SELECT "imei", "signal", "month", "first_at", "last_at" FROM "telemetry_series_month"
        WHERE "tenant_id" = $1 AND "imei" = ANY($2::text[]) AND "signal" = ANY($3::text[])
          AND "last_at" >= $4 AND "first_at" <= $5
        ORDER BY "imei", "signal", "month"`,
      [tenantId, imeis, signals, from, to],
    );
    // A date column arrives as local midnight; the container is named by the UTC month.
    return rows.map((r) => ({ ...r, month: utcMonth(r.month) }));
  }

  /** Every reading of these months inside `[from, to]`, tagged with its series. */
  private async rowsIn(m: Queryable, tenantId: string, months: SeriesMonth[], from: Date, to: Date): Promise<TaggedRow[]> {
    void m;
    const out: TaggedRow[] = [];
    for (const mo of months) {
      for (const r of await this.gd.window(key(tenantId, mo), mo.month, from, to)) out.push({ ...r, imei: mo.imei, signal: mo.signal });
    }
    return out;
  }

  /** What SEGMENTS_JOIN yields: each segment's readings inside the window, overlaps twice. */
  private async segmentRows(
    m: Queryable, tenantId: string, segments: TelemetrySegment[], from: Date, to: Date,
  ): Promise<TaggedRow[]> {
    const out: TaggedRow[] = [];
    for (const s of segments) {
      const lo = maxDate(s.from, from);
      if (to < lo) continue;
      const rows = await this.rowsIn(m, tenantId, await this.months(m, tenantId, [s.imei], [s.signal], lo, to), lo, to);
      for (const r of rows) if (!s.to || r.at < s.to) out.push(r);
    }
    return out;
  }
}

type TaggedRow = SeriesRow & { imei: string; signal: string };

const key = (tenantId: string, mo: { imei: string; signal: string }): SeriesKey => ({ tenantId, imei: mo.imei, signal: mo.signal });
const reading = (r: TaggedRow): Reading => ({ at: r.at, value: r.value });
const maxDate = (a: Date, b: Date) => (a > b ? a : b);

function utcMonth(d: Date | string): Date {
  if (typeof d === 'string') return new Date(`${d.slice(0, 10)}T00:00:00Z`);
  return new Date(Date.UTC(d.getFullYear(), d.getMonth(), 1));
}

/** Signal order, then time order, as `ORDER BY signal, source_timestamp` gives them. */
function groupBySignal(rows: TaggedRow[]): Map<string, TaggedRow[]> {
  const by = new Map<string, TaggedRow[]>();
  for (const r of [...rows].sort((a, b) => (a.signal < b.signal ? -1 : a.signal > b.signal ? 1 : a.at.getTime() - b.at.getTime()))) {
    const list = by.get(r.signal) ?? [];
    list.push(r);
    by.set(r.signal, list);
  }
  return by;
}

/**
 * BUCKETED_QUERY in Node: `to_timestamp(floor(epoch / b) * b)`, and the seven aggregates.
 * `first`/`last` are by reading time, as the `array_agg ... ORDER BY` there takes them.
 * Two devices' readings of one signal at the same instant are in no promised order in
 * that SQL; here they keep the order the series were read in. Neither is wrong, and the
 * comparison will report such a bucket as a difference.
 */
function bucketBySignal(rows: TaggedRow[], bucketSeconds: number): Map<string, BucketAggregate[]> {
  const out = new Map<string, BucketAggregate[]>();
  for (const [signal, list] of groupBySignal(rows)) {
    const buckets = new Map<number, TaggedRow[]>();
    for (const r of list) {
      const b = Math.floor(r.at.getTime() / 1000 / bucketSeconds) * bucketSeconds * 1000;
      buckets.set(b, [...(buckets.get(b) ?? []), r]);
    }
    out.set(signal, [...buckets.entries()].sort((a, b) => a[0] - b[0]).map(([b, rs]) => {
      const values = rs.map((r) => r.value);
      const sum = values.reduce((a, v) => a + v, 0);
      return {
        bucket: new Date(b), avg: sum / values.length, min: Math.min(...values), max: Math.max(...values),
        sum, count: values.length, first: rs[0].value, last: rs[rs.length - 1].value,
      };
    }));
  }
  return out;
}
