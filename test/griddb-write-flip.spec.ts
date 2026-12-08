import 'reflect-metadata';
import { DataSource } from 'typeorm';
import { TELEMETRY_READING_V1 } from '../src/projection/contracts/contracts';
import { runTenantSpanning, withTenantId } from '../src/scope/tenant-session';
import { NewReading } from '../src/telemetry/store/telemetry-store';
import { telemetry } from '../src/telemetry/store/telemetry-store.factory';
import { TelemetryService } from '../src/telemetry/telemetry.service';
import { installMemoryGridDb, MemoryGridDb } from './support/memory-griddb';
import { createAppDataSource, createTestDataSource, describeDb, undoMigrationNamed } from './db';

/**
 * D65's write path: every writer puts readings into GridDB, by the rules G06 gives each
 * writer. Postgres holds none; it keeps the catalog and the failure record.
 *
 * GridDB is the shared in-memory stand-in (CI has none; its client is x86_64-only), and
 * `griddb-real.spec.ts` proves the real one holds a put the same way. What is proved
 * here is the writer's half: the rule, the container lock, the catalog's account check
 * and the failure record. The concurrency tests are the ones CLAUDE.md asks of anything
 * that reads before it writes.
 */
describeDb('griddb write flip', () => {
  let owner: DataSource;
  let app: DataSource;
  const ACME = 'acme';
  const GLOBEX = 'globex';
  const SRC = 'legacy';
  let gd: MemoryGridDb;

  const MONTH = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1));
  const at = (minutes: number) => new Date(MONTH.getTime() + minutes * 60_000);
  const reading = (o: Partial<NewReading> & { at: Date }): NewReading => ({
    tenantId: ACME, imei: 'IMEI-W', signal: 'current', value: 1, unit: 'A', receivedAt: o.at, source: 'live', ...o,
  });
  const spanning = <R>(fn: (m: Parameters<Parameters<typeof runTenantSpanning>[2]>[0]) => Promise<R>) => runTenantSpanning(app, 'test write', fn);
  const state = async () => (await owner.query(`SELECT failing_since, last_error FROM griddb_mirror_state WHERE id = 1`))[0];

  beforeAll(async () => {
    owner = await createTestDataSource();
    await owner.query(`DROP SCHEMA public CASCADE; CREATE SCHEMA public;`);
    await owner.runMigrations({ transaction: 'all' });
    for (const t of [ACME, GLOBEX]) await owner.query(`INSERT INTO tenant (tenant_id, name) VALUES ($1, $1)`, [t]);
    app = await createAppDataSource();
  }, 60_000);

  beforeEach(async () => {
    // A fresh one, not a cleared one: tests set refuse, a read delay, and count resets.
    gd = installMemoryGridDb();
    await owner.query(`TRUNCATE telemetry_series_month`);
    await owner.query(`UPDATE griddb_mirror_state SET failing_since = NULL, last_error = NULL, alerted_down_at = NULL WHERE id = 1`);
  });

  afterAll(async () => {
    await app?.destroy();
    await owner?.destroy();
  });

  describe('a resend: the first copy stands', () => {
    it('stores new readings in GridDB, and reads them back', async () => {
      const n = await spanning((m) => telemetry.insertReadings(m, [reading({ at: at(1), value: 5 }), reading({ at: at(2), value: 6 })]));
      expect(n).toBe(2);
      expect(gd.count()).toBe(2);
      const back = await withTenantId(app, ACME, (m) => telemetry.read(m, ACME, ['IMEI-W'], ['current'], at(0), at(5)));
      expect(back.get('current')!.map((r) => r.value)).toEqual([5, 6]);
    });

    it('a resend is a duplicate: counted, and the first value and first arrival kept', async () => {
      await spanning((m) => telemetry.insertReadings(m, [reading({ at: at(1), value: 5, receivedAt: at(1) })]));
      const n = await spanning((m) => telemetry.insertReadings(m, [reading({ at: at(1), value: 9, receivedAt: at(30) })]));
      expect(n).toBe(0);
      const row = gd.held(ACME, 'IMEI-W', 'current', at(1))!;
      expect([row.value, row.receivedAt.getTime()]).toEqual([5, at(1).getTime()]);
      // The catalog's arrival clock did not move for a reading that was not stored.
      const [cat] = await owner.query(`SELECT last_received_at FROM telemetry_series_month`);
      expect(new Date(cat.last_received_at).getTime()).toBe(at(1).getTime());
    });

    it("a batch's own repeat is a duplicate too", async () => {
      const n = await spanning((m) => telemetry.insertReadings(m, [reading({ at: at(1), value: 5 }), reading({ at: at(1), value: 9 })]));
      expect(n).toBe(1);
      expect(gd.held(ACME, 'IMEI-W', 'current', at(1))!.value).toBe(5);
    });

    it('the import and the twin follow the same rule', async () => {
      const rows = { imeis: ['IMEI-W', 'IMEI-W'], signals: ['current', 'current'], values: [1, 2], units: ['A', 'A'], at: [at(3).toISOString(), at(4).toISOString()] };
      expect(await spanning((m) => telemetry.insertImported(m, ACME, at(10), 'import', rows))).toBe(2);
      expect(await spanning((m) => telemetry.insertImported(m, ACME, at(11), 'import', rows))).toBe(0);
      await spanning((m) => telemetry.insertTwinReading(m, ACME, 'IMEI-W', 'current', 7, 'A', at(3)));
      expect(gd.held(ACME, 'IMEI-W', 'current', at(3))!).toMatchObject({ value: 1, source: 'import' });
      await spanning((m) => telemetry.insertTwinLoad(m, ACME, 'IMEI-W', 'engine_load', 40, at(3)));
      expect(gd.held(ACME, 'IMEI-W', 'engine_load', at(3))!).toMatchObject({ value: 40, unit: '%' });
    });

    it('two overlapping batches fired together both settle, and each reading is stored and counted once', async () => {
      gd.readDelayMs = 30;
      const batch = (value: number) => Array.from({ length: 20 }, (_, i) => reading({ at: at(i), value }));
      const results = await Promise.allSettled([
        spanning((m) => telemetry.insertReadings(m, batch(1))), spanning((m) => telemetry.insertReadings(m, batch(2))),
      ]);
      expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
      const accepted = results.map((r) => (r as PromiseFulfilledResult<number>).value);
      // One batch stored all twenty and the other found them there: without the lock both
      // would read an empty container and both report twenty.
      expect(accepted.sort()).toEqual([0, 20]);
      const values = new Set(Array.from({ length: 20 }, (_, i) => gd.held(ACME, 'IMEI-W', 'current', at(i))!.value));
      expect(values.size).toBe(1);
    });
  });

  describe('a revision and a counter', () => {
    it('upsertMinutes replaces the value and the arrival time, and keeps the unit and source', async () => {
      await spanning((m) => telemetry.upsertMinutes(m, [reading({ at: at(1), value: 5, receivedAt: at(1) })]));
      await spanning((m) => telemetry.upsertMinutes(m, [reading({ at: at(1), value: 8, unit: 'mA', source: 'replayed', receivedAt: at(2) })]));
      expect(gd.held(ACME, 'IMEI-W', 'current', at(1))!).toMatchObject({ value: 8, unit: 'A', source: 'live', receivedAt: at(2) });
    });

    it('addToMinutes adds two uploads in one minute', async () => {
      await spanning((m) => telemetry.addToMinutes(m, [reading({ signal: 'logger_records_lost', at: at(1), value: 3 })]));
      await spanning((m) => telemetry.addToMinutes(m, [reading({ signal: 'logger_records_lost', at: at(1), value: 4 })]));
      expect(gd.held(ACME, 'IMEI-W', 'logger_records_lost', at(1))!.value).toBe(7);
    });

    it("addToMinutes adds a batch's own repeat, and takes the newest arrival as motor ingest's DO UPDATE did", async () => {
      // Moved from the mirror's revision tests: a minute completed by a second upload must
      // end with the sum, whether the two parts land in one batch or two.
      await spanning((m) => telemetry.addToMinutes(m, [
        reading({ signal: 'motor_starts', unit: 'starts', at: at(1), value: 3, receivedAt: at(2) }),
        reading({ signal: 'motor_starts', unit: 'starts', at: at(1), value: 4, receivedAt: at(3) }),
      ]));
      expect(gd.held(ACME, 'IMEI-W', 'motor_starts', at(1))!).toMatchObject({ value: 7, unit: 'starts', receivedAt: at(3) });
      // A late resend of the first part, by a writer whose rule is "first copy stands",
      // cannot undo the completed minute.
      expect(await spanning((m) => telemetry.insertReadings(m, [reading({ signal: 'motor_starts', unit: 'starts', at: at(1), value: 3 })]))).toBe(0);
      expect(gd.held(ACME, 'IMEI-W', 'motor_starts', at(1))!.value).toBe(7);
    });

    it('two additions to one minute fired together both count: the lock serialises read-then-add', async () => {
      gd.readDelayMs = 30;
      const add = (value: number) => spanning((m) => telemetry.addToMinutes(m, [reading({ signal: 'logger_records_lost', at: at(1), value })]));
      const results = await Promise.allSettled([add(3), add(4)]);
      expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
      expect(gd.held(ACME, 'IMEI-W', 'logger_records_lost', at(1))!.value).toBe(7);
    });
  });

  describe("the catalog decides whose series a session may write", () => {
    it("refuses another account's readings from a tenant session, and GridDB gets none", async () => {
      await expect(withTenantId(app, ACME, (m) => telemetry.insertReadings(m, [reading({ tenantId: GLOBEX, at: at(1) })])))
        .rejects.toThrow(/cannot be recorded from this session/);
      expect(gd.count()).toBe(0);
      // Its own, from the same kind of session, is stored.
      expect(await withTenantId(app, ACME, (m) => telemetry.insertReadings(m, [reading({ at: at(1) })]))).toBe(1);
    });

    it('the function that lifts the policy cannot be called past the check', async () => {
      await expect(withTenantId(app, ACME, (m) => m.query(
        `SELECT telemetry_series_note_write($1, ARRAY['X'], ARRAY['x'], ARRAY[now()], ARRAY[now()])`, [GLOBEX])))
        .rejects.toThrow(/permission denied/);
      expect(Number((await owner.query(`SELECT count(*) AS n FROM telemetry_series_month`))[0].n)).toBe(0);
    });

    it('leaves the session as it found it: no row policy is lifted after the write', async () => {
      await withTenantId(app, ACME, async (m) => {
        await telemetry.insertReadings(m, [reading({ at: at(1) })]);
        await expect(m.query(
          `INSERT INTO telemetry_series_month (tenant_id, imei, signal, month, first_at, last_at, last_received_at)
           VALUES ($1, 'FAKE', 'x', $2::date, $3, $3, $3)`, [ACME, MONTH, MONTH])).rejects.toThrow(/row-level security/);
      });
    });
  });

  describe('when GridDB refuses writes', () => {
    it('the write fails, the failure is recorded past the rollback, and the next good write clears it', async () => {
      gd.refuse = true;
      await expect(spanning((m) => telemetry.insertReadings(m, [reading({ at: at(1) })]))).rejects.toThrow(/disk full/);
      const s = await state();
      expect(s.failing_since).not.toBeNull();
      expect(s.last_error).toMatch(/write: GridDB: disk full/);
      expect(gd.resets).toBe(1);
      // The catalog rolled back with the caller's transaction.
      expect(Number((await owner.query(`SELECT count(*) AS n FROM telemetry_series_month`))[0].n)).toBe(0);
      gd.refuse = false;
      await spanning((m) => telemetry.insertReadings(m, [reading({ at: at(1) })]));
      expect((await state()).failing_since).toBeNull();
    });

    it('a failure after a good write in the same transaction does not wait on the row that write cleared', async () => {
      await owner.query(`UPDATE griddb_mirror_state SET failing_since = now() WHERE id = 1`);
      const attempt = spanning(async (m) => {
        await telemetry.insertReadings(m, [reading({ at: at(1) })]);
        gd.refuse = true;
        await telemetry.insertReadings(m, [reading({ at: at(2) })]);
      });
      await expect(attempt).rejects.toThrow(/disk full/);
    }, 10_000);
  });

  describe('the writers', () => {
    it('legacy ingest counts accepted and duplicates as before, and stores into GridDB', async () => {
      await owner.query(
        `INSERT INTO sensor_map_projection (source_system, external_id, tenant_id, checksum, imei, signal, unit)
         VALUES ($1, 'sm-w', $2, 'x', 'IMEI-W', 'current', 'A') ON CONFLICT DO NOTHING`, [SRC, ACME]);
      const service = new TelemetryService(app);
      const envelope = (value: number, minutes: number[]) => ({
        contract: TELEMETRY_READING_V1, sourceSystem: SRC, source: 'live' as const,
        readings: minutes.map((t) => ({ imei: 'IMEI-W', signal: 'current', value, unit: 'A', sourceTimestamp: at(t).toISOString() })),
      });
      expect(await service.ingest(envelope(5, [1, 2, 3]), at(10))).toEqual({ accepted: 3, duplicates: 0, rejected: 0 });
      expect(await service.ingest(envelope(9, [3, 4]), at(11))).toEqual({ accepted: 1, duplicates: 1, rejected: 0 });
      expect(gd.held(ACME, 'IMEI-W', 'current', at(3))!.value).toBe(5);
    });

    it('newestReadingAt reads what the writers wrote', async () => {
      await spanning((m) => telemetry.insertReadings(m, [
        reading({ at: at(1) }), reading({ at: at(5), signal: 'latitude' }), reading({ at: at(9), signal: 'longitude' }),
      ]));
      const ask = (o?: Parameters<typeof telemetry.newestReadingAt>[3]) =>
        withTenantId(app, ACME, (m) => telemetry.newestReadingAt(m, ACME, 'IMEI-W', o));
      expect((await ask())!.getTime()).toBe(at(9).getTime());
      expect((await ask({ exceptSignals: ['latitude', 'longitude'] }))!.getTime()).toBe(at(1).getTime());
      expect((await ask({ signals: ['latitude'], notAfter: at(4) }))).toBeNull();
      expect((await ask({ notAfter: at(6) }))!.getTime()).toBe(at(5).getTime());
    });

    it('trimming a device is refused rather than half done', async () => {
      await expect(spanning((m) => telemetry.trimBefore(m, ACME, 'IMEI-W', at(5)))).rejects.toThrow(/not supported/);
    });
  });

  it('down path: TelemetrySeriesNote1767200000000 removes the function, and a tenant session cannot write the catalog', async () => {
    await undoMigrationNamed(owner, 'TelemetrySeriesNote1767200000000');
    await expect(owner.query(`SELECT telemetry_series_note('acme', '{}', '{}', '{}', '{}')`)).rejects.toThrow(/does not exist/);
    await owner.runMigrations({ transaction: 'all' });
  });
});
