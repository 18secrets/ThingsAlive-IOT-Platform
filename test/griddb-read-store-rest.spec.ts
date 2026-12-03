import { DataSource, EntityManager } from 'typeorm';
import { runTenantSpanning, withTenantId } from '../src/scope/tenant-session';
import { containerName, SeriesBackend, SeriesKey, SeriesRow } from '../src/telemetry/griddb/griddb-store';
import { canonical, ComparingTelemetryStore, firstDifference, trimTiedEdge } from '../src/telemetry/store/comparing-telemetry-store';
import { GRIDDB_READ_METHODS, GriddbTelemetryStore } from '../src/telemetry/store/griddb-telemetry-store';
import { PostgresTelemetryStore } from '../src/telemetry/store/postgres-telemetry-store';
import { MachineRef, Queryable } from '../src/telemetry/store/telemetry-store';
import { createAppDataSource, createTestDataSource, describeDb, ensureFixtureMonths } from './db';

/**
 * GridDB as the mirror leaves it, filled from `telemetry_reading` itself, so a difference
 * below is the read store's arithmetic and never a copy that drifted. `arrivals` is the
 * received_at query the production store runs as TQL.
 */
class MemoryGridDb implements SeriesBackend {
  containers = new Map<string, SeriesRow[]>();
  load(rows: { tenant_id: string; imei: string; signal: string; value: number; unit: string | null; source_timestamp: Date; received_at: Date; source: string }[]) {
    this.containers.clear();
    for (const r of rows) {
      const name = containerName({ tenantId: r.tenant_id, imei: r.imei, signal: r.signal, sourceTimestamp: new Date(r.source_timestamp) });
      const list = this.containers.get(name) ?? [];
      list.push({ at: new Date(r.source_timestamp), value: Number(r.value), unit: r.unit, receivedAt: new Date(r.received_at), source: r.source });
      this.containers.set(name, list.sort((a, b) => a.at.getTime() - b.at.getTime()));
    }
  }
  protected rows(key: SeriesKey, month: Date) {
    return this.containers.get(containerName({ ...key, sourceTimestamp: month })) ?? [];
  }
  async window(key: SeriesKey, month: Date, from: Date, to: Date) {
    return this.rows(key, month).filter((r) => r.at >= from && r.at <= to);
  }
  async newest(key: SeriesKey, month: Date, notBefore: Date, notAfter: Date) {
    return this.rows(key, month).filter((r) => r.at >= notBefore && r.at <= notAfter).pop() ?? null;
  }
  async arrivals(key: SeriesKey, month: Date, after: Date, upTo: Date) {
    return this.rows(key, month).filter((r) => r.receivedAt > after && r.receivedAt <= upTo);
  }
}

/** A stand-in that knows only windows, as the first read store's tests' did. */
class WindowsOnly implements SeriesBackend {
  constructor(private readonly src: MemoryGridDb) {}
  window(...a: Parameters<SeriesBackend['window']>) { return this.src.window(...a); }
  newest(...a: Parameters<SeriesBackend['newest']>) { return this.src.newest(...a); }
}

/**
 * The rest of the port's reads, answered from GridDB (D65, task QGDB3-read, second half).
 *
 * Each is asked the same question of both stores, over the same readings, through the
 * same tenant session, and the answers must be equal. The bound reads are the ones the
 * SQL answered with a join to `signal_binding_version`; the readings and bindings are laid
 * out to catch the edges that join draws: a tenure ending exactly on a reading
 * (exclusive), a logger moved between machines, a window crossing a month (two
 * containers), and readings that arrived days after they were taken.
 */
describeDb('griddb read store, the rest of the reads', () => {
  let owner: DataSource;
  let app: DataSource;
  const ACME = 'acme';
  const GLOBEX = 'globex';
  const SRC = 'legacy';
  const M1: MachineRef = { sourceSystem: SRC, externalId: 'M1' };
  const M2: MachineRef = { sourceSystem: SRC, externalId: 'M2' };
  const NOBODY: MachineRef = { sourceSystem: SRC, externalId: 'NOBODY' };
  const pg = new PostgresTelemetryStore();
  const gd = new MemoryGridDb();
  const griddb = new GriddbTelemetryStore(gd, pg);

  // The first of this month, so the readings straddle last month and this one.
  const MONTH = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1));
  const at = (minutes: number) => new Date(MONTH.getTime() + minutes * 60_000);

  type Row = { tenant: string; imei: string; signal: string; value: number; at: Date; received?: Date; source?: string; unit?: string };
  const insert = (rows: Row[]) =>
    runTenantSpanning(app, 'test ingest', async (m) => {
      for (const r of rows) {
        await m.query(
          `INSERT INTO telemetry_reading (tenant_id, imei, signal, value, unit, source_timestamp, received_at, source)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT DO NOTHING`,
          [r.tenant, r.imei, r.signal, r.value, r.unit ?? null, r.at, r.received ?? r.at, r.source ?? 'live'],
        );
      }
    });
  const bind = (machine: string, role: string, signal: string, imei: string, from: Date, to: Date | null) => owner.query(
    `INSERT INTO signal_binding_version (tenant_id, source_system, external_id, signal_key, measurement_role, component_id,
       origin, imei, channel, canonical_unit, valid_from, valid_to, is_primary, status, discovered_by, approved_by, approved_at)
     VALUES ($1, $2, $3, $4, $5, '', 'physical', $6, $4, 'x', $7, $8, true, 'active', 'manual', 'u', $7)`,
    [ACME, SRC, machine, signal, role, imei, from, to],
  );
  const asTenant = <R>(tenant: string, fn: (m: EntityManager) => Promise<R>) => withTenantId(app, tenant, fn);
  const both = async <R>(tenant: string, call: (store: PostgresTelemetryStore | GriddbTelemetryStore, m: EntityManager) => Promise<R>) =>
    asTenant(tenant, async (m) => [await call(pg, m), await call(griddb, m)] as const);
  const expectSame = (want: unknown, got: unknown) => expect(firstDifference(canonical(want), canonical(got))).toBeNull();
  /** Same answer from both, and a non-trivial one: a parity of two empty lists proves nothing. */
  const expectSameNonEmpty = (want: unknown, got: unknown) => {
    expectSame(want, got);
    expect(Array.isArray(want) ? want.length : 1).toBeGreaterThan(0);
  };

  beforeAll(async () => {
    owner = await createTestDataSource();
    await owner.query(`DROP SCHEMA public CASCADE; CREATE SCHEMA public;`);
    await owner.runMigrations({ transaction: 'all' });
    await ensureFixtureMonths(owner, at(-24 * 60 * 3), at(24 * 60 * 10));
    for (const t of [ACME, GLOBEX]) await owner.query(`INSERT INTO tenant (tenant_id, name) VALUES ($1, $1)`, [t]);
    const [{ id: plant }] = await owner.query(`INSERT INTO plant (tenant_id, code, name) VALUES ('acme', 'yard', 'Yard') RETURNING id`);
    for (const id of ['M1', 'M2']) {
      await owner.query(
        `INSERT INTO equipment_profile (tenant_id, source_system, external_id, name, plant_id, tier, readiness, updated_by)
         VALUES ($1, $2, $3, $3, $4, 'standard', '{}'::jsonb, 'u')`, [ACME, SRC, id, plant]);
    }
    app = await createAppDataSource();

    // M1's vibration logger moved from IMEI-A to IMEI-B at t = 2, which is a reading time
    // of IMEI-A's: that reading is B's tenure's, not A's. Its temperature is IMEI-A's
    // from t = -100. M2 is the twin's: engine load from IMEI-B, running status from IMEI-C.
    await bind('M1', 'vibration', 'vib_x', 'IMEI-A', at(-180), at(2));
    await bind('M1', 'vibration', 'vib_x', 'IMEI-B', at(2), null);
    await bind('M1', 'temperature', 'temp', 'IMEI-A', at(-100), null);
    await bind('M2', 'engine_load', 'current', 'IMEI-B', at(-180), null);
    await bind('M2', 'engine_running_status', 'running', 'IMEI-C', at(-180), null);

    const rows: Row[] = [];
    // Two loggers, three signals, a reading every 7 minutes from 3 h before the month to
    // 3 h after it; IMEI-B 3 minutes after IMEI-A, so two devices never share an instant.
    // Every fifth reading is from an import, which a baseline counts apart from live ones.
    for (const [d, imei] of ['IMEI-A', 'IMEI-B'].entries()) {
      for (const [i, signal] of ['vib_x', 'temp', 'current'].entries()) {
        for (let t = -180, k = 0; t <= 180; t += 7, k++) {
          rows.push({
            tenant: ACME, imei, signal, value: Math.sin(t + i) * 10 + i / 3 + d / 10, at: at(t + 3 * d), unit: 'u',
            source: k % 5 === 0 ? 'import' : 'live',
          });
        }
      }
    }
    // A logger backlog: IMEI-A's temperature from t = 40 to 80 reached 2.0 four days late.
    for (const r of rows) {
      if (r.imei === 'IMEI-A' && r.signal === 'temp' && r.at >= at(40) && r.at <= at(80)) r.received = at(4 * 24 * 60 + (r.at.getTime() - MONTH.getTime()) / 60_000);
    }
    // Where IMEI-A said it was.
    for (let t = -180; t <= 180; t += 11) {
      rows.push({ tenant: ACME, imei: 'IMEI-A', signal: 'latitude', value: 12 + t / 1000, at: at(t) });
      rows.push({ tenant: ACME, imei: 'IMEI-A', signal: 'longitude', value: 77 + t / 1000, at: at(t) });
    }
    // Engine running status: off until t = 60, then on.
    for (let t = -180; t <= 180; t += 1) rows.push({ tenant: ACME, imei: 'IMEI-C', signal: 'running', value: t >= 60 ? 1 : 0, at: at(t) });
    // A motor's starts per minute, across the month boundary.
    for (let t = -90; t <= 90; t += 1) rows.push({ tenant: ACME, imei: 'IMEI-M', signal: 'motor_starts', value: (t + 200) % 3, at: at(t) });
    // Another account's logger, simulated for an hour: never visible to ACME.
    for (let t = -180; t <= 180; t += 7) {
      rows.push({ tenant: GLOBEX, imei: 'IMEI-G', signal: 'vib_x', value: 999, at: at(t), source: t >= 0 && t < 60 ? 'simulated' : 'live' });
    }
    await insert(rows);
    gd.load(await runTenantSpanning(app, 'test copy', (m) => m.query(`SELECT * FROM telemetry_reading`)));
    // GridDB now holds everything Postgres does, so the repair that lists it is exact.
    await owner.query(`SELECT telemetry_series_rebuild()`);
  }, 60_000);

  afterAll(async () => {
    await app?.destroy();
    await owner?.destroy();
  });

  const IMEIS = ['IMEI-A', 'IMEI-B'];
  const SIGNALS = ['vib_x', 'temp', 'current', 'never_sent'];
  // Readings are at t = -180 + 7k minutes (IMEI-A): -173 and 170 are reading times.
  const windows: [string, Date, Date][] = [
    ['inside last month', at(-170), at(-20)],
    ['across the month boundary', at(-60), at(60)],
    ['bounds landing exactly on readings', at(-173), at(170)],
    ['a single instant', at(-5), at(-5)],
    ['nothing inside', at(500), at(600)],
  ];

  it.each([at(-1000), at(-60), at(170), at(176), at(177), at(500)])('latestPerDeviceSignal since %s', async (since) => {
    const [want, got] = await both(ACME, (s, m) => s.latestPerDeviceSignal(m, ACME, ['IMEI-A', 'IMEI-B', 'IMEI-C'], since));
    expectSame(want, got);
  });

  describe.each(windows)('a window %s', (_, from, to) => {
    it('latestPositions', async () => {
      const [want, got] = await both(ACME, (s, m) => s.latestPositions(m, ACME, ['IMEI-A', 'IMEI-B'], from, to));
      expectSame(want, got);
    });
    it('baselineAggregates, every hour of the window', async () => {
      const [want, got] = await both(ACME, (s, m) => s.baselineAggregates(m, ACME, IMEIS, from, to, M1, null));
      expectSame(want, got);
    });
    it('baselineAggregates inside two operating periods', async () => {
      const periods = [{ start: at(-60), end: at(-30) }, { start: at(10), end: at(45) }];
      const [want, got] = await both(ACME, (s, m) => s.baselineAggregates(m, ACME, IMEIS, from, to, M1, periods));
      expectSame(want, got);
    });
    it.each([10_000, 9])('influenceWindow capped at %i', async (cap) => {
      const args = [null, ACME, IMEIS, SIGNALS, from, to, cap];
      const [want, got] = await both(ACME, (s, m) => s.influenceWindow(m, ACME, IMEIS, SIGNALS, from, to, cap));
      expectSame(trimTiedEdge('influenceWindow', args, want), trimTiedEdge('influenceWindow', args, got));
    });
    it.each([300, 3600])('bucketsBackFrom by %i s', async (bucket) => {
      const [want, got] = await both(ACME, (s, m) => s.bucketsBackFrom(m, ACME, IMEIS, 'vib_x', from, to, bucket));
      expectSame(want, got);
    });
    it.each([10_000, 5])('boundWindow capped at %i', async (cap) => {
      const args = [null, ACME, M1, from, to, cap];
      const [want, got] = await both(ACME, (s, m) => s.boundWindow(m, ACME, M1, from, to, cap));
      expectSame(trimTiedEdge('boundWindow', args, want), trimTiedEdge('boundWindow', args, got));
    });
    it('deviceWindow', async () => {
      const [want, got] = await both(ACME, (s, m) => s.deviceWindow(m, ACME, 'IMEI-A', from, to));
      expectSame(want, got);
    });
    it('anySimulated, across both accounts', async () => {
      const ask = (s: PostgresTelemetryStore | GriddbTelemetryStore) =>
        runTenantSpanning(app, 'test eval replay', (m) => s.anySimulated(m, [ACME, GLOBEX], from, to));
      expect(await ask(griddb)).toBe(await ask(pg));
    });
  });

  it('the windows are not all empty: the parity above compares readings, not nothing', async () => {
    const [want] = await both(ACME, (s, m) => s.boundWindow(m, ACME, M1, at(-60), at(60), 10_000));
    expect(want.length).toBeGreaterThan(20);
    const [base] = await both(ACME, (s, m) => s.baselineAggregates(m, ACME, IMEIS, at(-173), at(170), M1, null));
    // Bound by device, not by signal: both loggers' every signal, positions included.
    expect(base.length).toBe(5);
  });

  it('baselineAggregates with an empty schedule: no operating period, so nothing', async () => {
    const [want, got] = await both(ACME, (s, m) => s.baselineAggregates(m, ACME, IMEIS, at(-173), at(170), M1, []));
    expectSame(want, got);
    expect(got).toHaveLength(0);
  });

  it('baselineAggregates counts days as the session does, in its own time zone', async () => {
    // Across the month boundary at midnight UTC: one day in UTC, two in Kolkata.
    for (const tz of ['UTC', 'Asia/Kolkata', 'America/Los_Angeles']) {
      const [want, got] = await asTenant(ACME, async (m) => {
        await m.query(`SET LOCAL TimeZone = '${tz}'`);
        return [await pg.baselineAggregates(m, ACME, IMEIS, at(-173), at(170), M1, null),
          await griddb.baselineAggregates(m, ACME, IMEIS, at(-173), at(170), M1, null)] as const;
      });
      expectSame(want, got);
    }
  });

  it('latestValuePerSignal: the newest per signal across the loggers, however far back', async () => {
    const [want, got] = await both(ACME, (s, m) => s.latestValuePerSignal(m, ACME, IMEIS, SIGNALS));
    expectSameNonEmpty(want, got);
  });

  it.each([at(-200), at(-100), at(1), at(2), at(3), at(500)])('latestPerBoundRole at %s', async (moment) => {
    const [want, got] = await both(ACME, (s, m) => s.latestPerBoundRole(
      m, ACME, [M1, M2, NOBODY], moment, ['vibration', 'temperature', 'engine_load', 'engine_running_status', 'nothing']));
    expectSame(want, got);
  });

  it.each(['vib_x', 'current', 'running', 'never_sent'])('latestBoundSignalPerMachine for %s', async (signal) => {
    const [want, got] = await both(ACME, (s, m) => s.latestBoundSignalPerMachine(m, ACME, signal));
    expectSame(want, got);
  });

  it('firstReadingAt', async () => {
    const [want, got] = await both(ACME, (s, m) => s.firstReadingAt(m, ACME, IMEIS));
    expect(got?.getTime()).toBe(want?.getTime());
    expect(want).not.toBeNull();
    const [none, noneGd] = await both(ACME, (s, m) => s.firstReadingAt(m, ACME, ['IMEI-NEVER']));
    expect(none).toBeNull();
    expect(noneGd).toBeNull();
  });

  it.each([
    ['from before everything', at(-1000), 10_000],
    ['from mid-window', at(-60), 10_000],
    ['capped, across the month', at(-200), 7],
    ['after everything', at(500), 10],
  ] as const)('boundSince %s', async (_, since, cap) => {
    const args = [null, ACME, M1, since, cap];
    const [want, got] = await both(ACME, (s, m) => s.boundSince(m, ACME, M1, since, cap));
    expectSame(trimTiedEdge('boundSince', args, want), trimTiedEdge('boundSince', args, got));
  });

  describe('boundLateArrivals, by the arrival clock', () => {
    const cases: [string, Date, Date][] = [
      ['everything', at(-1000), at(10 * 24 * 60)],
      ['only the backlog, days later', at(200), at(10 * 24 * 60)],
      ['part of the backlog', at(4 * 24 * 60 + 50), at(4 * 24 * 60 + 70)],
      ['nothing arrived', at(20 * 24 * 60), at(21 * 24 * 60)],
    ];
    it.each(cases)('%s', async (_, since, upTo) => {
      const [want, got] = await both(ACME, (s, m) => s.boundLateArrivals(m, ACME, M1, since, upTo));
      expectSame(want, got);
    });
    it.each(cases)('%s, from a GridDB stand-in without the arrivals query', async (_, since, upTo) => {
      const fallback = new GriddbTelemetryStore(new WindowsOnly(gd), pg);
      const [want, got] = await asTenant(ACME, async (m) => [
        await pg.boundLateArrivals(m, ACME, M1, since, upTo), await fallback.boundLateArrivals(m, ACME, M1, since, upTo)] as const);
      expectSame(want, got);
    });
    it('finds the backlog: the parity is over real arrivals', async () => {
      const [[late]] = await both(ACME, (s, m) => s.boundLateArrivals<{ count: number }>(m, ACME, M1, at(200), at(10 * 24 * 60)));
      expect(late.count).toBeGreaterThan(0);
    });
  });

  it('startsInHourBefore: the hour ending at each asked minute, for the minutes that hold a reading', async () => {
    const minutes = [at(-90), at(-30), at(0), at(1), at(59), at(90), at(91), at(-30)];
    const [want, got] = await both(ACME, (s, m) => s.startsInHourBefore(m, ACME, 'IMEI-M', minutes));
    expectSameNonEmpty(want, got);
  });

  it('countStored: each asked key once per time it is asked, stored or not', async () => {
    const keys = [
      ['IMEI-A', 'vib_x', at(-173)], ['IMEI-A', 'vib_x', at(-172)], ['IMEI-B', 'temp', at(-170)],
      ['IMEI-B', 'temp', at(-170)], ['IMEI-A', 'never_sent', at(0)], ['IMEI-A', 'temp', at(4)],
    ] as const;
    const [want, got] = await both(ACME, (s, m) => s.countStored(
      m, ACME, keys.map((k) => k[0]), keys.map((k) => k[1]), keys.map((k) => k[2].toISOString())));
    expect(got).toBe(want);
    // -173 is IMEI-A's; -170 is IMEI-B's, asked twice; -172 and 4 fall between readings.
    expect(want).toBe(3);
  });

  it.each([at(30), at(61), at(62), at(120), at(500)])('twinEngineLoadTargets at %s', async (now) => {
    const [want, got] = await both(ACME, (s, m) => s.twinEngineLoadTargets(m, ACME, now));
    expectSame(want, got);
  });

  it("another account's session gets nothing for ACME's machines and loggers, though GridDB holds them", async () => {
    // GridDB has no row policy: the catalog and the bindings, read through GLOBEX's session, refuse.
    const asks: ((s: PostgresTelemetryStore | GriddbTelemetryStore, m: Queryable) => Promise<unknown>)[] = [
      (s, m) => s.boundWindow(m, ACME, M1, at(-60), at(60), 10_000),
      (s, m) => s.deviceWindow(m, ACME, 'IMEI-A', at(-60), at(60)),
      (s, m) => s.latestValuePerSignal(m, ACME, IMEIS, SIGNALS),
      (s, m) => s.latestPerDeviceSignal(m, ACME, IMEIS, at(-1000)),
      (s, m) => s.latestPositions(m, ACME, IMEIS, at(-60), at(60)),
      (s, m) => s.influenceWindow(m, ACME, IMEIS, SIGNALS, at(-60), at(60), 100),
      (s, m) => s.anySimulated(m, [ACME], at(-1000), at(1000)),
    ];
    for (const ask of asks) {
      const [want, got] = await both(GLOBEX, ask);
      expectSame(want, got);
      expect(got === false || (Array.isArray(got) && got.length === 0)).toBe(true);
    }
    // And GLOBEX's own simulated hour is visible to GLOBEX.
    expect(await asTenant(GLOBEX, (m) => griddb.anySimulated(m, [GLOBEX], at(-1000), at(1000)))).toBe(true);
  });

  describe('compare mode', () => {
    const LATER = () => at(30 * 24 * 60);

    it('compares every read the GridDB store answers, and finds them the same', async () => {
      const cmp = new ComparingTelemetryStore(pg, griddb, GRIDDB_READ_METHODS, LATER);
      const store = cmp.asStore();
      await asTenant(ACME, async (m) => {
        await store.boundWindow(m, ACME, M1, at(-60), at(60), 10_000);
        await store.boundSince(m, ACME, M1, at(-60), 50);
        await store.boundLateArrivals(m, ACME, M1, at(200), at(10 * 24 * 60));
        await store.baselineAggregates(m, ACME, IMEIS, at(-173), at(170), M1, null);
        await store.countStored(m, ACME, ['IMEI-A'], ['vib_x'], [at(-173).toISOString()]);
      });
      for (const method of ['boundWindow', 'boundSince', 'boundLateArrivals', 'baselineAggregates', 'countStored']) {
        expect([method, cmp.tally.get(method)]).toEqual([method, { same: 1, differ: 0, failed: 0, unsettled: 0 }]);
      }
    });

    it('leaves an unbounded read whose answer is still inside the last two minutes uncompared', async () => {
      // The clock stands one minute after M1's newest reading (IMEI-B's, at 180).
      const cmp = new ComparingTelemetryStore(pg, griddb, GRIDDB_READ_METHODS, () => at(181));
      await asTenant(ACME, (m) => cmp.asStore().boundSince(m, ACME, M1, at(-60), 50));
      await asTenant(ACME, (m) => cmp.asStore().countStored(m, ACME, ['IMEI-B'], ['vib_x'], [at(180).toISOString()]));
      expect(cmp.tally.get('boundSince')).toEqual({ same: 0, differ: 0, failed: 0, unsettled: 1 });
      expect(cmp.tally.get('countStored')).toEqual({ same: 0, differ: 0, failed: 0, unsettled: 1 });
    });

    it('ignores which of several readings tied at a capped read\'s cut each store kept, and nothing else', () => {
      const row = (signal: string, minute: number) => ({ signal, value: 1, source_timestamp: at(minute) });
      const args = [null, ACME, M1, at(0), 3];
      const a = [row('vib_x', 10), row('temp', 9), row('vib_x', 9)];
      const b = [row('vib_x', 10), row('temp', 9), row('current', 9)];
      expectSame(trimTiedEdge('boundSince', args, a), trimTiedEdge('boundSince', args, b));
      // Not at the cut: a difference.
      const c = [row('temp', 10), row('temp', 9), row('vib_x', 9)];
      expect(firstDifference(canonical(trimTiedEdge('boundSince', args, a)), canonical(trimTiedEdge('boundSince', args, c)))).not.toBeNull();
      // Short of the cap there is no cut, so every row counts.
      expect(firstDifference(canonical(trimTiedEdge('boundSince', [null, ACME, M1, at(0), 4], a)),
        canonical(trimTiedEdge('boundSince', [null, ACME, M1, at(0), 4], b)))).not.toBeNull();
    });

    it('counts a GridDB that answers a bound read differently', async () => {
      const wrong = new (class extends MemoryGridDb {
        async window(key: SeriesKey, month: Date, from: Date, to: Date) {
          return (await super.window(key, month, from, to)).map((r) => ({ ...r, value: r.value + 0.5 }));
        }
      })();
      wrong.containers = gd.containers;
      const cmp = new ComparingTelemetryStore(pg, new GriddbTelemetryStore(wrong, pg), GRIDDB_READ_METHODS, LATER);
      await asTenant(ACME, (m) => cmp.asStore().boundWindow(m, ACME, M1, at(-60), at(60), 10_000));
      expect(cmp.tally.get('boundWindow')).toEqual({ same: 0, differ: 1, failed: 0, unsettled: 0 });
    });
  });
});
