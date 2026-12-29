import { DataSource } from 'typeorm';
import { runTenantSpanning } from '../src/scope/tenant-session';
import { SeriesKey } from '../src/telemetry/griddb/griddb-store';
import { GriddbTelemetryStore } from '../src/telemetry/store/griddb-telemetry-store';
import { NewReading } from '../src/telemetry/store/telemetry-store';
import { createTestDataSource, describeDb } from './db';
import { MemoryGridDb } from './support/memory-griddb';

/** The stand-in, counting what is asked of it: Cloud's allowance counts every one (D69). */
class Counted extends MemoryGridDb {
  asked = 0;
  async window(key: SeriesKey, month: Date, from: Date, to: Date) { this.asked++; return super.window(key, month, from, to); }
  async newest(key: SeriesKey, month: Date, from: Date, to: Date) { this.asked++; return super.newest(key, month, from, to); }
}

describeDb('what the store asks of GridDB, and what it need not (D69)', () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 10, 10, 6, minute));
  const r = (minute: number, value: number, signal = 'latitude'): NewReading =>
    ({ tenantId: 'asks-co', imei: 'IM1', signal, value, unit: 'deg', at: at(minute), receivedAt: at(minute), source: 'simulated' });
  let ds: DataSource;
  let gd: Counted;
  let store: GriddbTelemetryStore;
  const insert = (rows: NewReading[], reproducible = true) =>
    runTenantSpanning(ds, 'asks spec', (m) => store.insertReadings(m, rows, { reproducible }));
  const newest = (notAfter: Date) =>
    runTenantSpanning(ds, 'asks spec', (m) => store.newestReadingAt(m, 'asks-co', 'IM1', { notAfter }));

  beforeAll(async () => {
    ds = await createTestDataSource();
    await ds.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
    await ds.runMigrations();
  }, 180_000);
  afterAll(() => ds?.destroy());
  beforeEach(async () => {
    await ds.query('TRUNCATE telemetry_series_month');
    gd = new Counted();
    store = new GriddbTelemetryStore(gd, gd);
  });

  it('a simulator\'s new readings are written without being looked up', async () => {
    expect(await insert([r(1, 10), r(1, 20, 'longitude')])).toBe(2);
    expect(await insert([r(2, 11), r(2, 21, 'longitude')])).toBe(2);
    expect(gd.asked).toBe(0);
    expect(gd.held('asks-co', 'IM1', 'latitude', at(1))?.value).toBe(10);
  });

  it('one that reaches back is looked up, and the first copy still stands', async () => {
    await insert([r(1, 10), r(2, 11)]);
    expect(await insert([r(2, 99), r(3, 12)])).toBe(1);
    expect(gd.asked).toBe(1);
    expect(gd.held('asks-co', 'IM1', 'latitude', at(2))?.value).toBe(11);
  });

  it('two simulators writing the same minute at once both settle, and it is counted once', async () => {
    const both = await Promise.allSettled([insert([r(1, 10)]), insert([r(1, 10)])]);
    expect(both.map((x) => (x.status === 'fulfilled' ? x.value : x.reason)).sort()).toEqual([0, 1]);
  });

  it('a device\'s readings are looked up however new they are', async () => {
    await insert([r(1, 10)], false);
    expect(gd.asked).toBe(1);
  });

  it('a device\'s resend after a rolled-back write is still found: GridDB kept what the catalog lost', async () => {
    await expect(runTenantSpanning(ds, 'asks spec', async (m) => {
      await store.insertReadings(m, [r(1, 10)]);
      throw new Error('rolled back');
    })).rejects.toThrow('rolled back');
    expect(await insert([r(1, 99)], false)).toBe(0);
    expect(gd.held('asks-co', 'IM1', 'latitude', at(1))?.value).toBe(10);
  });

  it('the newest reading at a moment comes from the catalog, unless something came after it', async () => {
    await insert([r(1, 10), r(5, 11)]);
    expect(await newest(at(5))).toEqual(at(5));
    expect(await newest(at(9))).toEqual(at(5));
    expect(gd.asked).toBe(0);
    expect(await newest(at(4))).toEqual(at(1));
    expect(gd.asked).toBe(1);
  });
});
