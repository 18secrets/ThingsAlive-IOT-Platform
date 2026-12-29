import { EntityManager } from 'typeorm';
import { containerName, ExpiryStore, MirrorReading, monthContainers, SeriesBackend, SeriesKey, SeriesRow, TelemetryWriteStore } from '../griddb/griddb-store';
import { BucketAggregate, MachineRef, NewReading, Queryable, Reading, TelemetrySegment, TelemetryStore } from './telemetry-store';

/** A month of a series that the catalog says holds readings inside the asked window. */
interface SeriesMonth {
  imei: string;
  signal: string;
  month: Date;
  first_at: Date;
  last_at: Date;
}

/** A catalog row with the account it belongs to, for the reads that span accounts. */
interface CatalogMonth extends SeriesMonth {
  tenant_id: string;
}

/** One binding's tenure of a device: `[valid_from, valid_to)`. */
interface Binding {
  imei: string;
  valid_from: Date;
  valid_to: Date | null;
}

/**
 * Every raw reading, read and written in GridDB (D65). Postgres holds none.
 *
 * Each method answers what the Postgres store's SQL answered before it was removed,
 * bound for bound: the inclusive and exclusive edges, the segment validity `[from, to)`,
 * the bucket arithmetic, and duplicates where two segments overlap, because the join
 * there duplicated too. The parity spec proved it against that store while both existed.
 *
 * Which containers to read comes from `telemetry_series_month`, read through the
 * caller's session, so the tenant session's row-level policy decides which series this
 * tenant may see before GridDB is asked anything. GridDB itself has no such policy.
 */
export class GriddbTelemetryStore implements TelemetryStore {
  constructor(
    private readonly gd: SeriesBackend & Partial<Pick<ExpiryStore, 'drop'>>,
    private readonly writer: TelemetryWriteStore,
  ) {}

  /**
   * `ask` for each item, answers in the items' order. Together when the backend says that
   * helps (`SeriesBackend.concurrent`), one after another when it does not.
   */
  private async each<I, O>(items: I[], ask: (item: I) => Promise<O>): Promise<O[]> {
    if (this.gd.concurrent) return Promise.all(items.map(ask));
    const out: O[] = [];
    for (const item of items) out.push(await ask(item));
    return out;
  }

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
    // One catalog read for every segment, then each takes its own months: a read per
    // segment made the site page's query count grow with its bindings (site-page-batch).
    const catalog = await this.months(
      m, tenantId, [...new Set(segments.map((s) => s.imei))], [...new Set(segments.map((s) => s.signal))], floor, at,
    );
    await this.each(segments, async (s) => {
      const lo = maxDate(s.from, floor);
      // `< seg_to`: readings are millisecond-precise, so the last instant inside is seg_to - 1 ms.
      const hi = s.to && s.to.getTime() - 1 < at.getTime() ? new Date(s.to.getTime() - 1) : at;
      if (hi < lo) return;
      const months = catalog
        .filter((mo) => mo.imei === s.imei && mo.signal === s.signal
          && new Date(mo.last_at) >= lo && new Date(mo.first_at) <= hi)
        .sort((a, b) => b.month.getTime() - a.month.getTime());
      for (const mo of months) {
        const row = await this.gd.newest(key(tenantId, mo), mo.month, lo, hi);
        if (row) {
          const held = result.get(s.signal);
          if (!held || row.at > held) result.set(s.signal, row.at);
          break;
        }
      }
    });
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

  // ------------------------------------------------- newest values

  async latestPerDeviceSignal<T>(m: Queryable, tenantId: string, imeis: string[], since: Date): Promise<T[]> {
    if (!imeis.length) return [];
    const out: { imei: string; signal: string; unit: string | null; value: number; at: Date }[] = [];
    const series = [...bySeries(await this.catalog(m, { tenants: [tenantId], imeis, from: after(since) })).values()];
    await this.each(series, async (list) => {
      // The catalog's newest last_at is the series' newest reading: read for that instant.
      const newest = list.reduce((a, mo) => (mo.last_at > a.last_at ? mo : a));
      const row = (await this.newestIn([newest], newest.last_at, newest.last_at)) ?? (await this.newestIn(list, after(since), newest.last_at));
      if (row && row.at > since) out.push({ imei: newest.imei, signal: newest.signal, unit: row.unit, value: row.value, at: row.at });
    });
    return out.sort(byImeiSignal) as T[];
  }

  async latestPositions<T>(m: Queryable, tenantId: string, imeis: string[], since: Date, until: Date): Promise<T[]> {
    if (!imeis.length) return [];
    const lo = after(since);
    const out: { imei: string; signal: string; value: number; at: Date }[] = [];
    const months = await this.catalog(m, { tenants: [tenantId], imeis, signals: ['latitude', 'longitude'], from: lo, to: until });
    await this.each([...bySeries(months).values()], async (list) => {
      const row = await this.newestIn(list, lo, until);
      if (row) out.push({ imei: list[0].imei, signal: list[0].signal, value: row.value, at: row.at });
    });
    return out.sort(byImeiSignal) as T[];
  }

  async latestValuePerSignal<T>(m: Queryable, tenantId: string, imeis: string[], signals: string[]): Promise<T[]> {
    if (!imeis.length || !signals.length) return [];
    const months = await this.catalog(m, { tenants: [tenantId], imeis, signals });
    const found = await this.each([...new Set(months.map((mo) => mo.signal))].sort(), async (signal) => {
      // The catalog's last_at is the newest reading's own time, so the month holding it is
      // read for that instant alone; the rest are there if the catalog ran ahead of GridDB.
      const candidates = months.filter((mo) => mo.signal === signal).sort((a, b) => b.last_at.getTime() - a.last_at.getTime());
      for (const mo of candidates) {
        const row = await this.gd.newest(key(mo.tenant_id, mo), mo.month, mo.first_at, mo.last_at);
        if (row) return { signal, value: row.value, source_timestamp: row.at, source: row.source };
      }
      return null;
    });
    return found.filter((r) => r !== null) as T[];
  }

  async latestPerBoundRole<T>(m: Queryable, tenantId: string, machines: MachineRef[], at: Date, roles: string[]): Promise<T[]> {
    if (!machines.length || !roles.length) return [];
    const bindings: (Binding & { source_system: string; external_id: string; role: string; signal_key: string })[] = await m.query(
      `SELECT DISTINCT b.source_system, b.external_id, b.measurement_role AS role, b.imei, b.signal_key, b.valid_from, b.valid_to
         FROM signal_binding_version b
         JOIN unnest($2::text[], $3::text[]) AS e(source_system, external_id)
           ON b.source_system = e.source_system AND b.external_id = e.external_id
        WHERE b.tenant_id = $1 AND b.measurement_role = ANY($4::text[]) AND b.is_primary AND b.status = 'active'
          AND b.imei IS NOT NULL AND b.component_id = ''`,
      [tenantId, machines.map((r) => r.sourceSystem), machines.map((r) => r.externalId), roles],
    );
    const months = await this.catalog(m, {
      tenants: [tenantId], imeis: unique(bindings.map((b) => b.imei)), signals: unique(bindings.map((b) => b.signal_key)), to: at,
    });
    const best = new Map<string, { source_system: string; external_id: string; role: string; value: number; source_timestamp: Date }>();
    const newest = await this.each(bindings, async (b) => {
      const hi = before(b.valid_to, at);
      return hi < b.valid_from ? null
        : this.newestIn(months.filter((mo) => mo.imei === b.imei && mo.signal === b.signal_key), b.valid_from, hi);
    });
    // Decided in the bindings' order, not the answers', so a tie goes the same way each time.
    for (const [i, b] of bindings.entries()) {
      const row = newest[i];
      const k = JSON.stringify([b.source_system, b.external_id, b.role]);
      const held = best.get(k);
      if (row && (!held || row.at > held.source_timestamp)) {
        best.set(k, { source_system: b.source_system, external_id: b.external_id, role: b.role, value: row.value, source_timestamp: row.at });
      }
    }
    return [...best.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, v]) => v) as T[];
  }

  async latestBoundSignalPerMachine<T>(m: Queryable, tenantId: string, signal: string): Promise<T[]> {
    // As the SQL joins: on the device alone, whatever signal the binding names, so the
    // hour meter follows its logger's tenure on the machine.
    const bindings: (Binding & { external_id: string })[] = await m.query(
      `SELECT DISTINCT "external_id", "imei", "valid_from", "valid_to" FROM "signal_binding_version"
        WHERE "tenant_id" = $1 AND "is_primary" AND "status" = 'active' AND "imei" IS NOT NULL`,
      [tenantId],
    );
    if (!bindings.length) return [];
    const months = await this.catalog(m, { tenants: [tenantId], imeis: unique(bindings.map((b) => b.imei)), signals: [signal] });
    const best = new Map<string, { external_id: string; value: number; source_timestamp: Date }>();
    const rows = await this.each(bindings, async (b) => {
      const list = months.filter((mo) => mo.imei === b.imei);
      if (!list.length) return null;
      const newest = new Date(Math.max(...list.map((mo) => mo.last_at.getTime())));
      const hi = before(b.valid_to, newest);
      return hi < b.valid_from ? null : this.newestIn(list, b.valid_from, hi);
    });
    for (const [i, b] of bindings.entries()) {
      const row = rows[i];
      const held = best.get(b.external_id);
      if (row && (!held || row.at > held.source_timestamp)) {
        best.set(b.external_id, { external_id: b.external_id, value: row.value, source_timestamp: row.at });
      }
    }
    return [...best.keys()].sort().map((k) => best.get(k)!) as T[];
  }

  async firstReadingAt(m: EntityManager, tenantId: string, imeis: string[]): Promise<Date | null> {
    // The catalog's first_at is the oldest reading's own time; GridDB need not be asked.
    const [row] = await m.query(
      `SELECT min("first_at") AS first FROM "telemetry_series_month" WHERE "tenant_id" = $1 AND "imei" = ANY($2::text[])`,
      [tenantId, imeis],
    );
    return row?.first ? new Date(row.first) : null;
  }

  // ------------------------------------------------- windows and aggregates

  async baselineAggregates<T>(
    m: Queryable, tenantId: string, imeis: string[], from: Date, to: Date, machine: MachineRef,
    periods: { start: Date; end: Date }[] | null,
  ): Promise<T[]> {
    if (!imeis.length) return [];
    const bindings = await this.machineBindings(m, tenantId, machine);
    const rows = (await this.rowsIn(m, tenantId, await this.catalog(m, { tenants: [tenantId], imeis, from, to }), from, to))
      .filter((r) => covered(bindings, r))
      .filter((r) => !periods || periods.some((p) => r.at >= p.start && r.at < p.end));
    const day = await sessionDay(m);
    const out = [];
    for (const [signal, list] of groupBySignal(rows)) {
      const values = list.map((r) => r.value);
      const mean = values.reduce((a, v) => a + v, 0) / values.length;
      const stddev = values.length > 1 ? Math.sqrt(values.reduce((a, v) => a + (v - mean) ** 2, 0) / (values.length - 1)) : 0;
      const live = list.filter((r) => r.source === 'live').length;
      out.push({
        signal, mean, stddev, sample_count: list.length, first_at: list[0].at, last_at: list[list.length - 1].at,
        days_with_data: new Set(list.map((r) => day(r.at))).size, live_count: live, other_count: list.length - live,
      });
    }
    return out as T[];
  }

  async influenceWindow<T>(
    m: Queryable, tenantId: string, imeis: string[], signals: string[], from: Date, to: Date, cap: number,
  ): Promise<T[]> {
    if (!imeis.length || !signals.length) return [];
    const lo = after(from);
    const rows = await this.rowsIn(m, tenantId, await this.catalog(m, { tenants: [tenantId], imeis, signals, from: lo, to }), lo, to);
    return byTime(rows).slice(0, cap)
      .map((r) => ({ signal: r.signal, value: r.value, source_timestamp: r.at, source: r.source })) as T[];
  }

  async bucketsBackFrom<T>(
    m: Queryable, tenantId: string, imeis: string[], signal: string, from: Date, to: Date, bucketSeconds: number,
  ): Promise<T[]> {
    if (!imeis.length) return [];
    const lo = after(from);
    const rows = await this.rowsIn(m, tenantId, await this.catalog(m, { tenants: [tenantId], imeis, signals: [signal], from: lo, to }), lo, to);
    // floor((to - at) / bucket), in whole milliseconds so a reading exactly on an edge
    // falls where the SQL's exact numeric puts it.
    const buckets = new Map<number, number[]>();
    const newest = new Map<number, number>();
    for (const r of rows) {
      const b = Math.floor((to.getTime() - r.at.getTime()) / (bucketSeconds * 1000));
      const list = buckets.get(b) ?? [];
      list.push(r.value);
      buckets.set(b, list);
      newest.set(b, Math.max(newest.get(b) ?? -Infinity, r.at.getTime()));
    }
    return [...buckets.entries()].map(([b, values]) => ({
      at: new Date(newest.get(b)!), avg: values.reduce((a, v) => a + v, 0) / values.length,
      min: Math.min(...values), max: Math.max(...values), count: values.length,
    })).sort((a, b) => a.at.getTime() - b.at.getTime()) as T[];
  }

  async boundWindow<T>(m: Queryable, tenantId: string, machine: MachineRef, from: Date, to: Date, cap: number): Promise<T[]> {
    const bindings = await this.machineBindings(m, tenantId, machine);
    if (!bindings.length) return [];
    const lo = after(from);
    const months = await this.catalog(m, { tenants: [tenantId], imeis: unique(bindings.map((b) => b.imei)), from: lo, to });
    return byTime((await this.rowsIn(m, tenantId, months, lo, to)).filter((r) => covered(bindings, r))).slice(0, cap)
      .map((r) => ({ imei: r.imei, signal: r.signal, value: r.value, unit: r.unit, source_timestamp: r.at, source: r.source })) as T[];
  }

  async boundSince<T>(m: Queryable, tenantId: string, machine: MachineRef, since: Date, cap: number): Promise<T[]> {
    const bindings = await this.machineBindings(m, tenantId, machine);
    if (!bindings.length) return [];
    const months = await this.catalog(m, { tenants: [tenantId], imeis: unique(bindings.map((b) => b.imei)), from: since });
    // Newest month first, and stop once a whole month leaves the cap filled: every older
    // container's readings are older than anything already held.
    const out: TaggedRow[] = [];
    for (const month of unique(months.map((mo) => mo.month.getTime())).sort((a, b) => b - a)) {
      const read = await this.each(months.filter((x) => x.month.getTime() === month), async (mo) =>
        (await this.gd.window(key(tenantId, mo), mo.month, since, mo.last_at)).map((r) => ({ ...r, imei: mo.imei, signal: mo.signal })));
      for (const rows of read) for (const row of rows) if (covered(bindings, row)) out.push(row);
      if (out.length >= cap) break;
    }
    return byTime(out).reverse().slice(0, cap)
      .map((r) => ({ signal: r.signal, value: r.value, source_timestamp: r.at })) as T[];
  }

  async boundLateArrivals<T>(m: Queryable, tenantId: string, machine: MachineRef, since: Date, upTo: Date): Promise<T[]> {
    const bindings = await this.machineBindings(m, tenantId, machine);
    let earliest: Date | null = null;
    let seenThrough: Date | null = null;
    let count = 0;
    if (bindings.length) {
      // A month whose newest arrival is at or before `since` cannot hold a late one.
      const months = await this.catalog(m, { tenants: [tenantId], imeis: unique(bindings.map((b) => b.imei)), arrivedAfter: since });
      await this.each(months, async (mo) => {
        const k = key(tenantId, mo);
        const rows = this.gd.arrivals
          ? await this.gd.arrivals(k, mo.month, since, upTo)
          : (await this.gd.window(k, mo.month, mo.first_at, mo.last_at)).filter((r) => r.receivedAt > since && r.receivedAt <= upTo);
        for (const r of rows) {
          if (!covered(bindings, { imei: mo.imei, at: r.at })) continue;
          count++;
          if (!earliest || r.at < earliest) earliest = r.at;
          if (!seenThrough || r.receivedAt > seenThrough) seenThrough = r.receivedAt;
        }
      });
    }
    // An aggregate without GROUP BY: one row, nulls and a zero when nothing arrived.
    return [{ earliest, seen_through: seenThrough, count }] as T[];
  }

  async deviceWindow<T>(m: Queryable, tenantId: string, imei: string, since: Date, until: Date): Promise<T[]> {
    const lo = after(since);
    const rows = await this.rowsIn(m, tenantId, await this.catalog(m, { tenants: [tenantId], imeis: [imei], from: lo, to: until }), lo, until);
    return byTime(rows).map((r) => ({ imei: r.imei, signal: r.signal, value: r.value, unit: r.unit, at: r.at })) as T[];
  }

  async startsInHourBefore<T>(m: Queryable, tenantId: string, imei: string, minutes: Date[]): Promise<T[]> {
    if (!minutes.length) return [];
    const HOUR = 60 * 60_000;
    const times = minutes.map((d) => d.getTime());
    const lo = new Date(least(times) - HOUR + 1);
    const hi = new Date(most(times));
    const catalog = await this.catalog(m, { tenants: [tenantId], imeis: [imei], signals: ['motor_starts'], from: lo, to: hi });
    const rows = byTime(await this.rowsIn(m, tenantId, catalog, lo, hi));
    const asked = new Set(times);
    return rows.filter((j) => asked.has(j.at.getTime())).map((j) => ({
      minute: j.at,
      starts: rows.filter((t) => t.at.getTime() > j.at.getTime() - HOUR && t.at <= j.at).reduce((a, t) => a + t.value, 0),
    })) as T[];
  }

  async anySimulated(m: Queryable, tenantIds: string[], from: Date, to: Date): Promise<boolean> {
    if (!tenantIds.length || to <= from) return false;
    const hi = new Date(to.getTime() - 1);
    for (const mo of await this.catalog(m, { tenants: tenantIds, from, to: hi })) {
      const rows = await this.gd.window(key(mo.tenant_id, mo), mo.month, from, hi);
      if (rows.some((r) => r.source === 'simulated')) return true;
    }
    return false;
  }

  async countStored(m: Queryable, tenantId: string, imeis: string[], signals: string[], at: string[]): Promise<number> {
    if (!at.length) return 0;
    const times = at.map((s) => new Date(s));
    const lo = new Date(least(times.map((d) => d.getTime())));
    const hi = new Date(most(times.map((d) => d.getTime())));
    const rows = await this.rowsIn(m, tenantId, await this.catalog(m, { tenants: [tenantId], imeis: unique(imeis), signals: unique(signals), from: lo, to: hi }), lo, hi);
    const held = new Set(rows.map((r) => JSON.stringify([r.imei, r.signal, r.at.getTime()])));
    // Each asked key counts once per time it is asked, as the unnest does.
    return times.filter((t, i) => held.has(JSON.stringify([imeis[i], signals[i], t.getTime()]))).length;
  }

  async twinEngineLoadTargets<T>(m: Queryable, tenantId: string, now: Date): Promise<T[]> {
    const targets: { imei: string; signal_key: string; external_id: string; source_system: string }[] = await m.query(
      `SELECT b.imei, b.signal_key, b.external_id, b.source_system
         FROM signal_binding_version b
         JOIN equipment_profile e ON e.tenant_id = b.tenant_id AND e.source_system = b.source_system AND e.external_id = b.external_id
        WHERE b.tenant_id = $1 AND b.measurement_role = 'engine_load' AND b.is_primary AND b.status = 'active'
          AND b.imei IS NOT NULL AND e.plant_id IS NOT NULL`,
      [tenantId],
    );
    if (!targets.length) return [];
    // The running-status bindings, without their validity window, as the SQL takes them.
    const status: { source_system: string; external_id: string; imei: string; signal_key: string }[] = await m.query(
      `SELECT DISTINCT source_system, external_id, imei, signal_key FROM signal_binding_version
        WHERE tenant_id = $1 AND measurement_role = 'engine_running_status' AND is_primary AND status = 'active'
          AND imei IS NOT NULL`,
      [tenantId],
    );
    const lo = new Date(now.getTime() - 2 * 60_000 + 1);
    const months = await this.catalog(m, {
      tenants: [tenantId], imeis: unique(status.map((s) => s.imei)), signals: unique(status.map((s) => s.signal_key)), from: lo, to: now,
    });
    const running = new Set<string>();
    for (const s of status) {
      const list = months.filter((mo) => mo.imei === s.imei && mo.signal === s.signal_key);
      if ((await this.rowsIn(m, tenantId, list, lo, now)).some((r) => r.value !== 0)) running.add(JSON.stringify([s.source_system, s.external_id]));
    }
    return targets.filter((t) => running.has(JSON.stringify([t.source_system, t.external_id])))
      .map((t) => ({ imei: t.imei, signal_key: t.signal_key, external_id: t.external_id })) as T[];
  }

  async newestReadingAt(
    m: Queryable, tenantId: string, imei: string, opts: { signals?: string[]; exceptSignals?: string[]; notAfter?: Date } = {},
  ): Promise<Date | null> {
    const months = (await this.catalog(m, { tenants: [tenantId], imeis: [imei], signals: opts.signals, to: opts.notAfter }))
      .filter((mo) => !opts.exceptSignals?.includes(mo.signal));
    if (!opts.notAfter) {
      // The catalog's last_at is the newest reading's own time.
      return months.length ? new Date(most(months.map((mo) => mo.last_at.getTime()))) : null;
    }
    let newest: Date | null = null;
    const { notAfter } = opts;
    const found = await this.each([...bySeries(months).values()], async (list) => {
      // Nothing after `notAfter`: the catalog's last_at is the answer, as above, and GridDB
      // need not be asked. The demo's positions ask this of every signal every minute (D69).
      const last = new Date(most(list.map((mo) => mo.last_at.getTime())));
      return last <= notAfter ? last : (await this.newestIn(list, new Date(0), notAfter))?.at;
    });
    for (const at of found) if (at && (!newest || at > newest)) newest = at;
    return newest;
  }

  // ------------------------------------------------- writes

  async insertReadings(m: Queryable, rows: NewReading[], opts: { reproducible?: boolean } = {}): Promise<number> {
    return this.put(m, rows, 'first', opts.reproducible);
  }

  async insertImported(
    m: Queryable, tenantId: string, receivedAt: Date, source: string,
    rows: { imeis: string[]; signals: string[]; values: number[]; units: (string | null)[]; at: string[] },
  ): Promise<number> {
    return this.put(m, rows.imeis.map((imei, i) => ({
      tenantId, imei, signal: rows.signals[i], value: rows.values[i], unit: rows.units[i], at: new Date(rows.at[i]), receivedAt, source,
    })), 'first');
  }

  async upsertMinutes(m: Queryable, rows: NewReading[]): Promise<void> {
    await this.put(m, rows, 'latest');
  }

  async addToMinutes(m: Queryable, rows: NewReading[]): Promise<void> {
    await this.put(m, rows, 'add');
  }

  async insertTwinReading(
    m: Queryable, tenantId: string, imei: string, signal: string, value: number, unit: string | null, at: Date,
  ): Promise<void> {
    await this.put(m, [{ tenantId, imei, signal, value, unit, at, receivedAt: at, source: 'live' }], 'first');
  }

  async insertTwinLoad(m: Queryable, tenantId: string, imei: string, signal: string, value: number, at: Date): Promise<void> {
    await this.put(m, [{ tenantId, imei, signal, value, unit: '%', at, receivedAt: at, source: 'live' }], 'first');
  }

  /**
   * Every container the catalog lists for the account, dropped under the writers' own
   * container locks, in name order, so a write racing the reset cannot land in a container
   * after it is gone and leave a reading the catalog no longer points at. The catalog rows
   * are the caller's to delete (the reset deletes every row of the account).
   *
   * GridDB commits each drop at once. If the caller's transaction then rolls back, the
   * catalog still lists months whose containers are gone, and those read as empty: the
   * reset is safe to run again, and nothing reads a half-dropped month as data.
   */
  async removeAccount(m: Queryable, tenantId: string): Promise<number> {
    const drop = this.gd.drop?.bind(this.gd);
    if (!drop) throw new Error('This GridDB backend cannot drop a month, so an account\'s readings cannot be removed');
    const months = await this.catalog(m, { tenants: [tenantId], raw: true });
    // Every container's lock, a per-second series' days included (D66), in name order.
    const names = months.flatMap((mo) => monthContainers(key(tenantId, mo), mo.month).map((c) => c.name)).sort();
    for (const name of names) {
      await m.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`griddb-container:${name}`]);
    }
    for (const mo of months) await drop(key(tenantId, mo), mo.month);
    return months.length;
  }

  /**
   * Only the demo's 'new' machines are trimmed, and since 8b90917 there are none. GridDB
   * removes whole containers, not rows before a moment, so this is refused rather than
   * half done; the D14 expiry is how GridDB loses readings.
   */
  async trimBefore(_m: Queryable, _tenantId: string, imei: string, _before: Date): Promise<number> {
    throw new Error(`trimBefore(${imei}) is not supported: GridDB removes whole months, not rows`);
  }

  /**
   * D65's write: what the mirror once did for a queued reading, done by the writer itself.
   *
   * 1. Each container's lock, in name order, a Postgres advisory lock held to the end of
   *    the caller's transaction: two writers cannot interleave on one series or deadlock.
   *    GridDB's Node binding offers no row lock that holds (QGDB3).
   * 2. What the containers hold over the batch's range, read after the locks.
   * 3. The rule decides each reading against that: `first` keeps what is there (a resend
   *    is a duplicate, and is counted as one); `latest` replaces the value and the arrival
   *    time and keeps the stored unit and source, as `DO UPDATE` did; `add` adds to it.
   *    Within one batch the same rule applies in order, so a batch's own repeat is a
   *    duplicate too.
   * 4. The catalog, through `telemetry_series_note`, which refuses another account's series
   *    from a tenant session: GridDB has no policy of its own to do it.
   * 5. GridDB's put, committed per container.
   *
   * GridDB commits before the caller's Postgres transaction does. If that transaction then
   * rolls back, GridDB keeps the readings and a retry counts them as duplicates; they are
   * never lost (Tapas, 3 Dec, recorded in D65).
   */
  private async put(m: Queryable, rows: NewReading[], rule: 'first' | 'latest' | 'add', reproducible = false): Promise<number> {
    if (!rows.length) return 0;
    const writer = this.writer;
    const byContainer = new Map<string, NewReading[]>();
    for (const r of rows) {
      const name = containerName({ tenantId: r.tenantId, imei: r.imei, signal: r.signal, sourceTimestamp: r.at });
      // Pushed, not spread: a pass of per-second rows is thousands to one container (D66).
      const list = byContainer.get(name);
      if (list) list.push(r);
      else byContainer.set(name, [r]);
    }
    const names = [...byContainer.keys()].sort();
    for (const name of names) {
      await m.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`griddb-container:${name}`]);
    }
    let inserted = 0;
    const out: MirrorReading[] = [];
    try {
      const newest = reproducible ? await this.newestListed(m, rows) : null;
      const stored = await this.each(names, async (name) => {
        const list = byContainer.get(name)!;
        // Read under the locks, so nobody has added to these series since.
        if (newest && list.every((r) => r.at.getTime() > (newest.get(seriesId(r)) ?? -Infinity))) return [];
        const first = list[0];
        const month = new Date(Date.UTC(first.at.getUTCFullYear(), first.at.getUTCMonth(), 1));
        const lo = new Date(least(list.map((r) => r.at.getTime())));
        const hi = new Date(most(list.map((r) => r.at.getTime())));
        return this.gd.window(key(first.tenantId, first), month, lo, hi);
      });
      for (const [i, name] of names.entries()) {
        const list = byContainer.get(name)!;
        const held = new Map<number, { value: number; unit: string | null; source: string }>();
        for (const r of stored[i]) held.set(r.at.getTime(), r);
        const next = new Map<number, MirrorReading>();
        for (const r of list) {
          const t = r.at.getTime();
          const before = next.get(t) ?? held.get(t);
          if (rule === 'first' && before) continue;
          if (rule === 'first') inserted++;
          next.set(t, {
            tenantId: r.tenantId, imei: r.imei, signal: r.signal, sourceTimestamp: r.at, receivedAt: r.receivedAt,
            value: rule === 'add' && before ? before.value + r.value : r.value,
            unit: before ? before.unit : r.unit,
            source: before ? before.source : r.source,
          });
        }
        out.push(...next.values());
      }
      for (const [tenant, list] of groupBy(out, (r) => r.tenantId)) {
        await m.query(
          `SELECT telemetry_series_note($1, $2::text[], $3::text[], $4::timestamptz[], $5::timestamptz[])`,
          [tenant, list.map((r) => r.imei), list.map((r) => r.signal), list.map((r) => r.sourceTimestamp), list.map((r) => r.receivedAt)],
        );
      }
      if (out.length) await writer.write(out);
    } catch (err) {
      await noteWriteFailure(m, writer, err as Error);
      throw err;
    }
    // Clears a recorded failure. When there is none the row is not touched, and when
    // another writer is clearing it this one does not wait: writers must not queue on it.
    await m.query(
      `WITH s AS (SELECT id FROM griddb_mirror_state WHERE id = 1 AND failing_since IS NOT NULL FOR UPDATE SKIP LOCKED)
       UPDATE griddb_mirror_state g SET failing_since = NULL, last_error = NULL FROM s WHERE g.id = s.id`, [],
    );
    return inserted;
  }

  /** The newest reading the catalog lists for each series of a batch. */
  private async newestListed(m: Queryable, rows: NewReading[]): Promise<Map<string, number>> {
    const listed: { tenant_id: string; imei: string; signal: string; last_at: Date }[] = await m.query(
      `SELECT "tenant_id", "imei", "signal", max("last_at") AS last_at FROM "telemetry_series_month"
        WHERE "tenant_id" = ANY($1::text[]) AND "imei" = ANY($2::text[]) AND "signal" = ANY($3::text[])
        GROUP BY 1, 2, 3`,
      [unique(rows.map((r) => r.tenantId)), unique(rows.map((r) => r.imei)), unique(rows.map((r) => r.signal))],
    );
    return new Map(listed.map((r) => [
      seriesId({ tenantId: r.tenant_id, imei: r.imei, signal: r.signal }), new Date(r.last_at).getTime(),
    ]));
  }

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
    const windows = await this.each(months, (mo) => this.gd.window(key(tenantId, mo), mo.month, from, to));
    windows.forEach((rows, i) => {
      for (const r of rows) out.push({ ...r, imei: months[i].imei, signal: months[i].signal });
    });
    return out;
  }

  /**
   * The catalog, any filter left out meaning "any". Read through the caller's session,
   * so the row-level policy has already removed every series the session may not see.
   * `from`/`to` keep the months whose readings overlap `[from, to]`; `arrivedAfter`
   * those that took a reading after that moment.
   *
   * "Any signal" leaves out the per-second series (D66) unless `raw` asks for them: the
   * reads that list every signal (live alerts, shift scoring, latest values, KPIs) were
   * written for minute data, and 86,400 rows a day per series would change what they
   * answer and how long they take. A read that names a `_1s` signal still gets it.
   */
  private async catalog(m: Queryable, q: {
    tenants: string[]; imeis?: string[]; signals?: string[]; from?: Date; to?: Date; arrivedAfter?: Date; raw?: boolean;
  }): Promise<CatalogMonth[]> {
    if ((q.imeis && !q.imeis.length) || (q.signals && !q.signals.length)) return [];
    const rows: CatalogMonth[] = await m.query(
      `SELECT "tenant_id", "imei", "signal", "month", "first_at", "last_at" FROM "telemetry_series_month"
        WHERE "tenant_id" = ANY($1::text[])
          AND ($2::text[] IS NULL OR "imei" = ANY($2::text[]))
          AND ($3::text[] IS NULL OR "signal" = ANY($3::text[]))
          AND ($4::timestamptz IS NULL OR "last_at" >= $4)
          AND ($5::timestamptz IS NULL OR "first_at" <= $5)
          AND ($6::timestamptz IS NULL OR "last_received_at" > $6)
          AND ($3::text[] IS NOT NULL OR $7::boolean OR right("signal", 3) <> '_1s')
        ORDER BY "tenant_id", "imei", "signal", "month"`,
      [q.tenants, q.imeis ?? null, q.signals ?? null, q.from ?? null, q.to ?? null, q.arrivedAfter ?? null, q.raw ?? false],
    );
    return rows.map((r) => ({ ...r, month: utcMonth(r.month), first_at: new Date(r.first_at), last_at: new Date(r.last_at) }));
  }

  /** The newest reading in `[lo, hi]` across one series' months, newest month first. */
  private async newestIn(months: CatalogMonth[], lo: Date, hi: Date): Promise<SeriesRow | null> {
    for (const mo of [...months].sort((a, b) => b.month.getTime() - a.month.getTime())) {
      if (mo.last_at < lo || mo.first_at > hi) continue;
      const row = await this.gd.newest(key(mo.tenant_id, mo), mo.month, lo, hi);
      if (row) return row;
    }
    return null;
  }

  /** The tenures that put a device on this machine: the EXISTS every bound read carries. */
  private async machineBindings(m: Queryable, tenantId: string, machine: MachineRef): Promise<Binding[]> {
    const rows: Binding[] = await m.query(
      `SELECT DISTINCT "imei", "valid_from", "valid_to" FROM "signal_binding_version"
        WHERE "tenant_id" = $1 AND "source_system" = $2 AND "external_id" = $3
          AND "is_primary" AND "status" = 'active' AND "imei" IS NOT NULL`,
      [tenantId, machine.sourceSystem, machine.externalId],
    );
    return rows.map((b) => ({ imei: b.imei, valid_from: new Date(b.valid_from), valid_to: b.valid_to ? new Date(b.valid_to) : null }));
  }

  /** What SEGMENTS_JOIN yields: each segment's readings inside the window, overlaps twice. */
  private async segmentRows(
    m: Queryable, tenantId: string, segments: TelemetrySegment[], from: Date, to: Date,
  ): Promise<TaggedRow[]> {
    const out: TaggedRow[] = [];
    const live = segments.filter((s) => maxDate(s.from, from) <= to);
    if (!live.length) return out;
    // One catalog read for every segment, as latestPerSignalInSegments does, then each
    // segment takes its own months. A read per segment cost a round trip per chart, and
    // under D67 each catalog read is its own short transaction, so it cost four.
    const floor = new Date(Math.min(...live.map((s) => maxDate(s.from, from).getTime())));
    const catalog = await this.months(m, tenantId, unique(live.map((s) => s.imei)), unique(live.map((s) => s.signal)), floor, to);
    const bySegment = await this.each(live, async (s) => {
      const lo = maxDate(s.from, from);
      const months = catalog.filter((mo) => mo.imei === s.imei && mo.signal === s.signal
        && new Date(mo.last_at) >= lo && new Date(mo.first_at) <= to);
      return (await this.rowsIn(m, tenantId, months, lo, to)).filter((r) => !s.to || r.at < s.to);
    });
    for (const rows of bySegment) for (const r of rows) out.push(r);
    return out;
  }
}

type TaggedRow = SeriesRow & { imei: string; signal: string };

const seriesId = (r: SeriesKey): string => JSON.stringify([r.tenantId, r.imei, r.signal]);

const key = (tenantId: string, mo: { imei: string; signal: string }): SeriesKey => ({ tenantId, imei: mo.imei, signal: mo.signal });
const unique = <V>(xs: V[]): V[] => [...new Set(xs)];

function groupBy<V>(xs: V[], by: (x: V) => string): Map<string, V[]> {
  const out = new Map<string, V[]>();
  for (const x of xs) out.set(by(x), [...(out.get(by(x)) ?? []), x]);
  return out;
}

/**
 * A GridDB write failed: say so where `GriddbHealthService` reads it for the "GridDB has
 * stopped taking data" email. On a connection of its own where there is one, because the
 * caller's transaction is about to roll back and would take the record with it. The
 * connection is dropped too, so the next write re-resolves an address that may have moved.
 */
async function noteWriteFailure(m: Queryable, writer: TelemetryWriteStore, err: Error): Promise<void> {
  (writer as { reset?: () => void }).reset?.();
  const own = (m as { connection?: Queryable }).connection ?? m;
  // SKIP LOCKED: the row may be locked by the caller's own transaction (an earlier write in
  // it cleared a failure), and waiting for that from another connection never ends. A
  // failure not recorded this time is recorded by the next one.
  await own.query(
    `WITH s AS (SELECT id FROM griddb_mirror_state WHERE id = 1 FOR UPDATE SKIP LOCKED)
     UPDATE griddb_mirror_state g SET failing_since = COALESCE(g.failing_since, now()), last_error = $1 FROM s WHERE g.id = s.id`,
    [`write: ${err.message ?? String(err)}`.slice(0, 1000)],
  ).catch(() => undefined);
}
// Not Math.min(...xs): an import chunk can be long enough to overflow the call stack.
const least = (xs: number[]) => xs.reduce((a, x) => (x < a ? x : a), Infinity);
const most = (xs: number[]) => xs.reduce((a, x) => (x > a ? x : a), -Infinity);
/** `> t` on millisecond readings is `>= t + 1 ms`; GridDB's windows are inclusive. */
const after = (t: Date) => new Date(t.getTime() + 1);
/** The last instant inside `[.., validTo)`, but no later than `cap`. */
const before = (validTo: Date | null, cap: Date) => (validTo && validTo.getTime() - 1 < cap.getTime() ? new Date(validTo.getTime() - 1) : cap);
const covered = (bindings: Binding[], r: { imei: string; at: Date }) =>
  bindings.some((b) => b.imei === r.imei && r.at >= b.valid_from && (!b.valid_to || r.at < b.valid_to));
const byTime = (rows: TaggedRow[]) => [...rows].sort((a, b) => a.at.getTime() - b.at.getTime());
const byImeiSignal = (a: { imei: string; signal: string }, b: { imei: string; signal: string }) =>
  (a.imei < b.imei ? -1 : a.imei > b.imei ? 1 : a.signal < b.signal ? -1 : a.signal > b.signal ? 1 : 0);

function bySeries(months: CatalogMonth[]): Map<string, CatalogMonth[]> {
  const by = new Map<string, CatalogMonth[]>();
  for (const mo of months) {
    const k = JSON.stringify([mo.tenant_id, mo.imei, mo.signal]);
    by.set(k, [...(by.get(k) ?? []), mo]);
  }
  return by;
}

/**
 * `date_trunc('day', t)` as the caller's session would take it: the day in the session's
 * TimeZone, which is not always UTC (a developer's database often is not). Formatted
 * once per quarter hour of readings, not per reading.
 */
async function sessionDay(m: Queryable): Promise<(t: Date) => string> {
  const [{ tz }] = await m.query(`SELECT current_setting('TimeZone') AS tz`, []);
  let fmt: Intl.DateTimeFormat;
  try {
    fmt = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
  } catch {
    throw new Error(`session TimeZone "${tz}" is not one Node knows; cannot count days as Postgres would`);
  }
  const byHour = new Map<number, string>();
  return (t: Date) => {
    // Every zone in use shifts on a whole quarter hour, so a day boundary never falls
    // inside a quarter hour: cache by that.
    const q = Math.floor(t.getTime() / 900_000);
    let d = byHour.get(q);
    if (d === undefined) { d = fmt.format(t); byHour.set(q, d); }
    return d;
  };
}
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
