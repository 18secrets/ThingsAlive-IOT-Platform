import { createServer, IncomingMessage, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { DataSource } from 'typeorm';
import { containerName, GridDbTelemetryStore, MirrorReading } from '../src/telemetry/griddb/griddb-store';
import {
  gridDbStoreFromEnv, GridDbWebApiStore, QUERIES_PER_REQUEST, ROWS_PER_REQUEST, wantsWebApi, webApiConfigFromEnv,
} from '../src/telemetry/griddb/griddb-webapi-store';
import { runTenantSpanning } from '../src/scope/tenant-session';
import { GriddbTelemetryStore } from '../src/telemetry/store/griddb-telemetry-store';
import { NewReading } from '../src/telemetry/store/telemetry-store';
import { createTestDataSource, describeDb } from './db';
import { MemoryGridDb } from './support/memory-griddb';

type Row = [string, number, string | null, string, string];

/**
 * The Web API as GridDB Cloud was seen to behave on 29 Dec 2026: a request naming one
 * container that does not exist is refused whole with a 404, creating one that does is a
 * 409, and dropping one that does not is not an error. The last block runs the same
 * contract against the real one.
 */
class FakeWebApi {
  containers = new Map<string, Map<string, Row>>();
  requests: { method: string; path: string; body: any; authorization?: string }[] = [];
  /** Answers instead of the API when it returns something. */
  intercept: ((method: string, path: string, body: any) => { status: number; body?: unknown } | 'hang' | undefined) | null = null;
  inFlight = 0;
  mostInFlight = 0;
  private server!: Server;

  async start(): Promise<string> {
    this.server = createServer((req, res) => void this.handle(req).then((r) => {
      if (r === 'hang') return;
      this.inFlight--;
      res.writeHead(r.status, { 'content-type': 'application/json' }).end(r.body === undefined ? '' : JSON.stringify(r.body));
    }));
    await new Promise<void>((ok) => this.server.listen(0, '127.0.0.1', ok));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/griddb/v2`;
  }
  async stop() {
    this.server.closeAllConnections();
    await new Promise((ok) => this.server.close(ok));
  }
  calls(method: string, path: string) {
    return this.requests.filter((r) => r.method === method && r.path === path);
  }

  private async handle(req: IncomingMessage): Promise<{ status: number; body?: unknown } | 'hang'> {
    this.mostInFlight = Math.max(this.mostInFlight, ++this.inFlight);
    let text = '';
    for await (const chunk of req) text += chunk;
    const body = text ? JSON.parse(text) : undefined;
    const method = req.method!;
    const path = req.url!.replace('/griddb/v2/cluster/dbs/db', '');
    this.requests.push({ method, path, body, authorization: req.headers.authorization });
    await new Promise((ok) => setTimeout(ok, 3));
    const other = this.intercept?.(method, path, body);
    if (other) return other;
    const missing = { status: 404, body: { errorCode: 0, errorMessage: 'Container not existed' } };
    if (path === '/checkConnection') return { status: 200 };
    if (method === 'POST' && path === '/tql') {
      if (body.length > 10) return { status: 400, body: { errorMessage: 'Exceed maximum of TQLs that can be executed' } };
      if (body.some((q: { name: string }) => !this.containers.has(q.name))) return missing;
      return { status: 200, body: body.map((q: { name: string; stmt: string }) => this.query(q.name, q.stmt)) };
    }
    if (method === 'PUT' && path === '/containers/rows') {
      if (body.some((b: { containerName: string }) => !this.containers.has(b.containerName))) return missing;
      for (const b of body) for (const r of b.rows as Row[]) this.containers.get(b.containerName)!.set(r[0], r);
      return { status: 200, body: body.map((b: any) => ({ containerName: b.containerName, updatedRows: b.rows.length })) };
    }
    if (method === 'POST' && path === '/containers') {
      if (this.containers.has(body.container_name)) return { status: 409, body: { errorMessage: 'Container already existed' } };
      this.containers.set(body.container_name, new Map());
      return { status: 201 };
    }
    if (method === 'DELETE' && path === '/containers') {
      for (const n of body) this.containers.delete(n);
      return { status: 204 };
    }
    const rows = /^\/containers\/([^/]+)\/rows$/.exec(path);
    if (method === 'DELETE' && rows) {
      for (const k of body) this.containers.get(rows[1])!.delete(k);
      return { status: 204 };
    }
    return { status: 400, body: { errorMessage: `fake: ${method} ${path}` } };
  }

  /** The TQL this client writes, and nothing more: anything else throws, and the test sees a dead request. */
  private query(name: string, stmt: string) {
    let rows = [...this.containers.get(name)!.values()].sort((a, b) => (a[0] < b[0] ? -1 : 1));
    for (const [, column, op, ms] of stmt.matchAll(/(source_timestamp|received_at) (>=|<=|<|>) TO_TIMESTAMP_MS\((\d+)\)/g)) {
      const at = (r: Row) => Date.parse(column === 'received_at' ? r[3] : r[0]);
      const t = Number(ms);
      rows = rows.filter((r) => (op === '>=' ? at(r) >= t : op === '<=' ? at(r) <= t : op === '<' ? at(r) < t : at(r) > t));
    }
    if (stmt.startsWith('select count(*)')) return { results: [[rows.length]] };
    // `total` is what matched before the query's own LIMIT, as Cloud answers it.
    return { results: stmt.endsWith('desc limit 1') ? rows.slice(-1) : rows, offset: 0, total: rows.length };
  }
}

const month = new Date(Date.UTC(2026, 11, 1));
const at = (s: number) => new Date(month.getTime() + s * 1000);
const reading = (signal: string, s: number, value: number, extra: Partial<MirrorReading> = {}): MirrorReading => ({
  tenantId: 'acme', imei: '8603', signal, value, unit: 'mm/s', sourceTimestamp: at(s), receivedAt: at(s + 1), source: 'live', ...extra,
});
const key = (signal: string) => ({ tenantId: 'acme', imei: '8603', signal });

describe('choosing the GridDB client', () => {
  const native = { GRIDDB_HOST: 'h', GRIDDB_CLUSTER_NAME: 'c', GRIDDB_USERNAME: 'u', GRIDDB_PASSWORD: 'p' };
  const web = {
    ...native, GRIDDB_CLOUD_URL: 'https://x.example/griddb/v2/', GRIDDB_CLOUD_CLUSTER_NAME: 'c', GRIDDB_CLOUD_DATABASE: 'd',
    GRIDDB_CLOUD_USERNAME: 'cu', GRIDDB_CLOUD_PASSWORD: 'cp',
  };

  it('is the native one unless the Web API is asked for by name', () => {
    expect(gridDbStoreFromEnv(native)).toBeInstanceOf(GridDbTelemetryStore);
    // Its variables being present is not the switch: they can be set ahead of the day.
    expect(gridDbStoreFromEnv(web)).toBeInstanceOf(GridDbTelemetryStore);
    expect(gridDbStoreFromEnv({ ...web, GRIDDB_CLIENT: 'webapi' })).toBeInstanceOf(GridDbWebApiStore);
  });

  it('never falls back to the native one when the Web API is half configured', () => {
    expect(gridDbStoreFromEnv({ ...native, GRIDDB_CLIENT: 'webapi' })).toBeNull();
  });

  it('refuses a client nobody defined, and a password sent in the clear', () => {
    expect(() => wantsWebApi({ GRIDDB_CLIENT: 'web' })).toThrow(/native or webapi/);
    expect(() => webApiConfigFromEnv({ ...web, GRIDDB_CLOUD_URL: 'http://x.example/griddb/v2' })).toThrow(/https/);
  });
});

describe('the GridDB Web API client', () => {
  let api: FakeWebApi;
  let store: GridDbWebApiStore;
  let url: string;
  const cfg = () => ({ url, clusterName: 'cluster', database: 'db', username: 'u', password: 'p' });

  beforeEach(async () => {
    api = new FakeWebApi();
    url = await api.start();
    store = new GridDbWebApiStore(cfg());
  });
  afterEach(() => api.stop());

  it('creates the containers of a new month once, and writes them all in one request', async () => {
    const signals = ['a', 'b', 'c'];
    expect(await store.write(signals.map((s) => reading(s, 0, 1)))).toBe(3);
    expect(api.calls('POST', '/containers')).toHaveLength(3);
    api.requests = [];
    expect(await store.write(signals.map((s) => reading(s, 1, 2)))).toBe(3);
    expect(api.requests.map((r) => `${r.method} ${r.path}`)).toEqual(['PUT /containers/rows']);
    expect(api.requests[0].authorization).toBe(`Basic ${Buffer.from('u:p').toString('base64')}`);
  });

  it('two writers creating the same containers at once both succeed, and each reading is held once', async () => {
    const batch = ['a', 'b'].map((s) => reading(s, 0, 1));
    const settled = await Promise.allSettled([store.write(batch), new GridDbWebApiStore(cfg()).write(batch)]);
    expect(settled.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(await store.count(key('a'), month, at(10))).toBe(1);
    expect(await store.count(key('b'), month, at(10))).toBe(1);
  });

  it('splits a long write by rows and loses none', async () => {
    const n = ROWS_PER_REQUEST + 5;
    expect(await store.write([...Array.from({ length: n }, (_, i) => reading('a', i, i)), reading('b', 0, 7)])).toBe(n + 1);
    expect(await store.count(key('a'), month, at(n))).toBe(n);
    expect(await store.count(key('b'), month, at(n))).toBe(1);
    for (const r of api.calls('PUT', '/containers/rows')) {
      expect(r.body.reduce((a: number, b: { rows: unknown[] }) => a + b.rows.length, 0)).toBeLessThanOrEqual(ROWS_PER_REQUEST);
    }
  });

  it('refuses a value JSON would turn into null, before sending anything', async () => {
    await expect(store.write([reading('a', 0, 1), reading('b', 0, NaN)])).rejects.toThrow(/8603 b: NaN/);
    expect(api.requests).toEqual([]);
  });

  it('asks for many series in one request, and answers each with its own', async () => {
    const signals = Array.from({ length: QUERIES_PER_REQUEST + 3 }, (_, i) => `s${i}`);
    await store.write(signals.map((s, i) => reading(s, 0, i)));
    api.requests = [];
    const windows = await Promise.all(signals.map((s) => store.window(key(s), month, at(0), at(5))));
    expect(windows.map((w) => w.map((r) => r.value))).toEqual(signals.map((_, i) => [i]));
    expect(api.calls('POST', '/tql')).toHaveLength(2);
  });

  it('a container that does not exist is an empty window, and does not cost its neighbours theirs', async () => {
    await store.write([reading('a', 0, 1), reading('b', 0, 2)]);
    const [a, none, b] = await Promise.all(['a', 'never', 'b'].map((s) => store.window(key(s), month, at(0), at(5))));
    expect([a.length, none.length, b.length]).toEqual([1, 0, 1]);
    expect(await store.newest(key('never'), month, at(0), at(5))).toBeNull();
    expect(await store.count(key('never'), month, at(5))).toBe(0);
  });

  it('newest: the last of several, though the API counts them all', async () => {
    await store.write([reading('a', 0, 1), reading('a', 5, 2), reading('a', 9, 3)]);
    expect((await store.newest(key('a'), month, at(0), at(6)))?.value).toBe(2);
  });

  it('refuses an answer the API cut short: part of a window must not pass for all of it', async () => {
    await store.write([reading('a', 0, 1)]);
    api.intercept = (_, path) => (path === '/tql' ? { status: 200, body: [{ results: [], total: 5 }] } : undefined);
    await expect(store.window(key('a'), month, at(0), at(5))).rejects.toThrow(/0 of 5 rows/);
  });

  it('a count that is not a number is an error, never zero: the expiry deletes on it', async () => {
    await store.write([reading('a', 0, 1)]);
    api.intercept = (_, path) => (path === '/tql' ? { status: 200, body: [{ results: [] }] } : undefined);
    await expect(store.count(key('a'), month, at(5))).rejects.toThrow(/no count/);
  });

  it('gives up on a call that never answers, and carries on afterwards', async () => {
    const quick = new GridDbWebApiStore(cfg(), 100);
    api.intercept = () => 'hang';
    await expect(quick.ping()).rejects.toThrow(/did not answer a ping within 100 ms/);
    api.intercept = null;
    await expect(quick.ping()).resolves.toBeUndefined();
  });

  it('says what the API said when it refuses, without the password', async () => {
    api.intercept = () => ({ status: 401, body: { errorMessage: 'TXN_AUTH_FAILED' } });
    const err: Error = await store.write([reading('a', 0, 1)]).then(() => { throw new Error('was not refused'); }, (e) => e);
    expect(err.message).toMatch(/HTTP 401 TXN_AUTH_FAILED/);
    expect(err.message).not.toContain(Buffer.from('u:p').toString('base64'));
    expect(api.calls('POST', '/containers')).toEqual([]);
  });

  it('keeps to its limit of requests at once, and finishes them all', async () => {
    await Promise.all(Array.from({ length: 40 }, () => store.ping()));
    expect(api.requests).toHaveLength(40);
    expect(api.mostInFlight).toBeLessThanOrEqual(8);
  });

  it('trims a month row by row in bulk, and a per-second series by whole days', async () => {
    await store.write(Array.from({ length: 2500 }, (_, i) => reading('a', i, i)));
    expect(await store.trim(key('a'), month, at(2400))).toBe(2400);
    expect(await store.count(key('a'), month, at(9999))).toBe(100);
    expect(api.requests.filter((r) => r.method === 'DELETE')).toHaveLength(3);

    const DAY = 86_400;
    await store.write([reading('v_1s', 5, 1), reading('v_1s', DAY + 5, 2)]);
    await expect(store.trim(key('v_1s'), month, at(5))).rejects.toThrow(/day's start/);
    expect(await store.trim(key('v_1s'), month, at(DAY))).toBe(1);
    expect((await store.window(key('v_1s'), month, at(0), at(2 * DAY))).map((r) => r.value)).toEqual([2]);
  });

  it('a trim the API did not carry out is an error', async () => {
    await store.write([reading('a', 0, 1), reading('a', 100, 2)]);
    api.intercept = (method) => (method === 'DELETE' ? { status: 204 } : undefined);
    await expect(store.trim(key('a'), month, at(50))).rejects.toThrow(/still there after the trim/);
  });
});

/** The same store over a backend that takes reads together and one that does not. */
describeDb('reads started together answer as reads in turn do', () => {
  class Together extends MemoryGridDb {
    readonly concurrent = true;
    private async late() { await new Promise((ok) => setTimeout(ok, Math.random() * 8)); }
    async window(...a: Parameters<MemoryGridDb['window']>) { await this.late(); return super.window(...a); }
    async newest(...a: Parameters<MemoryGridDb['newest']>) { await this.late(); return super.newest(...a); }
  }
  const tenantId = `together${Date.now()}`;
  const imeis = ['IM1', 'IM2'];
  const signals = ['a', 'b', 'c'];
  let ds: DataSource;
  const together = new Together();
  const inTurn = new MemoryGridDb();
  const rows: NewReading[] = imeis.flatMap((imei, i) => signals.flatMap((signal, j) => [-86_400, 0, 60, 120].map((s) => ({
    tenantId, imei, signal, value: i * 100 + j * 10 + s / 60, unit: 'x', at: at(s), receivedAt: at(s + 1), source: 'live',
  }))));

  beforeAll(async () => {
    ds = await createTestDataSource();
    await ds.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
    await ds.runMigrations();
    await runTenantSpanning(ds, 'together spec', (m) => new GriddbTelemetryStore(inTurn, inTurn).insertReadings(m, rows));
  }, 180_000);
  afterAll(() => ds?.destroy());

  it('one batch sent twice at once is stored once', async () => {
    const store = new GriddbTelemetryStore(together, together);
    const both = await Promise.allSettled([0, 1].map(() =>
      runTenantSpanning(ds, 'together spec', (m) => store.insertReadings(m, rows))));
    expect(both.map((r) => (r.status === 'fulfilled' ? r.value : r.reason)).sort()).toEqual([0, rows.length]);
    expect(together.all()).toEqual(inTurn.all());
  });

  it.each<[string, (s: GriddbTelemetryStore, m: any) => Promise<unknown>]>([
    ['read', (s, m) => s.read(m, tenantId, imeis, signals, at(-90_000), at(90))],
    ['readBucketed', (s, m) => s.readBucketed(m, tenantId, ['IM1'], signals, 60, at(-90_000), at(500))],
    ['readSegments', (s, m) => s.readSegments(m, tenantId, [
      { imei: 'IM1', signal: 'a', from: at(-90_000), to: at(60) }, { imei: 'IM2', signal: 'a', from: at(60), to: null },
    ], at(-90_000), at(500))],
    ['latestPerSignalInSegments', (s, m) => s.latestPerSignalInSegments(m, tenantId, [
      { imei: 'IM1', signal: 'a', from: at(-90_000), to: at(60) }, { imei: 'IM2', signal: 'b', from: at(0), to: null },
    ], at(500))],
    ['latestPerDeviceSignal', (s, m) => s.latestPerDeviceSignal(m, tenantId, imeis, at(-90_000))],
    ['latestValuePerSignal', (s, m) => s.latestValuePerSignal(m, tenantId, ['IM2'], signals)],
    ['newestReadingAt', (s, m) => s.newestReadingAt(m, tenantId, 'IM1', { notAfter: at(70) })],
  ])('%s', async (_name, ask) => {
    const [a, b] = await runTenantSpanning(ds, 'together spec', async (m) => [
      await ask(new GriddbTelemetryStore(together, together), m), await ask(new GriddbTelemetryStore(inTurn, inTurn), m),
    ]);
    expect(a).toEqual(b);
    expect(a instanceof Map ? a.size : Array.isArray(a) ? a.length : a).toBeTruthy();
  });
});

/**
 * The contract against the real GridDB Cloud. Skipped unless GRIDDB_CLIENT=webapi and its
 * variables are set; it creates containers of an account of its own and drops them.
 */
const real = wantsWebApi() ? webApiConfigFromEnv() : null;
(real ? describe : describe.skip)('the Web API client against GridDB Cloud', () => {
  const tenantId = `contract${Date.now()}`;
  const store = real ? new GridDbWebApiStore(real) : (null as never);
  const nov = new Date(Date.UTC(2026, 10, 1));
  const k = (signal: string) => ({ tenantId, imei: 'IMEI-C', signal });
  const r = (signal: string, s: number, value: number, extra: Partial<MirrorReading> = {}) =>
    reading(signal, s, value, { tenantId, imei: 'IMEI-C', ...extra });

  afterAll(async () => {
    for (const signal of ['vib_x', 'bulk']) for (const mo of [month, nov]) await store.drop(k(signal), mo);
  }, 60_000);

  it('holds the last value it was given, and gives back every column as written', async () => {
    const first = r('vib_x', 0, 1.0625);
    expect(await store.write([first, r('vib_x', 60, 2, { unit: null, source: 'replayed' }), r('vib_x', -60, 7)])).toBe(3);
    const revised = { ...first, value: 2.5, receivedAt: at(3600) };
    expect(await store.write([first, revised])).toBe(1);
    expect(await store.window(k('vib_x'), month, at(0), at(60))).toEqual([
      { at: at(0), value: 2.5, unit: 'mm/s', receivedAt: at(3600), source: 'live' },
      { at: at(60), value: 2, unit: null, receivedAt: at(61), source: 'replayed' },
    ]);
  }, 60_000);

  it('bounds: windows inclusive, a count exclusive, arrivals after their floor', async () => {
    expect(await store.window(k('vib_x'), month, at(1), at(59))).toEqual([]);
    expect((await store.newest(k('vib_x'), month, at(0), at(60)))?.at).toEqual(at(60));
    expect((await store.newest(k('vib_x'), month, at(0), at(59)))?.at).toEqual(at(0));
    expect(await store.newest(k('vib_x'), month, at(61), at(90))).toBeNull();
    expect(await store.count(k('vib_x'), month, at(60))).toBe(1);
    expect(await store.count(k('vib_x'), nov, month)).toBe(1);
    expect(await store.count(k('never'), month, at(60))).toBe(0);
    expect((await store.arrivals(k('vib_x'), month, at(61), at(3600))).map((x) => x.at)).toEqual([at(0)]);
  }, 60_000);

  it('trims and drops, and a second drop is nothing', async () => {
    expect(await store.write(Array.from({ length: 1500 }, (_, i) => r('bulk', i, i)))).toBe(1500);
    expect(await store.trim(k('bulk'), month, at(1200))).toBe(1200);
    expect(await store.count(k('bulk'), month, at(9999))).toBe(300);
    await store.drop(k('bulk'), month);
    await store.drop(k('bulk'), month);
    expect(await store.window(k('bulk'), month, at(0), at(9999))).toEqual([]);
    expect(containerName(r('bulk', 0, 0))).toMatch(/_2026_12$/);
  }, 60_000);
});
