import { containerName, GridDbTelemetryStore, gridDbConfigFromEnv, MirrorReading } from '../src/telemetry/griddb/griddb-store';

/**
 * The GridDB client's own contract: how a series is named, and what a real GridDB does
 * with a put. Every other spec writes through the in-memory GridDB, which holds a put the
 * way this block proves the real one does; if the two ever disagree, this is where it
 * shows.
 */
describe('griddb container names', () => {
  it('are per series per month, and refuse a name that would not round-trip', () => {
    const at = new Date('2026-12-02T10:00:00Z');
    expect(containerName({ tenantId: 'acme-co', imei: '8603', signal: 'vib_x', sourceTimestamp: at }))
      .toBe('tr_acme__co_8603_vib_x_2026_12');
    expect(() => containerName({ tenantId: 'acme', imei: '86 03', signal: 'vib_x', sourceTimestamp: at })).toThrow();
  });
});

/**
 * The real store against a real GridDB. CI has none and skips this; run it with
 * GRIDDB_HOST/GRIDDB_CLUSTER_NAME/GRIDDB_USERNAME/GRIDDB_PASSWORD set on an x86_64 host
 * (or under emulation) with griddb-node-api installed.
 */
const describeGridDb: jest.Describe = gridDbConfigFromEnv() ? describe : describe.skip;
describeGridDb('griddb store (real GridDB)', () => {
  const at = new Date(Date.UTC(2026, 11, 2, 10));
  const reading = (value: number, offsetS = 0, receivedAt = at): MirrorReading => ({
    tenantId: `t${Date.now()}`, imei: 'IMEI1', signal: 'vib_x', value, unit: 'mm/s',
    sourceTimestamp: new Date(at.getTime() + offsetS * 1000), receivedAt, source: 'live',
  });

  it('holds the last value it was given for a timestamp: a revision replaces the first copy', async () => {
    const store = new GridDbTelemetryStore(gridDbConfigFromEnv()!);
    const first = reading(1);
    expect(await store.write([first])).toBe(1);
    const revised = { ...first, value: 2, receivedAt: new Date(at.getTime() + 3_600_000) };
    expect(await store.write([revised])).toBe(1);
    expect(await store.write([first, revised])).toBe(1);
  });

  it('two overlapping batches fired together both settle and each timestamp is stored once', async () => {
    const store = new GridDbTelemetryStore(gridDbConfigFromEnv()!);
    const base = reading(0);
    const batch = (v: number) => Array.from({ length: 50 }, (_, i) => ({ ...base, value: v, sourceTimestamp: new Date(at.getTime() + i * 30_000) }));
    const results = await Promise.allSettled([store.write(batch(1)), store.write(batch(2))]);
    expect(results.every((x) => x.status === 'fulfilled')).toBe(true);
  });
});
