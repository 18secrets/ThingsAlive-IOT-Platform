import { DataSource } from 'typeorm';
import { MailService, OutgoingMail } from '../src/mail/mail.service';
import { runTenantSpanning } from '../src/scope/tenant-session';
import { GriddbMirrorService } from '../src/telemetry/griddb/griddb-mirror.service';
import { containerName, MirrorReading, TelemetryWriteStore } from '../src/telemetry/griddb/griddb-store';
import { createAppDataSource, createTestDataSource, describeDb, ensureFixtureMonths, undoMigrationNamed } from './db';

class FakeMail {
  sent: OutgoingMail[] = [];
  async send(mail: OutgoingMail): Promise<boolean> { this.sent.push(mail); return true; }
}

/** Replaces what a key holds, and keeps every write so a test can see what was offered. */
class FakeStore implements TelemetryWriteStore {
  held = new Map<string, MirrorReading>();
  log: MirrorReading[] = [];
  async ping(): Promise<void> {}
  async write(readings: MirrorReading[]): Promise<number> {
    for (const r of readings) {
      this.log.push(r);
      this.held.set(`${containerName(r)}@${r.sourceTimestamp.getTime()}`, r);
    }
    return readings.length;
  }
}

/**
 * GridDB holds what Postgres holds, revisions included (D65 as amended 2026-12-02,
 * migration GriddbMirrorRevisions1766900000000).
 *
 * Motor ingest writes a minute when its first batch lands and rewrites it when the next
 * batch completes it. The first mirror queued inserts only, so GridDB kept the partial
 * minute. These tests revise a reading the way motor ingest does and expect GridDB to end
 * with Postgres's value, whatever order the queue rows are written in.
 */
describeDb('griddb mirror: revisions', () => {
  let owner: DataSource;
  let app: DataSource;
  const ACME = 'acme';
  const AT = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 2, 10));

  /** Motor ingest's own statement: two uploads in one minute add up. */
  const addToMinute = (value: number, at = AT) => runTenantSpanning(app, 'test motor ingest', (m) => m.query(
    `INSERT INTO telemetry_reading (tenant_id, imei, signal, value, unit, source_timestamp, received_at, source)
     VALUES ($1, 'LOGGER-1', 'motor_starts', $2, 'starts', $3, now(), 'live')
     ON CONFLICT (imei, signal, source_timestamp) DO UPDATE
       SET value = telemetry_reading.value + EXCLUDED.value, received_at = EXCLUDED.received_at`,
    [ACME, value, at],
  ));
  const queued = () => runTenantSpanning(app, 'test read queue', (m) =>
    m.query(`SELECT value FROM griddb_mirror_queue ORDER BY id`));
  const mirror = (store: TelemetryWriteStore) => new GriddbMirrorService(app, new FakeMail() as unknown as MailService, store);
  const heldValue = (store: FakeStore, at = AT) =>
    store.held.get(`${containerName({ tenantId: ACME, imei: 'LOGGER-1', signal: 'motor_starts', sourceTimestamp: at })}@${at.getTime()}`)?.value;

  beforeAll(async () => {
    owner = await createTestDataSource();
    await owner.query(`DROP SCHEMA public CASCADE; CREATE SCHEMA public;`);
    await owner.runMigrations({ transaction: 'all' });
    await ensureFixtureMonths(owner, AT, AT);
    await owner.query(`INSERT INTO tenant (tenant_id, name) VALUES ($1, $1)`, [ACME]);
    app = await createAppDataSource();
  }, 60_000);

  afterAll(async () => {
    await app?.destroy();
    await owner?.destroy();
  });

  beforeEach(async () => {
    await owner.query(`TRUNCATE telemetry_reading, griddb_mirror_queue`);
    await owner.query(`UPDATE griddb_mirror_state SET heartbeat_at = now(), failing_since = NULL, alerted_down_at = NULL WHERE id = 1`);
  });

  it('queues the revision an upsert makes, and GridDB ends with the completed minute', async () => {
    await addToMinute(3);
    await addToMinute(4);
    expect((await queued()).map((r: { value: number }) => Number(r.value))).toEqual([3, 7]);
    const store = new FakeStore();
    const r = await mirror(store).pass();
    expect(r).toMatchObject({ ok: true, moved: 2 });
    expect(heldValue(store)).toBe(7);
    expect(await queued()).toHaveLength(0);
  });

  it('writes the value Postgres holds now, not the one queued, so a late pass cannot undo a revision', async () => {
    await addToMinute(3);
    const store = new FakeStore();
    // The insert's queue row is written only after the revision has committed: the
    // order two passes can meet a reading in when the first is slow.
    await addToMinute(4);
    await mirror(store).pass(new Date(), 1);
    expect(store.log.map((x) => x.value)).toEqual([7]);
    await mirror(store).pass(new Date(), 1);
    expect(heldValue(store)).toBe(7);
  });

  it('two passes fired together over an insert and its revision both settle, and GridDB holds the revision', async () => {
    await addToMinute(3);
    await addToMinute(4);
    const store = new FakeStore();
    const results = await Promise.allSettled([mirror(store).pass(new Date(), 1), mirror(store).pass(new Date(), 1)]);
    expect(results.every((x) => x.status === 'fulfilled')).toBe(true);
    expect(heldValue(store)).toBe(7);
    expect(await queued()).toHaveLength(0);
  });

  it('a queued reading since removed from Postgres writes nothing, and leaves the queue', async () => {
    await addToMinute(3);
    await owner.query(`DELETE FROM telemetry_reading`);
    const store = new FakeStore();
    const r = await mirror(store).pass();
    expect(r).toMatchObject({ ok: true, moved: 1, written: 0 });
    expect(store.log).toHaveLength(0);
    expect(await queued()).toHaveLength(0);
  });

  it('griddb_mirror_requeue re-offers readings received since a moment, and only its owner may call it', async () => {
    await addToMinute(3, AT);
    await addToMinute(5, new Date(AT.getTime() + 60_000));
    await owner.query(`TRUNCATE griddb_mirror_queue`);
    await expect(runTenantSpanning(app, 'test requeue', (m) => m.query(`SELECT griddb_mirror_requeue(now() - interval '1 hour')`)))
      .rejects.toThrow(/permission denied/);
    const [{ n }] = await owner.query(`SELECT griddb_mirror_requeue(now() - interval '1 hour') AS n`);
    expect(Number(n)).toBe(2);
    const store = new FakeStore();
    await mirror(store).pass();
    expect(store.held.size).toBe(2);
  });

  it('down path: GriddbMirrorRevisions1766900000000 stops queuing revisions, and inserts still queue', async () => {
    await undoMigrationNamed(owner, 'GriddbMirrorRevisions1766900000000');
    await expect(owner.query(`SELECT griddb_mirror_requeue(now())`)).rejects.toThrow(/does not exist/);
    await addToMinute(3);
    await addToMinute(4);
    expect((await queued()).map((r: { value: number }) => Number(r.value))).toEqual([3]);
    await owner.runMigrations({ transaction: 'all' });
  });
});
