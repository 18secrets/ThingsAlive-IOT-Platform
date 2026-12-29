import { DataSource } from 'typeorm';
import { runTenantSpanning } from '../src/scope/tenant-session';
import { copyReadings } from '../src/telemetry/griddb/griddb-copy';
import { SeriesKey } from '../src/telemetry/griddb/griddb-store';
import { GriddbTelemetryStore } from '../src/telemetry/store/griddb-telemetry-store';
import { NewReading } from '../src/telemetry/store/telemetry-store';
import { createTestDataSource, describeDb } from './db';
import { MemoryGridDb } from './support/memory-griddb';

/** The stand-in with the count the copy proves itself by. */
class Store {
  readonly db = new MemoryGridDb();
  window = this.db.window.bind(this.db);
  newest = this.db.newest.bind(this.db);
  write = this.db.write.bind(this.db);
  async count(key: SeriesKey, month: Date, before: Date) {
    return (await this.db.window(key, month, new Date(0), new Date(before.getTime() - 1))).length;
  }
}

describeDb('copying readings between two GridDBs (D69)', () => {
  const tenantId = 'copy-co';
  const at = (day: number, s = 0) => new Date(Date.UTC(2026, 10, day, 6) + s * 1000);
  const r = (signal: string, when: Date, value: number, arrived = when): NewReading =>
    ({ tenantId, imei: 'IM1', signal, value, unit: 'V', at: when, receivedAt: arrived, source: 'live' });
  let ds: DataSource;
  let home: Store;
  let cloud: Store;
  const put = (s: Store, rows: NewReading[], how: 'insertReadings' | 'upsertMinutes' = 'insertReadings') =>
    runTenantSpanning(ds, 'copy spec', async (m) => { await new GriddbTelemetryStore(s.db, s.db)[how](m, rows); });

  beforeAll(async () => {
    ds = await createTestDataSource();
    await ds.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
    await ds.runMigrations();
  }, 180_000);
  afterAll(() => ds?.destroy());
  beforeEach(async () => {
    await ds.query('TRUNCATE telemetry_series_month');
    home = new Store();
    cloud = new Store();
    await put(home, [r('volts', at(1), 1), r('volts', at(1, 30), 2), r('volts', at(30), 3), r('amps', at(2), 4),
      r('vib_1s', at(3), 5), r('vib_1s', at(4), 6), r('volts', new Date(Date.UTC(2026, 11, 1)), 7)]);
  });

  it('carries every reading, column for column, and a second run has nothing to do', async () => {
    expect(await copyReadings(ds, home, cloud)).toEqual({ months: 4, alreadyThere: 0, copied: 7, problems: [] });
    expect(cloud.db.all()).toEqual(home.db.all());
    expect(await copyReadings(ds, home, cloud)).toEqual({ months: 4, alreadyThere: 4, copied: 0, problems: [] });
  });

  it('never puts an older copy over a newer one, and still fills what is missing', async () => {
    // The writers have moved to Cloud: it has a revision, and a reading home never saw.
    await put(cloud, [r('volts', at(1), 100, at(5)), r('volts', at(6), 200)]);
    expect((await copyReadings(ds, home, cloud)).problems).toEqual([]);
    expect(cloud.db.held(tenantId, 'IM1', 'volts', at(1))?.value).toBe(100);
    expect(cloud.db.held(tenantId, 'IM1', 'volts', at(1, 30))?.value).toBe(2);
    // And home again, when Cloud is given up.
    expect((await copyReadings(ds, cloud, home, { arrivedAfter: at(1) })).problems).toEqual([]);
    expect(home.db.all()).toEqual(cloud.db.all());
  });

  it('a revision changes no count, so it is found by when it arrived', async () => {
    await copyReadings(ds, home, cloud);
    await put(home, [r('volts', at(1), 50, at(20))], 'upsertMinutes');
    expect((await copyReadings(ds, home, cloud)).copied).toBe(0);
    expect((await copyReadings(ds, home, cloud, { arrivedAfter: at(10) })).copied).toBe(1);
    expect(cloud.db.held(tenantId, 'IM1', 'volts', at(1))?.value).toBe(50);
  });

  it('a month too large for one piece is carried a day at a time, whole', async () => {
    const start = Date.UTC(2026, 9, 1);
    await put(home, Array.from({ length: 10_001 }, (_, i) => r('minute', new Date(start + i * 60_000), i)));
    const writes: number[] = [];
    const write = cloud.write;
    cloud.write = async (rows) => { if (rows[0].signal === 'minute') writes.push(rows.length); return write(rows); };
    expect((await copyReadings(ds, home, cloud)).problems).toEqual([]);
    expect(writes).toEqual([...Array(6).fill(1440), 10_001 - 6 * 1440]);
    expect(cloud.db.all()).toEqual(home.db.all());
  });

  it('two copies at once both finish, and nothing is doubled or lost', async () => {
    const both = await Promise.allSettled([copyReadings(ds, home, cloud), copyReadings(ds, home, cloud)]);
    expect(both.map((x) => (x.status === 'fulfilled' ? x.value.problems : x.reason))).toEqual([[], []]);
    expect(cloud.db.all()).toEqual(home.db.all());
  });

  it('names a month it could not copy, and carries on with the rest', async () => {
    const write = cloud.write;
    cloud.write = async (rows) => { if (rows[0].signal === 'amps') throw new Error('disk full'); return write(rows); };
    const result = await copyReadings(ds, home, cloud);
    expect(result.problems).toEqual(['copy-co IM1 amps 2026-11-01: disk full']);
    expect(result.copied).toBe(6);
  });
});
