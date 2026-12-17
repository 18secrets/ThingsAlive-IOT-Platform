import { DataSource } from 'typeorm';
import { dataSourceOptions } from '../src/database/data-source';
import { createAppDataSource, createTestDataSource, describeDb, TEST_DB } from './db';

/**
 * Postgres ends an application session left idle inside a transaction.
 *
 * On 17 Dec 2026 six API sessions sat idle in transaction from 01:13 until the API was
 * restarted, waiting on a GridDB that had moved, and logins queued behind them for a
 * connection. The limit is fifteen minutes in production; here it is shortened so the
 * refusal can be watched happening rather than inferred from a setting.
 */
describeDb('idle-in-transaction timeout', () => {
  let owner: DataSource;
  let app: DataSource;
  let short: DataSource;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const setting = async (ds: DataSource): Promise<string> =>
    (await ds.query(`SHOW idle_in_transaction_session_timeout`))[0].idle_in_transaction_session_timeout;

  beforeAll(async () => {
    owner = await createTestDataSource();
    await owner.query(`DROP SCHEMA public CASCADE; CREATE SCHEMA public;`);
    await owner.runMigrations({ transaction: 'all' });
    app = await createAppDataSource();
    short = await new DataSource(dataSourceOptions(TEST_DB as never, { idleInTransactionTimeoutMs: 1_000 })).initialize();
  }, 30_000);

  afterAll(async () => {
    await short?.destroy();
    await app?.destroy();
    await owner?.destroy();
  });

  it('is fifteen minutes on every application connection, and off for migrations', async () => {
    expect(await setting(app)).toBe('15min');
    expect(await setting(owner)).toBe('0');
  });

  it('ends a transaction that stops sending statements', async () => {
    await expect(short.transaction(async (m) => {
      await m.query(`SELECT 1`);
      await sleep(3_000);
      await m.query(`SELECT 1`);
    })).rejects.toThrow();
  });

  it('leaves alone a transaction that runs longer than the limit but keeps querying', async () => {
    // Ten statements 300 ms apart: three seconds in all, three times the limit, and no
    // gap within reach of it even on a loaded CI runner.
    await expect(short.transaction(async (m) => {
      for (let i = 0; i < 10; i++) {
        await m.query(`SELECT 1`);
        await sleep(300);
      }
      return (await m.query(`SELECT 2 AS two`))[0].two;
    })).resolves.toBe(2);
  });

  it('still serves the next request after a session was ended', async () => {
    await expect(short.transaction(async (m) => {
      await m.query(`SELECT 1`);
      await sleep(3_000);
      await m.query(`SELECT 1`);
    })).rejects.toThrow();
    expect((await short.query(`SELECT 3 AS three`))[0].three).toBe(3);
  });
});
