import { DataSource } from 'typeorm';
import { MailService, OutgoingMail } from '../src/mail/mail.service';
import { runTenantSpanning } from '../src/scope/tenant-session';
import {
  BEHIND_AFTER_MS, DOWN_AFTER_MS, GriddbMirrorService,
} from '../src/telemetry/griddb/griddb-mirror.service';
import {
  containerName, GridDbTelemetryStore, gridDbConfigFromEnv, MirrorReading, TelemetryWriteStore,
} from '../src/telemetry/griddb/griddb-store';
import { createAppDataSource, createTestDataSource, describeDb, ensureFixtureMonths, undoMigrationNamed } from './db';

/** A mail transport that records what it was given. */
class FakeMail {
  sent: OutgoingMail[] = [];
  async send(mail: OutgoingMail): Promise<boolean> { this.sent.push(mail); return true; }
}

/**
 * A GridDB stand-in with GridDB's first-wins contract as D65 specifies it: a key already
 * held keeps its value. It can be switched off to play a GridDB that has stopped answering.
 */
class FakeStore implements TelemetryWriteStore {
  held = new Map<string, MirrorReading>();
  writes = 0;
  down = false;
  /** Slows each write, so two passes overlap in time if nothing stops them. */
  delayMs = 0;
  inside = new Map<string, number>();
  overlapped = false;
  async ping(): Promise<void> { if (this.down) throw new Error('connection refused'); }
  async writeFirstWins(readings: MirrorReading[], lock?: (c: string) => Promise<void>): Promise<number> {
    if (this.down) throw new Error('connection refused');
    const names = [...new Set(readings.map(containerName))].sort();
    for (const c of names) await lock?.(c);
    for (const c of names) {
      this.inside.set(c, (this.inside.get(c) ?? 0) + 1);
      if (this.inside.get(c)! > 1) this.overlapped = true;
    }
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    for (const c of names) this.inside.set(c, this.inside.get(c)! - 1);
    let n = 0;
    for (const r of readings) {
      this.writes++;
      const k = `${containerName(r)}@${r.sourceTimestamp.getTime()}`;
      if (!this.held.has(k)) { this.held.set(k, r); n++; }
    }
    return n;
  }
}

/**
 * The GridDB mirror's database guarantees and its alerting (D65, task QGDB3).
 *
 * The trigger, the queue's policy and the heartbeat gate are Postgres behaviour, so they
 * are proved against Postgres, through the `ta_app` connection the service uses. GridDB
 * itself is faked here (CI has none, and its client is x86_64-only); the last block runs
 * the real store against a real GridDB when GRIDDB_HOST is set, and skips otherwise.
 */
describeDb('griddb mirror', () => {
  let owner: DataSource;
  let app: DataSource;
  const ACME = 'acme';
  const GLOBEX = 'globex';
  const AT = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 2, 10));

  const insertReadings = (rows: { tenant: string; imei: string; value: number; at: Date; receivedAt?: Date }[]) =>
    runTenantSpanning(app, 'test ingest', async (m) => {
      for (const r of rows) {
        await m.query(
          `INSERT INTO telemetry_reading (tenant_id, imei, signal, value, unit, source_timestamp, received_at)
           VALUES ($1, $2, 'coolant_temp', $3, 'degC', $4, $5)
           ON CONFLICT (imei, signal, source_timestamp) DO NOTHING`,
          [r.tenant, r.imei, r.value, r.at, r.receivedAt ?? r.at],
        );
      }
    });
  const queued = () => runTenantSpanning(app, 'test read queue', (m) =>
    m.query(`SELECT tenant_id, imei, value, received_at FROM griddb_mirror_queue ORDER BY id`));
  const beat = (at: Date | null) => owner.query(`UPDATE griddb_mirror_state SET heartbeat_at = $1 WHERE id = 1`, [at]);
  const reset = async () => {
    await owner.query(`TRUNCATE telemetry_reading, griddb_mirror_queue`);
    await owner.query(`UPDATE griddb_mirror_state SET heartbeat_at = NULL, last_ok_at = NULL,
      failing_since = NULL, last_error = NULL, alerted_down_at = NULL WHERE id = 1`);
  };
  const mirrorWith = (store: TelemetryWriteStore, mail: FakeMail) =>
    new GriddbMirrorService(app, mail as unknown as MailService, store);

  beforeAll(async () => {
    owner = await createTestDataSource();
    await owner.query(`DROP SCHEMA public CASCADE; CREATE SCHEMA public;`);
    await owner.runMigrations({ transaction: 'all' });
    await ensureFixtureMonths(owner, AT, AT);
    for (const t of [ACME, GLOBEX]) await owner.query(`INSERT INTO tenant (tenant_id, name) VALUES ($1, $1)`, [t]);
    await owner.query(
      `INSERT INTO platform_user (email, full_name, role, status, password_hash) VALUES
         ('ops@example.test', 'Ops Person', 'master-admin', 'active', 'x'),
         ('gone@example.test', 'Gone Person', 'master-admin', 'suspended', 'x')`,
    );
    app = await createAppDataSource();
  });

  afterAll(async () => {
    await app?.destroy();
    await owner?.destroy();
  });

  beforeEach(reset);

  describe('the trigger', () => {
    it('queues every inserted reading while the mirror is alive', async () => {
      await beat(new Date());
      await insertReadings([
        { tenant: ACME, imei: 'IMEI-1', value: 80, at: AT },
        { tenant: GLOBEX, imei: 'IMEI-2', value: 81, at: AT },
      ]);
      expect((await queued()).map((r: { imei: string }) => r.imei)).toEqual(['IMEI-1', 'IMEI-2']);
    });

    it('queues only the first copy: a duplicate the dedupe index skipped never reaches GridDB', async () => {
      await beat(new Date());
      const first = new Date(AT.getTime() + 5_000);
      await insertReadings([{ tenant: ACME, imei: 'IMEI-1', value: 80, at: AT, receivedAt: first }]);
      await insertReadings([{ tenant: ACME, imei: 'IMEI-1', value: 99, at: AT, receivedAt: new Date(first.getTime() + 3_600_000) }]);
      const q = await queued();
      expect(q).toHaveLength(1);
      expect(Number(q[0].value)).toBe(80);
      expect(new Date(q[0].received_at).getTime()).toBe(first.getTime());
    });

    it('queues nothing once the heartbeat is ten minutes stale, so a dead mirror cannot fill the disk', async () => {
      await beat(new Date(Date.now() - 11 * 60_000));
      await insertReadings([{ tenant: ACME, imei: 'IMEI-1', value: 80, at: AT }]);
      expect(await queued()).toHaveLength(0);
      await beat(null);
      await insertReadings([{ tenant: ACME, imei: 'IMEI-3', value: 80, at: AT }]);
      expect(await queued()).toHaveLength(0);
    });

    it('refuses an insert into the queue from the application role', async () => {
      await expect(runTenantSpanning(app, 'test forge', (m) => m.query(
        `INSERT INTO griddb_mirror_queue (tenant_id, imei, signal, value, source_timestamp, received_at, source)
         VALUES ($1, 'X', 's', 1, now(), now(), 'live')`, [ACME],
      ))).rejects.toThrow(/permission denied/);
    });

    it("hides one account's queued readings from another account's session", async () => {
      await beat(new Date());
      await insertReadings([
        { tenant: ACME, imei: 'IMEI-1', value: 80, at: AT },
        { tenant: GLOBEX, imei: 'IMEI-2', value: 81, at: AT },
      ]);
      const seen = await app.transaction(async (m) => {
        await m.query(`SELECT set_config('ta.tenant_id', $1, true)`, [ACME]);
        return m.query(`SELECT imei FROM griddb_mirror_queue`);
      });
      expect(seen.map((r: { imei: string }) => r.imei)).toEqual(['IMEI-1']);
    });
  });

  describe('a pass', () => {
    it('moves queued readings into the store, empties the queue and moves the heartbeat', async () => {
      await beat(new Date());
      await insertReadings([
        { tenant: ACME, imei: 'IMEI-1', value: 80, at: AT },
        { tenant: ACME, imei: 'IMEI-1', value: 81, at: new Date(AT.getTime() + 30_000) },
      ]);
      const store = new FakeStore();
      const now = new Date();
      const r = await mirrorWith(store, new FakeMail()).pass(now);
      expect(r.error).toBeUndefined();
      expect(r).toMatchObject({ ok: true, moved: 2, written: 2 });
      expect(await queued()).toHaveLength(0);
      const [s] = await owner.query(`SELECT heartbeat_at, failing_since FROM griddb_mirror_state`);
      expect(new Date(s.heartbeat_at).getTime()).toBe(now.getTime());
      expect(s.failing_since).toBeNull();
    });

    it('leaves the queue alone and does not move the heartbeat when GridDB refuses', async () => {
      const before = new Date(Date.now() - 60_000);
      await beat(before);
      await insertReadings([{ tenant: ACME, imei: 'IMEI-1', value: 80, at: AT }]);
      const store = new FakeStore();
      store.down = true;
      const r = await mirrorWith(store, new FakeMail()).pass(new Date());
      expect(r.ok).toBe(false);
      expect(await queued()).toHaveLength(1);
      const [s] = await owner.query(`SELECT heartbeat_at, failing_since, last_error FROM griddb_mirror_state`);
      expect(new Date(s.heartbeat_at).getTime()).toBe(before.getTime());
      expect(s.failing_since).not.toBeNull();
      expect(s.last_error).toMatch(/connection refused/);
    });

    it('two passes fired together both settle, and every reading is written once', async () => {
      await beat(new Date());
      const rows = Array.from({ length: 200 }, (_, i) => ({
        tenant: ACME, imei: 'IMEI-1', value: i, at: new Date(AT.getTime() + i * 30_000),
      }));
      await insertReadings(rows);
      const store = new FakeStore();
      const mail = new FakeMail();
      const results = await Promise.allSettled([mirrorWith(store, mail).pass(), mirrorWith(store, mail).pass()]);
      expect(results.every((x) => x.status === 'fulfilled')).toBe(true);
      // SKIP LOCKED: the second pass takes nothing the first holds, so no reading is offered twice.
      expect(store.writes).toBe(200);
      expect(store.held.size).toBe(200);
      expect(await queued()).toHaveLength(0);
    });
  });

  it('two passes writing to the same GridDB container never overlap: the advisory lock serialises them', async () => {
    await beat(new Date());
    await insertReadings(Array.from({ length: 40 }, (_, i) => ({
      tenant: ACME, imei: 'IMEI-1', value: i, at: new Date(AT.getTime() + i * 30_000),
    })));
    const store = new FakeStore();
    store.delayMs = 300;
    const mail = new FakeMail();
    // Two passes, each taking half the queue (SKIP LOCKED), both for one container.
    const svc = (batch: number) => mirrorWith(store, mail).pass(new Date(), batch);
    const results = await Promise.allSettled([svc(20), svc(20)]);
    expect(results.every((x) => x.status === 'fulfilled')).toBe(true);
    expect(store.overlapped).toBe(false);
    expect(store.held.size).toBe(40);
  });

  describe('the email', () => {
    it('is sent once when GridDB has refused for five minutes, to active platform staff only', async () => {
      const store = new FakeStore();
      store.down = true;
      const mail = new FakeMail();
      const t0 = new Date();
      const first = await mirrorWith(store, mail).pass(t0);
      expect(first.alert).toBeUndefined();
      const late = await mirrorWith(store, mail).pass(new Date(t0.getTime() + DOWN_AFTER_MS));
      expect(late.alert).toBe('down');
      const again = await mirrorWith(store, mail).pass(new Date(t0.getTime() + DOWN_AFTER_MS + 60_000));
      expect(again.alert).toBeUndefined();
      expect(mail.sent.map((m) => m.to)).toEqual(['ops@example.test']);
      expect(mail.sent[0].subject).toMatch(/stopped taking telemetry/);
    });

    it('is sent once more when GridDB takes data again', async () => {
      const store = new FakeStore();
      store.down = true;
      const mail = new FakeMail();
      const t0 = new Date();
      await mirrorWith(store, mail).pass(t0);
      await mirrorWith(store, mail).pass(new Date(t0.getTime() + DOWN_AFTER_MS));
      store.down = false;
      const back = await mirrorWith(store, mail).pass(new Date(t0.getTime() + DOWN_AFTER_MS + 30_000));
      expect(back.alert).toBe('recovered');
      const quiet = await mirrorWith(store, mail).pass(new Date(t0.getTime() + DOWN_AFTER_MS + 60_000));
      expect(quiet.alert).toBeUndefined();
      expect(mail.sent.map((m) => m.subject)).toEqual([
        'GridDB has stopped taking telemetry', 'GridDB is taking telemetry again',
      ]);
    });

    it('is sent when the oldest queued reading is ten minutes old, even though writes succeed', async () => {
      await beat(new Date());
      await insertReadings([{ tenant: ACME, imei: 'IMEI-1', value: 80, at: AT }]);
      await owner.query(`UPDATE griddb_mirror_queue SET enqueued_at = now() - interval '11 minutes'`);
      const store = new FakeStore();
      store.down = true; // the pass cannot drain it, so the lag stands when the check runs
      const mail = new FakeMail();
      const r = await mirrorWith(store, mail).pass(new Date(Date.now() + 1_000));
      expect(r.alert).toBe('down');
      expect(mail.sent[0].text).toMatch(/minutes old/);
      expect(BEHIND_AFTER_MS).toBe(10 * 60_000);
    });

    it('is sent once when two schedulers notice the same outage together', async () => {
      const store = new FakeStore();
      store.down = true;
      const mail = new FakeMail();
      const t0 = new Date();
      await mirrorWith(store, mail).pass(t0);
      const later = new Date(t0.getTime() + DOWN_AFTER_MS);
      const results = await Promise.allSettled([mirrorWith(store, mail).pass(later), mirrorWith(store, mail).pass(later)]);
      expect(results.every((x) => x.status === 'fulfilled')).toBe(true);
      expect(mail.sent).toHaveLength(1);
    });
  });

  describe('container names', () => {
    it('are per series per month, and refuse a name that would not round-trip', () => {
      const at = new Date('2026-12-02T10:00:00Z');
      expect(containerName({ tenantId: 'acme-co', imei: '8603', signal: 'vib_x', sourceTimestamp: at }))
        .toBe('tr_acme__co_8603_vib_x_2026_12');
      expect(() => containerName({ tenantId: 'acme', imei: '86 03', signal: 'vib_x', sourceTimestamp: at })).toThrow();
    });
  });

  it('down path: GriddbMirror1766800000000 removes the trigger and both tables, and ingest still works', async () => {
    await undoMigrationNamed(owner, 'GriddbMirror1766800000000');
    const [{ n }] = await owner.query(
      `SELECT count(*)::int AS n FROM pg_trigger WHERE tgname = 'tr_telemetry_reading_griddb_mirror'`);
    expect(n).toBe(0);
    await expect(owner.query(`SELECT 1 FROM griddb_mirror_queue`)).rejects.toThrow(/does not exist/);
    await insertReadings([{ tenant: ACME, imei: 'IMEI-9', value: 1, at: AT }]);
    await owner.runMigrations({ transaction: 'all' });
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

  it('keeps the first copy of a reading: value and arrival time', async () => {
    const store = new GridDbTelemetryStore(gridDbConfigFromEnv()!);
    const first = reading(1);
    expect(await store.writeFirstWins([first])).toBe(1);
    const later = { ...first, value: 2, receivedAt: new Date(at.getTime() + 3_600_000) };
    expect(await store.writeFirstWins([later])).toBe(0);
  });

  it('two overlapping batches fired together both settle and each timestamp is written once', async () => {
    const store = new GridDbTelemetryStore(gridDbConfigFromEnv()!);
    // In production the lock is a Postgres advisory lock held by the mirror's transaction;
    // here a promise chain plays it, held until the batch that took it has finished.
    let tail: Promise<void> = Promise.resolve();
    const locked = async (rows: MirrorReading[]) => {
      let release!: () => void;
      const prev = tail;
      tail = new Promise((r) => { release = r; });
      try { return await store.writeFirstWins(rows, () => prev); } finally { release(); }
    };
    const base = reading(0);
    const batch = (v: number) => Array.from({ length: 50 }, (_, i) => ({ ...base, value: v, sourceTimestamp: new Date(at.getTime() + i * 30_000) }));
    const results = await Promise.allSettled([locked(batch(1)), locked(batch(2))]);
    expect(results.every((x) => x.status === 'fulfilled')).toBe(true);
    const total = results.reduce((n, x) => n + (x.status === 'fulfilled' ? x.value : 0), 0);
    expect(total).toBe(50);
  });
});
