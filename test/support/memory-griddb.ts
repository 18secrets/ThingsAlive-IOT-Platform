import { DataSource } from 'typeorm';
import { runTenantSpanning } from '../../src/scope/tenant-session';
import {
  containerName, MirrorReading, monthContainers, SeriesBackend, SeriesKey, SeriesRow, TelemetryWriteStore,
} from '../../src/telemetry/griddb/griddb-store';
import { NewReading, Queryable } from '../../src/telemetry/store/telemetry-store';
import { setTelemetryStoreForTests, telemetry } from '../../src/telemetry/store/telemetry-store.factory';

/**
 * GridDB as the store sees it, in memory (D65). CI has no GridDB and its client is
 * x86_64-only, so every spec reads and writes readings through the real
 * `GriddbTelemetryStore` over this: the catalog, the container locks and the write rules
 * are the production code; only the containers are a Map. The griddb-* specs that run
 * against a real GridDB when GRIDDB_HOST is set cover the other half.
 *
 * A put replaces whatever a key holds, as GridDB's does, which is why the store decides
 * the rule before it writes. It can be told to refuse writes, and to dawdle between a
 * read and a write so that two writers that were not serialised would interleave.
 */
export class MemoryGridDb implements SeriesBackend, TelemetryWriteStore {
  containers = new Map<string, Map<number, SeriesRow>>();
  /** Which series each container holds, as written: names do not round-trip when a part has an underscore. */
  private keys = new Map<string, SeriesKey>();
  refuse = false;
  readDelayMs = 0;
  resets = 0;
  async ping() {
    if (this.refuse) throw new Error('GridDB: not answering');
  }
  reset() { this.resets++; }
  async write(readings: MirrorReading[]) {
    if (this.refuse) throw new Error('GridDB: disk full');
    for (const r of readings) {
      const name = containerName(r);
      this.keys.set(name, { tenantId: r.tenantId, imei: r.imei, signal: r.signal });
      const rows = this.containers.get(name) ?? new Map<number, SeriesRow>();
      rows.set(r.sourceTimestamp.getTime(), { at: r.sourceTimestamp, value: r.value, unit: r.unit, receivedAt: r.receivedAt, source: r.source });
      this.containers.set(name, rows);
    }
    return readings.length;
  }
  // A month is one container, or a day each for a per-second series (D66), as in GridDB.
  private rows(key: SeriesKey, month: Date) {
    return monthContainers(key, month).flatMap(({ name }) => [...(this.containers.get(name)?.values() ?? [])])
      .sort((a, b) => a.at.getTime() - b.at.getTime());
  }
  async window(key: SeriesKey, month: Date, from: Date, to: Date) {
    const out = this.rows(key, month).filter((r) => r.at >= from && r.at <= to);
    if (this.readDelayMs) await new Promise((r) => setTimeout(r, this.readDelayMs));
    return out;
  }
  async newest(key: SeriesKey, month: Date, notBefore: Date, notAfter: Date) {
    return this.rows(key, month).filter((r) => r.at >= notBefore && r.at <= notAfter).pop() ?? null;
  }
  async drop(key: SeriesKey, month: Date) {
    for (const { name } of monthContainers(key, month)) {
      this.containers.delete(name);
      this.keys.delete(name);
    }
  }
  /** GridDB's trim: readings of the month before `before` removed, emptied containers gone. */
  async trim(key: SeriesKey, month: Date, before: Date) {
    let removed = 0;
    for (const { name } of monthContainers(key, month)) {
      const rows = this.containers.get(name);
      if (!rows) continue;
      for (const [t] of rows) if (t < before.getTime()) { rows.delete(t); removed++; }
      if (!rows.size) { this.containers.delete(name); this.keys.delete(name); }
    }
    return removed;
  }
  /** The stored row at one reading's key, or undefined. */
  held(tenantId: string, imei: string, signal: string, at: Date): SeriesRow | undefined {
    return this.containers.get(containerName({ tenantId, imei, signal, sourceTimestamp: at }))?.get(at.getTime());
  }
  /** Every stored reading, optionally only one account's, oldest first per series. */
  all(tenantId?: string): (SeriesRow & { tenantId: string; imei: string; signal: string })[] {
    const out: (SeriesRow & { tenantId: string; imei: string; signal: string })[] = [];
    for (const [name, rows] of this.containers) {
      const key = this.keys.get(name)!;
      if (tenantId !== undefined && key.tenantId !== tenantId) continue;
      for (const r of rows.values()) out.push({ ...r, ...key });
    }
    return out.sort((a, b) => (a.imei + a.signal).localeCompare(b.imei + b.signal) || a.at.getTime() - b.at.getTime());
  }
  count(tenantId?: string): number {
    return this.all(tenantId).length;
  }
  clear(): void {
    this.containers.clear();
    this.keys.clear();
  }
}

let current: MemoryGridDb | null = null;

/** The in-memory GridDB this spec file's store writes to (installed by `telemetry-setup.ts`). */
export function memoryGridDb(): MemoryGridDb {
  if (!current) installMemoryGridDb();
  return current!;
}

/** A fresh, empty in-memory GridDB behind `telemetry`. Returns it. */
export function installMemoryGridDb(): MemoryGridDb {
  current = new MemoryGridDb();
  setTelemetryStoreForTests(current);
  return current;
}

/** A reading as a fixture writes it; anything left out takes a plain default. */
export type FixtureReading = Partial<NewReading> & Pick<NewReading, 'tenantId' | 'imei' | 'signal' | 'value' | 'at'>;

/**
 * Stores fixture readings the way a writer does — through the store, inside a
 * tenant-spanning transaction — so the catalog row each needs is written too. A reading
 * already held keeps its first copy, as it would in production. Returns how many were new.
 */
export async function seedReadings(ds: DataSource, rows: FixtureReading[]): Promise<number> {
  if (!rows.length) return 0;
  return runTenantSpanning(ds, 'test fixture readings', (m) => seedReadingsIn(m, rows));
}

/** As `seedReadings`, inside a transaction the fixture already holds (a tenant-spanning one, or the account's own session). */
export async function seedReadingsIn(m: Queryable, rows: FixtureReading[]): Promise<number> {
  if (!rows.length) return 0;
  return telemetry.insertReadings(m, rows.map((r) => ({ unit: null, receivedAt: r.at, source: 'live', ...r })));
}

/**
 * Empties every stored reading: the in-memory containers and the catalog that points at
 * them. Truncating `telemetry_series_month` alone would leave readings a later fixture's
 * catalog row would find again; clearing the containers alone would leave months that
 * point at nothing.
 */
export async function clearReadings(owner: DataSource): Promise<void> {
  memoryGridDb().clear();
  await owner.query(`TRUNCATE "telemetry_series_month"`);
}
