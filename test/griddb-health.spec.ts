import { DataSource } from 'typeorm';
import { MailService, OutgoingMail } from '../src/mail/mail.service';
import { runTenantSpanning } from '../src/scope/tenant-session';
import { DOWN_AFTER_MS, GriddbHealthService } from '../src/telemetry/griddb/griddb-health.service';
import { telemetry } from '../src/telemetry/store/telemetry-store.factory';
import { clearReadings, memoryGridDb } from './support/memory-griddb';
import { createAppDataSource, createTestDataSource, describeDb } from './db';

/** A mail transport that records what it was given. */
class FakeMail {
  sent: OutgoingMail[] = [];
  async send(mail: OutgoingMail): Promise<boolean> { this.sent.push(mail); return true; }
}

/**
 * The "GridDB has stopped taking telemetry" email (D65), which outlived the mirror that
 * used to send it.
 *
 * With Postgres holding no readings, a GridDB that refuses writes means nothing is stored
 * anywhere, so the email matters more than it did. What is proved here is that it is
 * sent once each way and never twice, and that the writers, not the ping, decide whether
 * GridDB takes data: a GridDB can answer a ping with a full disk.
 *
 * Run as `ta_app`, the role the scheduler runs as, so a grant the service lacks fails
 * here rather than in the first outage.
 */
describeDb('griddb health email', () => {
  let owner: DataSource;
  let app: DataSource;
  const ACME = 'acme';
  const AT = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 2, 10));

  const health = (mail: FakeMail) => new GriddbHealthService(app, mail as unknown as MailService, memoryGridDb());
  const state = async () =>
    (await owner.query(`SELECT failing_since, last_error, alerted_down_at FROM griddb_mirror_state WHERE id = 1`))[0];
  const write = (minute: number) => runTenantSpanning(app, 'test write', (m) => telemetry.insertReadings(m, [{
    tenantId: ACME, imei: 'IMEI-H', signal: 'current', value: 1, unit: 'A',
    at: new Date(AT.getTime() + minute * 60_000), receivedAt: new Date(AT.getTime() + minute * 60_000), source: 'live',
  }]));

  beforeAll(async () => {
    owner = await createTestDataSource();
    await owner.query(`DROP SCHEMA public CASCADE; CREATE SCHEMA public;`);
    await owner.runMigrations({ transaction: 'all' });
    await owner.query(`INSERT INTO tenant (tenant_id, name) VALUES ($1, $1)`, [ACME]);
    await owner.query(
      `INSERT INTO platform_user (email, full_name, role, status, password_hash) VALUES
         ('ops@example.test', 'Ops Person', 'master-admin', 'active', 'x'),
         ('gone@example.test', 'Gone Person', 'master-admin', 'suspended', 'x')`,
    );
    app = await createAppDataSource();
  }, 60_000);

  afterAll(async () => {
    await app?.destroy();
    await owner?.destroy();
  });

  beforeEach(async () => {
    memoryGridDb().refuse = false;
    await clearReadings(owner);
    await owner.query(`UPDATE griddb_mirror_state SET heartbeat_at = NULL, last_ok_at = NULL,
      failing_since = NULL, last_error = NULL, alerted_down_at = NULL WHERE id = 1`);
  });

  it('sends "down" once GridDB has refused for five minutes, once only, to active platform staff only', async () => {
    memoryGridDb().refuse = true;
    const mail = new FakeMail();
    const t0 = new Date();
    const first = await health(mail).pass(t0);
    expect(first).toMatchObject({ ok: false });
    expect(first.alert).toBeUndefined();
    expect((await state()).last_error).toMatch(/not answering/);

    const late = await health(mail).pass(new Date(t0.getTime() + DOWN_AFTER_MS));
    expect(late.alert).toBe('down');
    const again = await health(mail).pass(new Date(t0.getTime() + DOWN_AFTER_MS + 60_000));
    expect(again.alert).toBeUndefined();

    expect(mail.sent.map((m) => m.to)).toEqual(['ops@example.test']);
    expect(mail.sent[0].subject).toBe('GridDB has stopped taking telemetry');
    // What it is worse than now: there is no Postgres copy to fall back on.
    expect(mail.sent[0].text).toMatch(/Postgres holds no readings/);
  });

  it('sends "recovered" once, after a writer gets a reading in, and not for a ping alone', async () => {
    memoryGridDb().refuse = true;
    const mail = new FakeMail();
    const t0 = new Date();
    await health(mail).pass(t0);
    expect((await health(mail).pass(new Date(t0.getTime() + DOWN_AFTER_MS))).alert).toBe('down');

    // GridDB answers again, but nothing has been written yet: no one knows it takes data.
    memoryGridDb().refuse = false;
    const pinged = await health(mail).pass(new Date(t0.getTime() + DOWN_AFTER_MS + 30_000));
    expect(pinged).toMatchObject({ ok: true });
    expect(pinged.alert).toBeUndefined();

    await write(1);
    expect((await state()).failing_since).toBeNull();
    const back = await health(mail).pass(new Date(t0.getTime() + DOWN_AFTER_MS + 60_000));
    expect(back.alert).toBe('recovered');
    const quiet = await health(mail).pass(new Date(t0.getTime() + DOWN_AFTER_MS + 90_000));
    expect(quiet.alert).toBeUndefined();

    expect(mail.sent.map((m) => m.subject)).toEqual([
      'GridDB has stopped taking telemetry', 'GridDB is taking telemetry again',
    ]);
  });

  it("a ping that answers does not clear a failure a writer recorded, and that failure alone sends the email", async () => {
    memoryGridDb().refuse = true;
    await expect(write(1)).rejects.toThrow(/disk full/);
    // Answers a ping, still refuses writes: the full-disk case the ping cannot see.
    memoryGridDb().refuse = false;
    const [{ failing_since }] = await owner.query(`SELECT failing_since FROM griddb_mirror_state WHERE id = 1`);
    expect(failing_since).not.toBeNull();

    const mail = new FakeMail();
    const r = await health(mail).pass(new Date(new Date(failing_since).getTime() + DOWN_AFTER_MS));
    expect(r.ok).toBe(true);
    expect((await state()).failing_since).not.toBeNull();
    expect((await state()).last_error).toMatch(/write: GridDB: disk full/);
    expect(r.alert).toBe('down');
    expect(mail.sent).toHaveLength(1);
  });

  it('two passes fired together over the same outage send one email', async () => {
    memoryGridDb().refuse = true;
    const mail = new FakeMail();
    const t0 = new Date();
    await health(mail).pass(t0);
    const later = new Date(t0.getTime() + DOWN_AFTER_MS);
    const results = await Promise.allSettled([health(mail).pass(later), health(mail).pass(later)]);
    expect(results.map((x) => x.status)).toEqual(['fulfilled', 'fulfilled']);
    const alerts = results.map((x) => (x as PromiseFulfilledResult<{ alert?: string }>).value.alert);
    expect(alerts.filter((a) => a === 'down')).toHaveLength(1);
    expect(mail.sent).toHaveLength(1);
    expect((await state()).alerted_down_at).not.toBeNull();
  });

  it('says so, and touches nothing, when GridDB is not configured', async () => {
    const mail = new FakeMail();
    const svc = new GriddbHealthService(app, mail as unknown as MailService, null);
    expect(svc.configured).toBe(false);
    expect(await svc.pass()).toEqual({ ok: false, error: 'GridDB is not configured' });
    expect((await state()).failing_since).toBeNull();
    expect(mail.sent).toHaveLength(0);
  });
});
