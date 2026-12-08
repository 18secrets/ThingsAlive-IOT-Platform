import { DataSource, EntityManager } from 'typeorm';
import { runTenantSpanning, withTenantId } from '../src/scope/tenant-session';
import { SeriesBackend } from '../src/telemetry/griddb/griddb-store';
import { GriddbTelemetryStore } from '../src/telemetry/store/griddb-telemetry-store';
import { MachineRef, Queryable } from '../src/telemetry/store/telemetry-store';
import { telemetry } from '../src/telemetry/store/telemetry-store.factory';
import { memoryGridDb, seedReadings } from './support/memory-griddb';
import { createAppDataSource, createTestDataSource, describeDb } from './db';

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
 * A capped read that filled its cap, without the rows sharing the last row's moment.
 * Several signals of one logger share an instant, and a LIMIT that falls among them may
 * keep any of them: the SQL promised no order there, so which ones were kept is not a
 * fact to hold the store to. Everything before that moment is still compared, and so is
 * the length.
 */
function trimTiedEdge<R extends Record<string, unknown>>(answer: R[], cap: number, by: keyof R): unknown {
  if (answer.length === 0 || answer.length < cap) return answer;
  const edge = new Date(answer[answer.length - 1][by] as Date).getTime();
  return { rows: answer.filter((r) => new Date(r[by] as Date).getTime() !== edge), length: answer.length };
}

/**
 * The rest of the port's reads, answered from GridDB (D65, task QGDB3-read, second half).
 *
 * These were proved equal to the Postgres store's SQL while both existed. That store is
 * gone with `telemetry_reading`, so each answer is now held to what the SQL defined,
 * worked out here from the fixture and the bindings by those definitions: which bounds
 * are inclusive, a tenure valid over `[valid_from, valid_to)`, a machine's readings
 * being its devices' readings while bound to it (by device, not by signal), the session's
 * own day for `date_trunc('day')`, and arrivals found by `received_at`. Literals beside
 * them pin the edges, so a mistake shared by the store and the definition still has to
 * get past a number someone counted.
 *
 * The readings and bindings are laid out to catch the edges the join drew: a tenure
 * ending exactly on a reading (exclusive), a logger moved between machines, a window
 * crossing a month (two containers), and readings that arrived days after they were taken.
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

  /**
   * The store over the shared in-memory GridDB, with the `received_at` query the
   * production store runs as TQL. `telemetry` itself is the same store without it, which
   * is the fallback the late-arrival cases are also run through.
   */
  const gd = memoryGridDb();
  const withArrivals: SeriesBackend = {
    window: (key, month, from, to) => gd.window(key, month, from, to),
    newest: (key, month, a, b) => gd.newest(key, month, a, b),
    arrivals: async (key, month, after, upTo) =>
      (await gd.window(key, month, new Date(0), new Date(8.64e15))).filter((r) => r.receivedAt > after && r.receivedAt <= upTo),
  };
  const griddb = new GriddbTelemetryStore(withArrivals, gd);

  // The first of this month, so the readings straddle last month and this one.
  const MONTH = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1));
  const at = (minutes: number) => new Date(MONTH.getTime() + minutes * 60_000);

  type Row = { tenantId: string; imei: string; signal: string; value: number; at: Date; receivedAt: Date; source: string; unit: string | null };
  const fixture: Row[] = [];
  const add = (r: Omit<Row, 'receivedAt' | 'source' | 'unit'> & Partial<Row>) =>
    fixture.push({ receivedAt: r.at, source: 'live', unit: null, ...r });

  type Binding = { machine: string; role: string; signal: string; imei: string; from: Date; to: Date | null };
  // M1's vibration logger moved from IMEI-A to IMEI-B at t = 2, which is a reading time
  // of IMEI-A's: that reading is B's tenure's, not A's. Its temperature is IMEI-A's
  // from t = -100. M2 is the twin's: engine load from IMEI-B, running status from IMEI-C.
  const bindings: Binding[] = [
    { machine: 'M1', role: 'vibration', signal: 'vib_x', imei: 'IMEI-A', from: at(-180), to: at(2) },
    { machine: 'M1', role: 'vibration', signal: 'vib_x', imei: 'IMEI-B', from: at(2), to: null },
    { machine: 'M1', role: 'temperature', signal: 'temp', imei: 'IMEI-A', from: at(-100), to: null },
    { machine: 'M2', role: 'engine_load', signal: 'current', imei: 'IMEI-B', from: at(-180), to: null },
    { machine: 'M2', role: 'engine_running_status', signal: 'running', imei: 'IMEI-C', from: at(-180), to: null },
  ];

  // Two loggers, three signals, a reading every 7 minutes from 3 h before the month to
  // 3 h after it; IMEI-B 3 minutes after IMEI-A, so two devices never share an instant.
  // Every fifth reading is from an import, which a baseline counts apart from live ones.
  for (const [d, imei] of ['IMEI-A', 'IMEI-B'].entries()) {
    for (const [i, signal] of ['vib_x', 'temp', 'current'].entries()) {
      for (let t = -180, k = 0; t <= 180; t += 7, k++) {
        const when = at(t + 3 * d);
        // A logger backlog: IMEI-A's temperature from t = 40 to 80 reached 2.0 four days late.
        const late = imei === 'IMEI-A' && signal === 'temp' && when >= at(40) && when <= at(80);
        add({
          tenantId: ACME, imei, signal, value: Math.sin(t + i) * 10 + i / 3 + d / 10, at: when, unit: 'u',
          source: k % 5 === 0 ? 'import' : 'live', receivedAt: late ? at(4 * 24 * 60 + t + 3 * d) : when,
        });
      }
    }
  }
  // Where IMEI-A said it was.
  for (let t = -180; t <= 180; t += 11) {
    add({ tenantId: ACME, imei: 'IMEI-A', signal: 'latitude', value: 12 + t / 1000, at: at(t) });
    add({ tenantId: ACME, imei: 'IMEI-A', signal: 'longitude', value: 77 + t / 1000, at: at(t) });
  }
  // Engine running status: off until t = 60, then on.
  for (let t = -180; t <= 180; t += 1) add({ tenantId: ACME, imei: 'IMEI-C', signal: 'running', value: t >= 60 ? 1 : 0, at: at(t) });
  // A motor's starts per minute, across the month boundary.
  for (let t = -90; t <= 90; t += 1) add({ tenantId: ACME, imei: 'IMEI-M', signal: 'motor_starts', value: (t + 200) % 3, at: at(t) });
  // Another account's logger, simulated for an hour: never visible to ACME.
  for (let t = -180; t <= 180; t += 7) {
    add({ tenantId: GLOBEX, imei: 'IMEI-G', signal: 'vib_x', value: 999, at: at(t), source: t >= 0 && t < 60 ? 'simulated' : 'live' });
  }

  // ------------------------------------------------- what the SQL defined, over the fixture

  const ms = (d: Date) => d.getTime();
  const byTime = (rows: Row[]) => [...rows].sort((a, b) => ms(a.at) - ms(b.at));
  const acme = (imeis: string[]) => fixture.filter((r) => r.tenantId === ACME && imeis.includes(r.imei));
  /** Within a binding's tenure on the machine: the EXISTS every bound read carried. */
  const onMachine = (machine: MachineRef) => (r: Row) => machine.sourceSystem === SRC && bindings.some((b) =>
    b.machine === machine.externalId && b.imei === r.imei && r.at >= b.from && (!b.to || r.at < b.to));
  const newestBy = <K>(rows: Row[], key: (r: Row) => K) => {
    const out = new Map<string, Row>();
    for (const r of rows) {
      const k = JSON.stringify(key(r));
      if (!out.has(k) || r.at > out.get(k)!.at) out.set(k, r);
    }
    return [...out.values()];
  };
  const mean = (xs: number[]) => xs.reduce((a, v) => a + v, 0) / xs.length;
  const expected = {
    latestPerDeviceSignal: (imeis: string[], since: Date) =>
      newestBy(acme(imeis).filter((r) => r.at > since), (r) => [r.imei, r.signal])
        .map((r) => ({ imei: r.imei, signal: r.signal, unit: r.unit, value: r.value, at: r.at })),
    latestPositions: (imeis: string[], since: Date, until: Date) =>
      newestBy(acme(imeis).filter((r) => ['latitude', 'longitude'].includes(r.signal) && r.at > since && r.at <= until), (r) => [r.imei, r.signal])
        .map((r) => ({ imei: r.imei, signal: r.signal, value: r.value, at: r.at })),
    baselineAggregates: (imeis: string[], from: Date, to: Date, machine: MachineRef, periods: { start: Date; end: Date }[] | null, day: (d: Date) => string) => {
      const rows = byTime(acme(imeis).filter((r) => r.at >= from && r.at <= to).filter(onMachine(machine))
        .filter((r) => !periods || periods.some((p) => r.at >= p.start && r.at < p.end)));
      return [...new Set(rows.map((r) => r.signal))].map((signal) => {
        const list = rows.filter((r) => r.signal === signal);
        const values = list.map((r) => r.value);
        const mu = mean(values);
        const live = list.filter((r) => r.source === 'live').length;
        return {
          signal, mean: mu,
          stddev: values.length > 1 ? Math.sqrt(values.reduce((a, v) => a + (v - mu) ** 2, 0) / (values.length - 1)) : 0,
          sample_count: list.length, first_at: list[0].at, last_at: list[list.length - 1].at,
          days_with_data: new Set(list.map((r) => day(r.at))).size, live_count: live, other_count: list.length - live,
        };
      });
    },
    influenceWindow: (imeis: string[], signals: string[], from: Date, to: Date, cap: number) =>
      byTime(acme(imeis).filter((r) => signals.includes(r.signal) && r.at > from && r.at <= to)).slice(0, cap)
        .map((r) => ({ signal: r.signal, value: r.value, source_timestamp: r.at, source: r.source })),
    /** Grouped by floor((to - at) / bucket); each bucket's time is its newest reading's. */
    bucketsBackFrom: (imeis: string[], signal: string, from: Date, to: Date, seconds: number) => {
      const groups = new Map<number, Row[]>();
      for (const r of acme(imeis).filter((x) => x.signal === signal && x.at > from && x.at <= to)) {
        const b = Math.floor((ms(to) - ms(r.at)) / (seconds * 1000));
        groups.set(b, [...(groups.get(b) ?? []), r]);
      }
      return [...groups.values()].map((rs) => {
        const values = rs.map((r) => r.value);
        return { at: new Date(Math.max(...rs.map((r) => ms(r.at)))), avg: mean(values), min: Math.min(...values), max: Math.max(...values), count: rs.length };
      });
    },
    boundWindow: (machine: MachineRef, from: Date, to: Date, cap: number) =>
      byTime(fixture.filter((r) => r.tenantId === ACME && r.at > from && r.at <= to).filter(onMachine(machine))).slice(0, cap)
        .map((r) => ({ imei: r.imei, signal: r.signal, value: r.value, unit: r.unit, source_timestamp: r.at, source: r.source })),
    deviceWindow: (imei: string, since: Date, until: Date) =>
      byTime(acme([imei]).filter((r) => r.at > since && r.at <= until))
        .map((r) => ({ imei: r.imei, signal: r.signal, value: r.value, unit: r.unit, at: r.at })),
    anySimulated: (tenants: string[], from: Date, to: Date) =>
      fixture.some((r) => tenants.includes(r.tenantId) && r.source === 'simulated' && r.at >= from && r.at < to),
    latestValuePerSignal: (imeis: string[], signals: string[]) =>
      newestBy(acme(imeis).filter((r) => signals.includes(r.signal)), (r) => r.signal)
        .map((r) => ({ signal: r.signal, value: r.value, source_timestamp: r.at, source: r.source })),
    latestPerBoundRole: (machines: MachineRef[], moment: Date, roles: string[]) => {
      const best = new Map<string, { source_system: string; external_id: string; role: string; value: number; source_timestamp: Date }>();
      for (const b of bindings.filter((x) => roles.includes(x.role) && machines.some((m) => m.sourceSystem === SRC && m.externalId === x.machine))) {
        for (const r of acme([b.imei]).filter((x) => x.signal === b.signal && x.at >= b.from && (!b.to || x.at < b.to) && x.at <= moment)) {
          const k = JSON.stringify([SRC, b.machine, b.role]);
          if (!best.has(k) || r.at > best.get(k)!.source_timestamp) {
            best.set(k, { source_system: SRC, external_id: b.machine, role: b.role, value: r.value, source_timestamp: r.at });
          }
        }
      }
      return [...best.values()];
    },
    /** Joined on the device alone, whatever signal the binding names. */
    latestBoundSignalPerMachine: (signal: string) => {
      const best = new Map<string, { external_id: string; value: number; source_timestamp: Date }>();
      for (const r of fixture.filter((x) => x.tenantId === ACME && x.signal === signal)) {
        for (const b of bindings.filter((x) => x.imei === r.imei && r.at >= x.from && (!x.to || r.at < x.to))) {
          if (!best.has(b.machine) || r.at > best.get(b.machine)!.source_timestamp) {
            best.set(b.machine, { external_id: b.machine, value: r.value, source_timestamp: r.at });
          }
        }
      }
      return [...best.values()];
    },
    boundSince: (machine: MachineRef, since: Date, cap: number) =>
      byTime(fixture.filter((r) => r.tenantId === ACME && r.at >= since).filter(onMachine(machine))).reverse().slice(0, cap)
        .map((r) => ({ signal: r.signal, value: r.value, source_timestamp: r.at })),
    boundLateArrivals: (machine: MachineRef, since: Date, upTo: Date) => {
      const rows = fixture.filter((r) => r.tenantId === ACME && r.receivedAt > since && r.receivedAt <= upTo).filter(onMachine(machine));
      return [{
        earliest: rows.length ? new Date(Math.min(...rows.map((r) => ms(r.at)))) : null,
        seen_through: rows.length ? new Date(Math.max(...rows.map((r) => ms(r.receivedAt)))) : null,
        count: rows.length,
      }];
    },
    /** Each asked minute holding a reading, once, with the starts in the hour ending at it. */
    startsInHourBefore: (imei: string, minutes: Date[]) => {
      const starts = acme([imei]).filter((r) => r.signal === 'motor_starts');
      return [...new Set(minutes.map(ms))].filter((j) => starts.some((r) => ms(r.at) === j)).map((j) => ({
        minute: new Date(j),
        starts: starts.filter((t) => ms(t.at) > j - 3_600_000 && ms(t.at) <= j).reduce((a, t) => a + t.value, 0),
      }));
    },
    /** Engine-load bindings on a machine with a plant, whose running status read non-zero in the last two minutes. */
    twinEngineLoadTargets: (now: Date) => bindings.filter((b) => b.role === 'engine_load').filter((b) => bindings.some((s) =>
      s.machine === b.machine && s.role === 'engine_running_status'
      && acme([s.imei]).some((r) => r.signal === s.signal && r.value !== 0 && ms(r.at) > ms(now) - 120_000 && r.at <= now)))
      .map((b) => ({ imei: b.imei, signal_key: b.signal, external_id: b.machine })),
  };

  const asTenant = <R>(tenant: string, fn: (m: EntityManager) => Promise<R>) => withTenantId(app, tenant, fn);
  const ask = <R>(call: (m: EntityManager) => Promise<R>) => asTenant(ACME, call);
  const expectAnswer = (got: unknown, want: unknown) => expect(firstDifference(canonical(got), canonical(want))).toBeNull();
  /** The session's own day, as `date_trunc('day', ...)` took it. */
  const sessionDay = async (m: EntityManager) => {
    const [{ tz }] = await m.query(`SELECT current_setting('TimeZone') AS tz`);
    const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
    return (d: Date) => fmt.format(d);
  };

  beforeAll(async () => {
    owner = await createTestDataSource();
    await owner.query(`DROP SCHEMA public CASCADE; CREATE SCHEMA public;`);
    await owner.runMigrations({ transaction: 'all' });
    for (const t of [ACME, GLOBEX]) await owner.query(`INSERT INTO tenant (tenant_id, name) VALUES ($1, $1)`, [t]);
    const [{ id: plant }] = await owner.query(`INSERT INTO plant (tenant_id, code, name) VALUES ('acme', 'yard', 'Yard') RETURNING id`);
    for (const id of ['M1', 'M2']) {
      await owner.query(
        `INSERT INTO equipment_profile (tenant_id, source_system, external_id, name, plant_id, tier, readiness, updated_by)
         VALUES ($1, $2, $3, $3, $4, 'standard', '{}'::jsonb, 'u')`, [ACME, SRC, id, plant]);
    }
    for (const b of bindings) {
      await owner.query(
        `INSERT INTO signal_binding_version (tenant_id, source_system, external_id, signal_key, measurement_role, component_id,
           origin, imei, channel, canonical_unit, valid_from, valid_to, is_primary, status, discovered_by, approved_by, approved_at)
         VALUES ($1, $2, $3, $4, $5, '', 'physical', $6, $4, 'x', $7, $8, true, 'active', 'manual', 'u', $7)`,
        [ACME, SRC, b.machine, b.signal, b.role, b.imei, b.from, b.to],
      );
    }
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
  // Readings are at t = -180 + 7k minutes (IMEI-A): -173 and 170 are reading times.
  const windows: [string, Date, Date][] = [
    ['inside last month', at(-170), at(-20)],
    ['across the month boundary', at(-60), at(60)],
    ['bounds landing exactly on readings', at(-173), at(170)],
    ['a single instant', at(-5), at(-5)],
    ['nothing inside', at(500), at(600)],
  ];

  it.each([at(-1000), at(-60), at(170), at(176), at(177), at(500)])('latestPerDeviceSignal since %s', async (since) => {
    const got = await ask((m) => griddb.latestPerDeviceSignal(m, ACME, ['IMEI-A', 'IMEI-B', 'IMEI-C'], since));
    expectAnswer(got, expected.latestPerDeviceSignal(['IMEI-A', 'IMEI-B', 'IMEI-C'], since));
  });

  it('latestPerDeviceSignal: since is exclusive, and a device with nothing newer drops out', async () => {
    // IMEI-A's last readings are at 177; IMEI-B's at 180; IMEI-C's at 180.
    const got = await ask((m) => griddb.latestPerDeviceSignal<{ imei: string; signal: string }>(m, ACME, ['IMEI-A', 'IMEI-B', 'IMEI-C'], at(177)));
    expect(got.map((r) => `${r.imei}/${r.signal}`)).toEqual(['IMEI-B/current', 'IMEI-B/temp', 'IMEI-B/vib_x', 'IMEI-C/running']);
  });

  describe.each(windows)('a window %s', (_, from, to) => {
    it('latestPositions', async () => {
      const got = await ask((m) => griddb.latestPositions(m, ACME, ['IMEI-A', 'IMEI-B'], from, to));
      expectAnswer(got, expected.latestPositions(['IMEI-A', 'IMEI-B'], from, to));
    });
    it('baselineAggregates, every hour of the window', async () => {
      const [got, want] = await ask(async (m) => [
        await griddb.baselineAggregates(m, ACME, IMEIS, from, to, M1, null),
        expected.baselineAggregates(IMEIS, from, to, M1, null, await sessionDay(m))] as const);
      expectAnswer(got, want);
    });
    it('baselineAggregates inside two operating periods', async () => {
      const periods = [{ start: at(-60), end: at(-30) }, { start: at(10), end: at(45) }];
      const [got, want] = await ask(async (m) => [
        await griddb.baselineAggregates(m, ACME, IMEIS, from, to, M1, periods),
        expected.baselineAggregates(IMEIS, from, to, M1, periods, await sessionDay(m))] as const);
      expectAnswer(got, want);
    });
    it.each([10_000, 9])('influenceWindow capped at %i', async (cap) => {
      const got = await ask((m) => griddb.influenceWindow<Record<string, unknown>>(m, ACME, IMEIS, SIGNALS, from, to, cap));
      expectAnswer(trimTiedEdge(got, cap, 'source_timestamp'), trimTiedEdge(expected.influenceWindow(IMEIS, SIGNALS, from, to, cap), cap, 'source_timestamp'));
    });
    it.each([300, 3600])('bucketsBackFrom by %i s', async (bucket) => {
      const got = await ask((m) => griddb.bucketsBackFrom(m, ACME, IMEIS, 'vib_x', from, to, bucket));
      expectAnswer(got, expected.bucketsBackFrom(IMEIS, 'vib_x', from, to, bucket));
    });
    it.each([10_000, 5])('boundWindow capped at %i', async (cap) => {
      const got = await ask((m) => griddb.boundWindow<Record<string, unknown>>(m, ACME, M1, from, to, cap));
      expectAnswer(trimTiedEdge(got, cap, 'source_timestamp'), trimTiedEdge(expected.boundWindow(M1, from, to, cap), cap, 'source_timestamp'));
    });
    it('deviceWindow', async () => {
      const got = await ask((m) => griddb.deviceWindow(m, ACME, 'IMEI-A', from, to));
      expectAnswer(got, expected.deviceWindow('IMEI-A', from, to));
    });
    it('anySimulated, across both accounts', async () => {
      const got = await runTenantSpanning(app, 'test eval replay', (m) => griddb.anySimulated(m, [ACME, GLOBEX], from, to));
      expect(got).toBe(expected.anySimulated([ACME, GLOBEX], from, to));
    });
  });

  it('the windows are not all empty: the answers above are readings, not nothing', async () => {
    const bound = await ask((m) => griddb.boundWindow(m, ACME, M1, at(-60), at(60), 10_000));
    expect(bound.length).toBeGreaterThan(20);
    const base = await ask((m) => griddb.baselineAggregates(m, ACME, IMEIS, at(-173), at(170), M1, null));
    // Bound by device, not by signal: both loggers' every signal, positions included.
    expect(base.length).toBe(5);
    // GLOBEX's simulated hour is [0, 60), and the window's end is exclusive.
    expect(await runTenantSpanning(app, 'test', (m) => griddb.anySimulated(m, [ACME, GLOBEX], at(-60), at(60)))).toBe(true);
    expect(await runTenantSpanning(app, 'test', (m) => griddb.anySimulated(m, [ACME, GLOBEX], at(60), at(120)))).toBe(false);
  });

  it('boundWindow: a moved logger brings no earlier readings, and a device is bound, not a signal', async () => {
    const got = await ask((m) => griddb.boundWindow<{ imei: string; signal: string; source_timestamp: Date }>(m, ACME, M1, at(-10), at(10), 10_000));
    const vib = got.filter((r) => r.signal === 'vib_x').map((r) => `${r.imei}@${(ms(r.source_timestamp) - ms(MONTH)) / 60_000}`);
    // IMEI-B at -7 was before it was fitted: out. IMEI-A's vibration tenure ended at 2, but
    // its temperature tenure holds the device on M1, so its every signal stays.
    expect(vib).toEqual(['IMEI-A@-5', 'IMEI-A@2', 'IMEI-B@5', 'IMEI-A@9']);
  });

  it('baselineAggregates with an empty schedule: no operating period, so nothing', async () => {
    const got = await ask((m) => griddb.baselineAggregates(m, ACME, IMEIS, at(-173), at(170), M1, []));
    expect(got).toHaveLength(0);
  });

  it('baselineAggregates counts days as the session does, in its own time zone', async () => {
    // The window runs from 21:07 to 02:50 UTC across midnight: two days in UTC, and one
    // each in Kolkata (02:37 to 08:20) and Los Angeles (the afternoon before).
    for (const [tz, days] of [['UTC', 2], ['Asia/Kolkata', 1], ['America/Los_Angeles', 1]] as const) {
      const [got, want] = await ask(async (m) => {
        await m.query(`SET LOCAL TimeZone = '${tz}'`);
        return [await griddb.baselineAggregates<{ days_with_data: number }>(m, ACME, IMEIS, at(-173), at(170), M1, null),
          expected.baselineAggregates(IMEIS, at(-173), at(170), M1, null, await sessionDay(m))] as const;
      });
      expectAnswer(got, want);
      expect([tz, [...new Set(got.map((r) => r.days_with_data))]]).toEqual([tz, [days]]);
    }
  });

  it('latestValuePerSignal: the newest per signal across the loggers, however far back', async () => {
    const got = await ask((m) => griddb.latestValuePerSignal<{ signal: string; source_timestamp: Date }>(m, ACME, IMEIS, SIGNALS));
    expectAnswer(got, expected.latestValuePerSignal(IMEIS, SIGNALS));
    expect(got.map((r) => [r.signal, ms(r.source_timestamp)])).toEqual([
      ['current', ms(at(180))], ['temp', ms(at(180))], ['vib_x', ms(at(180))],
    ]);
  });

  it.each([at(-200), at(-100), at(1), at(2), at(3), at(500)])('latestPerBoundRole at %s', async (moment) => {
    const roles = ['vibration', 'temperature', 'engine_load', 'engine_running_status', 'nothing'];
    const got = await ask((m) => griddb.latestPerBoundRole(m, ACME, [M1, M2, NOBODY], moment, roles));
    expectAnswer(got, expected.latestPerBoundRole([M1, M2, NOBODY], moment, roles));
  });

  it('latestPerBoundRole at the moment the logger moved: the old tenure stops short of it', async () => {
    const got = await ask((m) => griddb.latestPerBoundRole<{ role: string; source_timestamp: Date }>(m, ACME, [M1], at(2), ['vibration']));
    // IMEI-A's reading at 2 is IMEI-B's tenure's, and IMEI-B has none until 5.
    expect(got.map((r) => [r.role, ms(r.source_timestamp)])).toEqual([['vibration', ms(at(-5))]]);
  });

  it.each(['vib_x', 'current', 'running', 'never_sent'])('latestBoundSignalPerMachine for %s', async (signal) => {
    const got = await ask((m) => griddb.latestBoundSignalPerMachine(m, ACME, signal));
    expectAnswer(got, expected.latestBoundSignalPerMachine(signal));
  });

  it('latestBoundSignalPerMachine follows the device, whatever signal its binding names', async () => {
    // IMEI-B is bound to M1 (vib_x) and M2 (current): its `current` counts for both.
    const got = await ask((m) => griddb.latestBoundSignalPerMachine<{ external_id: string; source_timestamp: Date }>(m, ACME, 'current'));
    expect(got.map((r) => [r.external_id, ms(r.source_timestamp)])).toEqual([['M1', ms(at(180))], ['M2', ms(at(180))]]);
  });

  it('firstReadingAt', async () => {
    expect((await ask((m) => griddb.firstReadingAt(m, ACME, IMEIS)))?.getTime()).toBe(ms(at(-180)));
    expect(await ask((m) => griddb.firstReadingAt(m, ACME, ['IMEI-NEVER']))).toBeNull();
  });

  it.each([
    ['from before everything', at(-1000), 10_000],
    ['from mid-window', at(-60), 10_000],
    ['capped, across the month', at(-200), 7],
    ['after everything', at(500), 10],
  ] as const)('boundSince %s', async (_, since, cap) => {
    const got = await ask((m) => griddb.boundSince<Record<string, unknown>>(m, ACME, M1, since, cap));
    expectAnswer(trimTiedEdge(got, cap, 'source_timestamp'), trimTiedEdge(expected.boundSince(M1, since, cap), cap, 'source_timestamp'));
  });

  describe('boundLateArrivals, by the arrival clock', () => {
    const cases: [string, Date, Date][] = [
      ['everything', at(-1000), at(10 * 24 * 60)],
      ['only the backlog, days later', at(200), at(10 * 24 * 60)],
      ['part of the backlog', at(4 * 24 * 60 + 50), at(4 * 24 * 60 + 70)],
      ['nothing arrived', at(20 * 24 * 60), at(21 * 24 * 60)],
    ];
    it.each(cases)('%s', async (_, since, upTo) => {
      const got = await ask((m) => griddb.boundLateArrivals(m, ACME, M1, since, upTo));
      expectAnswer(got, expected.boundLateArrivals(M1, since, upTo));
    });
    it.each(cases)('%s, from a GridDB stand-in without the arrivals query', async (_, since, upTo) => {
      const got = await ask((m) => telemetry.boundLateArrivals(m, ACME, M1, since, upTo));
      expectAnswer(got, expected.boundLateArrivals(M1, since, upTo));
    });
    it('finds the backlog: six of IMEI-A\'s temperatures, the newest arriving four days after 79', async () => {
      const [late] = await ask((m) => griddb.boundLateArrivals<{ count: number; earliest: Date; seen_through: Date }>(
        m, ACME, M1, at(200), at(10 * 24 * 60)));
      expect([late.count, ms(late.earliest), ms(late.seen_through)]).toEqual([6, ms(at(44)), ms(at(4 * 24 * 60 + 79))]);
    });
    it('nothing arrived: one row, nulls and a zero', async () => {
      const got = await ask((m) => griddb.boundLateArrivals(m, ACME, M1, at(20 * 24 * 60), at(21 * 24 * 60)));
      expect(got).toEqual([{ earliest: null, seen_through: null, count: 0 }]);
    });
  });

  it('startsInHourBefore: the hour ending at each asked minute, for the minutes that hold a reading', async () => {
    const minutes = [at(-90), at(-30), at(0), at(1), at(59), at(90), at(91), at(-30)];
    const got = await ask((m) => griddb.startsInHourBefore<{ minute: Date }>(m, ACME, 'IMEI-M', minutes));
    expectAnswer(got, expected.startsInHourBefore('IMEI-M', minutes));
    // 91 holds no reading, and -30 is asked twice but answered once.
    expect(got.map((r) => (ms(r.minute) - ms(MONTH)) / 60_000).sort((a, b) => a - b)).toEqual([-90, -30, 0, 1, 59, 90]);
  });

  it('countStored: each asked key once per time it is asked, stored or not', async () => {
    const keys = [
      ['IMEI-A', 'vib_x', at(-173)], ['IMEI-A', 'vib_x', at(-172)], ['IMEI-B', 'temp', at(-170)],
      ['IMEI-B', 'temp', at(-170)], ['IMEI-A', 'never_sent', at(0)], ['IMEI-A', 'temp', at(4)],
    ] as const;
    const got = await ask((m) => griddb.countStored(
      m, ACME, keys.map((k) => k[0]), keys.map((k) => k[1]), keys.map((k) => k[2].toISOString())));
    // -173 is IMEI-A's; -170 is IMEI-B's, asked twice; -172 and 4 fall between readings.
    expect(got).toBe(3);
  });

  it.each([[at(30), 0], [at(61), 1], [at(62), 1], [at(120), 1], [at(500), 0]] as const)('twinEngineLoadTargets at %s', async (now, n) => {
    const got = await ask((m) => griddb.twinEngineLoadTargets(m, ACME, now));
    expectAnswer(got, expected.twinEngineLoadTargets(now));
    // M2's engine runs from 60; at 500 nothing has reported for two minutes.
    expect(got).toHaveLength(n);
  });

  it("another account's session gets nothing for ACME's machines and loggers, though GridDB holds them", async () => {
    // GridDB has no row policy: the catalog and the bindings, read through GLOBEX's session, refuse.
    const asks: ((m: Queryable) => Promise<unknown>)[] = [
      (m) => griddb.boundWindow(m, ACME, M1, at(-60), at(60), 10_000),
      (m) => griddb.deviceWindow(m, ACME, 'IMEI-A', at(-60), at(60)),
      (m) => griddb.latestValuePerSignal(m, ACME, IMEIS, SIGNALS),
      (m) => griddb.latestPerDeviceSignal(m, ACME, IMEIS, at(-1000)),
      (m) => griddb.latestPositions(m, ACME, IMEIS, at(-60), at(60)),
      (m) => griddb.influenceWindow(m, ACME, IMEIS, SIGNALS, at(-60), at(60), 100),
      (m) => griddb.anySimulated(m, [ACME], at(-1000), at(1000)),
    ];
    for (const call of asks) {
      const got = await asTenant(GLOBEX, call);
      expect(got === false || (Array.isArray(got) && got.length === 0)).toBe(true);
    }
    // And GLOBEX's own simulated hour is visible to GLOBEX.
    expect(await asTenant(GLOBEX, (m) => griddb.anySimulated(m, [GLOBEX], at(-1000), at(1000)))).toBe(true);
  });
});
