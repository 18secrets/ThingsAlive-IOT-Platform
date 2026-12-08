import { DataSource, EntityManager } from 'typeorm';
import { runTenantSpanning, withTenantId } from '../src/scope/tenant-session';
import { SeriesBackend, SeriesKey, TelemetryWriteStore } from '../src/telemetry/griddb/griddb-store';
import { BucketAggregate, Reading, TelemetrySegment } from '../src/telemetry/store/telemetry-store';
import { setTelemetryStoreForTests, telemetry } from '../src/telemetry/store/telemetry-store.factory';
import { FixtureReading, memoryGridDb, seedReadings } from './support/memory-griddb';
import { createAppDataSource, createTestDataSource, describeDb, undoMigrationNamed } from './db';

/**
 * A comparable form: Maps become sorted entries, Dates their milliseconds, and arrays of
 * rows are sorted, because readings that share a timestamp have no promised order and
 * the order is not what is being checked.
 */
function canonical(v: unknown): unknown {
  if (v instanceof Date) return v.getTime();
  if (v instanceof Map) return [...v.entries()].map(([k, x]) => [k, canonical(x)]).sort((a, b) => cmp(a[0], b[0]));
  if (Array.isArray(v)) {
    const items = v.map(canonical);
    return items.every((x) => x !== null && typeof x === 'object' && !Array.isArray(x))
      ? items.sort((a, b) => cmp(JSON.stringify(a), JSON.stringify(b)))
      : items;
  }
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => cmp(a, b)).map(([k, x]) => [k, canonical(x)]));
  }
  return v;
}
const cmp = (a: unknown, b: unknown) => (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0);

/** Null when equal. Numbers within a relative 1e-9: a sum taken in another order differs in the last bits. */
function firstDifference(a: unknown, b: unknown, path = '$'): string | null {
  if (typeof a === 'number' && typeof b === 'number') {
    return a === b || Math.abs(a - b) <= 1e-9 * Math.max(Math.abs(a), Math.abs(b)) ? null : `${path}: ${a} vs ${b}`;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return `${path}: ${a.length} items vs ${b.length}`;
    for (let i = 0; i < a.length; i++) {
      const d = firstDifference(a[i], b[i], `${path}[${i}]`);
      if (d) return d;
    }
    return null;
  }
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    for (const k of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
      const d = firstDifference((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], `${path}.${k}`);
      if (d) return d;
    }
    return null;
  }
  return a === b ? null : `${path}: ${JSON.stringify(a)} vs ${JSON.stringify(b)}`;
}

/**
 * The GridDB read store's window, bucket and segment reads (D65, task QGDB3-read).
 *
 * These were proved equal to the Postgres store's SQL while both existed. That store is
 * gone with `telemetry_reading`, so each answer is now held to what the SQL defined,
 * worked out here from the fixture by those definitions: inclusive window bounds, a
 * segment valid over `[from, to)`, `to_timestamp(floor(epoch / b) * b)` buckets with
 * first and last by reading time, and a reading counted once per segment that holds it
 * (the join counted overlaps twice). The edges are spelled out as literals beside them,
 * so a mistake shared by the store and the definition below still has to get past a
 * number someone counted.
 *
 * The readings are laid out to catch the edges the SQL draws: a window bound landing
 * exactly on a reading, a window crossing a month (two containers), a segment ending
 * exactly on a reading, two segments overlapping, and a bucket edge.
 */
describeDb('griddb read store', () => {
  let owner: DataSource;
  let app: DataSource;
  const ACME = 'acme';
  const GLOBEX = 'globex';

  // The first of this month, so the readings straddle last month and this one.
  const MONTH = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1));
  const at = (minutes: number) => new Date(MONTH.getTime() + minutes * 60_000);

  const fixture: FixtureReading[] = [];
  // Two loggers, three signals, a reading every 7 minutes from 3 h before the month
  // to 3 h after it, values that are not round so sums are not exact. IMEI-B reports
  // 3 minutes after IMEI-A, so two devices' readings of one signal never share an
  // instant and a bucket's first and last are facts, not a choice between ties.
  for (const [d, imei] of ['IMEI-A', 'IMEI-B'].entries()) {
    for (const [i, signal] of ['vib_x', 'temp', 'current'].entries()) {
      for (let t = -180; t <= 180; t += 7) {
        fixture.push({ tenantId: ACME, imei, signal, value: Math.sin(t + i) * 10 + i / 3 + d / 10, at: at(t + 3 * d), unit: 'u' });
      }
    }
  }
  // Another account's logger: same signal names, never visible to ACME.
  for (let t = -180; t <= 180; t += 7) fixture.push({ tenantId: GLOBEX, imei: 'IMEI-G', signal: 'vib_x', value: 999, at: at(t) });

  // ------------------------------------------------- what the SQL defined, over the fixture

  const acme = (imeis: string[], signals: string[]) =>
    fixture.filter((r) => r.tenantId === ACME && imeis.includes(r.imei) && signals.includes(r.signal));
  const inside = (from: Date, to: Date) => (r: FixtureReading) => r.at >= from && r.at <= to;
  const bySignal = <V>(rows: FixtureReading[], as: (list: FixtureReading[]) => V): Map<string, V> => {
    const out = new Map<string, FixtureReading[]>();
    for (const r of [...rows].sort((a, b) => a.at.getTime() - b.at.getTime())) out.set(r.signal, [...(out.get(r.signal) ?? []), r]);
    return new Map([...out].map(([s, list]) => [s, as(list)]));
  };
  const readings = (list: FixtureReading[]): Reading[] => list.map((r) => ({ at: r.at, value: r.value }));
  const buckets = (seconds: number) => (list: FixtureReading[]): BucketAggregate[] => {
    const by = new Map<number, FixtureReading[]>();
    for (const r of list) {
      const b = Math.floor(r.at.getTime() / 1000 / seconds) * seconds * 1000;
      by.set(b, [...(by.get(b) ?? []), r]);
    }
    return [...by].sort((a, b) => a[0] - b[0]).map(([b, rs]) => {
      const values = rs.map((r) => r.value);
      const sum = values.reduce((a, v) => a + v, 0);
      return {
        bucket: new Date(b), avg: sum / values.length, min: Math.min(...values), max: Math.max(...values),
        sum, count: values.length, first: rs[0].value, last: rs[rs.length - 1].value,
      };
    });
  };
  /** SEGMENTS_JOIN: each segment's readings inside the window, once per segment that holds them. */
  const segmentRows = (segs: TelemetrySegment[], from: Date, to: Date) => segs.flatMap((s) => fixture.filter((r) =>
    r.tenantId === ACME && r.imei === s.imei && r.signal === s.signal
    && r.at >= s.from && (!s.to || r.at < s.to) && r.at >= from && r.at <= to));
  const expected = {
    read: (imeis: string[], signals: string[], from: Date, to: Date) =>
      bySignal(acme(imeis, signals).filter(inside(from, to)), readings),
    readBucketed: (imeis: string[], signals: string[], seconds: number, from: Date, to: Date) =>
      bySignal(acme(imeis, signals).filter(inside(from, to)), buckets(seconds)),
    readSegments: (segs: TelemetrySegment[], from: Date, to: Date) => bySignal(segmentRows(segs, from, to), readings),
    readBucketedSegments: (segs: TelemetrySegment[], seconds: number, from: Date, to: Date) =>
      bySignal(segmentRows(segs, from, to), buckets(seconds)),
    readSegmentRows: (segs: TelemetrySegment[], from: Date, to: Date) => segmentRows(segs, from, to)
      .map((r) => ({ imei: r.imei, signal: r.signal, value: r.value, unit: r.unit ?? null, at: r.at })),
    /** LATEST_QUERY: newest inside each segment, after the earliest binding, at or before `moment`. */
    latestPerSignalInSegments: (segs: TelemetrySegment[], moment: Date) => {
      const floor = Math.min(...segs.map((s) => s.from.getTime()));
      const out = new Map<string, Date>();
      for (const s of segs) {
        for (const r of segmentRows([s], new Date(floor), moment)) {
          if (!out.has(s.signal) || r.at > out.get(s.signal)!) out.set(s.signal, r.at);
        }
      }
      return out;
    },
    latestPerSignal: (imeis: string[], signals: string[]) =>
      bySignal(acme(imeis, signals), (list) => list[list.length - 1].at),
  };

  const asTenant = <R>(tenant: string, fn: (m: EntityManager) => Promise<R>) => withTenantId(app, tenant, fn);
  const expectAnswer = (got: unknown, want: unknown) => expect(firstDifference(canonical(got), canonical(want))).toBeNull();
  const size = (m: Map<string, unknown[]>) => [...m.values()].reduce((a, l) => a + l.length, 0);

  beforeAll(async () => {
    owner = await createTestDataSource();
    await owner.query(`DROP SCHEMA public CASCADE; CREATE SCHEMA public;`);
    await owner.runMigrations({ transaction: 'all' });
    for (const t of [ACME, GLOBEX]) await owner.query(`INSERT INTO tenant (tenant_id, name) VALUES ($1, $1)`, [t]);
    app = await createAppDataSource();
    // Through the writers' own path, so the catalog the reads start from is the one
    // production writes, not one assembled for the test.
    expect(await seedReadings(app, fixture)).toBe(fixture.length);
  }, 60_000);

  afterAll(async () => {
    await app?.destroy();
    await owner?.destroy();
  });

  const IMEIS = ['IMEI-A', 'IMEI-B'];
  const SIGNALS = ['vib_x', 'temp', 'current', 'never_sent'];
  // Readings are at t = -180 + 7k minutes: -173 and 170 are reading times.
  const windows: [string, Date, Date, number][] = [
    // The last column is how many readings the window holds across both loggers and all
    // three signals, counted by hand: it keeps the definition above honest.
    ['inside last month', at(-170), at(-20), 2 * 3 * 21 + 3],
    ['across the month boundary', at(-60), at(60), 2 * 3 * 17],
    ['bounds landing exactly on readings', at(-173), at(170), 3 * (50 + 49)],
    // -5 is one of IMEI-A's reading times.
    ['a single instant', at(-5), at(-5), 3],
    ['nothing inside', at(500), at(600), 0],
  ];

  describe.each(windows)('a window %s', (_, from, to, count) => {
    it('read: the readings inside it, bounds included, signal by signal', async () => {
      const got = await asTenant(ACME, (m) => telemetry.read(m, ACME, IMEIS, SIGNALS, from, to));
      expectAnswer(got, expected.read(IMEIS, SIGNALS, from, to));
      expect(size(got)).toBe(count);
      expect(got.has('never_sent')).toBe(false);
    });

    it.each([60, 300, 3600])('readBucketed by %i s: the buckets and all seven aggregates', async (bucket) => {
      const got = await asTenant(ACME, (m) => telemetry.readBucketed(m, ACME, IMEIS, SIGNALS, bucket, from, to));
      expectAnswer(got, expected.readBucketed(IMEIS, SIGNALS, bucket, from, to));
      expect([...got.values()].flat().reduce((a, b) => a + b.count, 0)).toBe(count);
    });
  });

  it('a window landing exactly on readings keeps both of them', async () => {
    const got = await asTenant(ACME, (m) => telemetry.read(m, ACME, ['IMEI-A'], ['vib_x'], at(-173), at(170)));
    const times = got.get('vib_x')!.map((r) => r.at.getTime());
    expect(times[0]).toBe(at(-173).getTime());
    expect(times[times.length - 1]).toBe(at(170).getTime());
  });

  it('an hour bucket starts on the hour, and holds what fell inside it', async () => {
    const got = await asTenant(ACME, (m) => telemetry.readBucketed(m, ACME, ['IMEI-A'], ['vib_x'], 3600, at(-60), at(60)));
    // IMEI-A's readings at -54 ... -5 fall in the hour before the month, 2 ... 58 in the first.
    expect(got.get('vib_x')!.map((b) => [b.bucket.getTime(), b.count])).toEqual([[at(-60).getTime(), 8], [at(0).getTime(), 9]]);
  });

  const segments: TelemetrySegment[] = [
    // Closed, ending exactly on the reading at t = 2: exclusive there, so that reading is out.
    { signal: 'vib_x', imei: 'IMEI-A', from: at(-180), to: at(2) },
    // The same signal moved to another logger, still bound.
    { signal: 'vib_x', imei: 'IMEI-B', from: at(2), to: null },
    // Overlapping its own earlier tenure: the SQL join counts these readings twice.
    { signal: 'temp', imei: 'IMEI-A', from: at(-100), to: at(50) },
    { signal: 'temp', imei: 'IMEI-A', from: at(-30), to: null },
    // A segment over a series that never reported.
    { signal: 'never_sent', imei: 'IMEI-A', from: at(-180), to: null },
  ];

  describe.each(windows)('segments, a window %s', (_, from, to) => {
    it('readSegments', async () => {
      const got = await asTenant(ACME, (m) => telemetry.readSegments(m, ACME, segments, from, to));
      expectAnswer(got, expected.readSegments(segments, from, to));
    });
    it('readBucketedSegments', async () => {
      const got = await asTenant(ACME, (m) => telemetry.readBucketedSegments(m, ACME, segments, 300, from, to));
      expectAnswer(got, expected.readBucketedSegments(segments, 300, from, to));
    });
    it('readSegmentRows', async () => {
      const got = await asTenant(ACME, (m) => telemetry.readSegmentRows(m, ACME, segments, from, to));
      expectAnswer(got, expected.readSegmentRows(segments, from, to));
    });
  });

  it('a segment excludes the reading on its end, and an overlap counts a reading twice', async () => {
    const got = await asTenant(ACME, (m) => telemetry.readSegments(m, ACME, segments, at(-60), at(60)));
    const vib = got.get('vib_x')!.map((r) => r.at.getTime());
    // IMEI-A's reading at t = 2 is the closed segment's end: out. IMEI-B's tenure starts there.
    expect(vib).not.toContain(at(2).getTime());
    expect(vib).toContain(at(-5).getTime());
    expect(vib).toContain(at(5).getTime());
    // temp at t = -26 is inside both of IMEI-A's temp segments; at -54 only the first.
    const temp = got.get('temp')!.map((r) => r.at.getTime());
    expect(temp.filter((t) => t === at(-26).getTime())).toHaveLength(2);
    expect(temp.filter((t) => t === at(-54).getTime())).toHaveLength(1);
    expect(got.has('never_sent')).toBe(false);
  });

  it.each([at(-200), at(-100), at(1), at(2), at(3), at(500)])('latestPerSignalInSegments at %s', async (moment) => {
    const got = await asTenant(ACME, (m) => telemetry.latestPerSignalInSegments(m, ACME, segments, moment));
    expectAnswer(got, expected.latestPerSignalInSegments(segments, moment));
  });

  it('latestPerSignalInSegments: nothing before the first binding, and the closed segment stops short of its end', async () => {
    expect((await asTenant(ACME, (m) => telemetry.latestPerSignalInSegments(m, ACME, segments, at(-200)))).size).toBe(0);
    const atTwo = await asTenant(ACME, (m) => telemetry.latestPerSignalInSegments(m, ACME, segments, at(2)));
    // IMEI-A's reading at 2 is outside its segment, and IMEI-B's first is at 5: -5 is the newest.
    expect(atTwo.get('vib_x')!.getTime()).toBe(at(-5).getTime());
  });

  it('latestPerSignal: the newest reading per signal, however far back', async () => {
    const got = await asTenant(ACME, (m) => telemetry.latestPerSignal(m, ACME, IMEIS, SIGNALS));
    expectAnswer(got, expected.latestPerSignal(IMEIS, SIGNALS));
    expect(got.size).toBe(3);
    // IMEI-B's last reading, at 177 + 3.
    expect(got.get('vib_x')!.getTime()).toBe(at(180).getTime());
  });

  it("another account's session gets nothing for ACME's loggers, though GridDB holds them", async () => {
    // GridDB has no row policy: the catalog, read through GLOBEX's session, is what refuses.
    const got = await asTenant(GLOBEX, (m) => telemetry.read(m, ACME, IMEIS, SIGNALS, at(-60), at(60)));
    expect(got.size).toBe(0);
    const latest = await asTenant(GLOBEX, (m) => telemetry.latestPerSignal(m, ACME, IMEIS, SIGNALS));
    expect(latest.size).toBe(0);
    // And GLOBEX's own logger is visible to GLOBEX.
    const own = await asTenant(GLOBEX, (m) => telemetry.read(m, GLOBEX, ['IMEI-G'], ['vib_x'], at(-60), at(60)));
    expect(own.get('vib_x')?.length).toBeGreaterThan(0);
  });

  it('reads only the containers the catalog names: a window inside one month opens one per series', async () => {
    const window = jest.spyOn(memoryGridDb(), 'window');
    try {
      await asTenant(ACME, (m) => telemetry.read(m, ACME, ['IMEI-A'], ['vib_x'], at(10), at(60)));
      expect(window).toHaveBeenCalledTimes(1);
    } finally {
      window.mockRestore();
    }
  });

  it('serves from whatever GridDB is installed, through the handle every reader holds', async () => {
    const gd = memoryGridDb();
    // A GridDB that answers every window with -1: what `telemetry` returns must be its answer.
    const lying: SeriesBackend & TelemetryWriteStore = {
      ping: () => gd.ping(),
      write: (r) => gd.write(r),
      window: async (key: SeriesKey, month: Date, from: Date, to: Date) =>
        (await gd.window(key, month, from, to)).map((r) => ({ ...r, value: -1 })),
      newest: (key, month, a, b) => gd.newest(key, month, a, b),
    };
    setTelemetryStoreForTests(lying);
    try {
      const got = await asTenant(ACME, (m) => telemetry.read(m, ACME, ['IMEI-A'], ['vib_x'], at(10), at(60)));
      expect(got.get('vib_x')!.length).toBeGreaterThan(0);
      expect(got.get('vib_x')!.every((r) => r.value === -1)).toBe(true);
    } finally {
      setTelemetryStoreForTests(gd);
    }
  });

  describe('the series catalog', () => {
    const catalog = () => runTenantSpanning(app, 'test catalog', (m) => m.query(
      `SELECT tenant_id, imei, signal, month, first_at, last_at, last_received_at FROM telemetry_series_month ORDER BY 1, 2, 3, 4`));

    it('holds one row per series per month, with its first and last reading', async () => {
      const rows = await catalog();
      // 2 loggers x 3 signals x 2 months, plus GLOBEX's one series x 2 months.
      expect(rows).toHaveLength(14);
      const a = rows.find((r: { imei: string; signal: string; last_at: Date }) => r.imei === 'IMEI-A' && r.signal === 'vib_x'
        && new Date(r.last_at) >= MONTH);
      expect(new Date(a.first_at).getTime()).toBe(at(2).getTime());
      expect(new Date(a.last_at).getTime()).toBe(at(177).getTime());
    });

    it('is written by the writers as they write GridDB, revisions included', async () => {
      const first = at(300);
      const revised = new Date(first.getTime() + 3_600_000);
      const write = (value: number, receivedAt: Date) => runTenantSpanning(app, 'test motor', (m) => telemetry.upsertMinutes(m, [{
        tenantId: ACME, imei: 'IMEI-M', signal: 'motor_starts', value, unit: 'starts', at: first, receivedAt, source: 'live',
      }]));
      await write(1, first);
      let row = (await catalog()).find((r: { imei: string }) => r.imei === 'IMEI-M');
      expect(new Date(row.last_received_at).getTime()).toBe(first.getTime());
      await write(2, revised);
      row = (await catalog()).find((r: { imei: string }) => r.imei === 'IMEI-M');
      expect(new Date(row.last_received_at).getTime()).toBe(revised.getTime());
    });

    it('two writers fired together both settle, and the rows cover both', async () => {
      const r = (signal: string, value: number, minute: number) => ({ tenantId: ACME, imei: 'IMEI-C', signal, value, at: at(minute) });
      const results = await Promise.allSettled([
        seedReadings(app, [r('vib_x', 1, -1), r('temp', 1, -1), r('temp', 2, 5)]),
        seedReadings(app, [r('temp', 2, 5), r('vib_x', 2, 5), r('vib_x', 1, -1)]),
      ]);
      expect(results.map((x) => x.status)).toEqual(['fulfilled', 'fulfilled']);
      // -1 is last month, 5 is this month: two months per signal.
      expect((await catalog()).filter((x: { imei: string }) => x.imei === 'IMEI-C')).toHaveLength(4);
      // Each reading was stored once, whichever writer got there first.
      expect(memoryGridDb().all(ACME).filter((x) => x.imei === 'IMEI-C')).toHaveLength(4);
    });

    it('refuses a write from a tenant session', async () => {
      await expect(asTenant(ACME, (m) => m.query(
        `INSERT INTO telemetry_series_month (tenant_id, imei, signal, month, first_at, last_at, last_received_at)
         VALUES ($1, 'FAKE', 'vib_x', $2::date, $3, $3, $3)`, [ACME, MONTH, MONTH]))).rejects.toThrow(/row-level security/);
    });
  });

  // Last: it takes the catalog away and brings back an empty one.
  it('down path: TelemetrySeriesCatalog1767000000000 removes the catalog', async () => {
    await undoMigrationNamed(owner, 'TelemetrySeriesCatalog1767000000000');
    await expect(owner.query(`SELECT 1 FROM telemetry_series_month`)).rejects.toThrow(/does not exist/);
    await owner.runMigrations({ transaction: 'all' });
  }, 60_000);
});
