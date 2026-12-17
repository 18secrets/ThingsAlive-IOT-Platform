import { GridDbTelemetryStore } from '../src/telemetry/griddb/griddb-store';

/**
 * What the GridDB client does when GridDB stops answering without refusing.
 *
 * On 16 Dec 2026 GridDB was redeployed onto a new address. The API had resolved the old
 * one once, at its first call, and kept it: every read after that waited on a peer that
 * no longer existed, each one holding its caller's Postgres transaction, until nothing
 * answered, not even /health. Nothing here needs a real GridDB, because the failure is in
 * what the store does while it waits, not in anything GridDB says.
 */

const KEY = { tenantId: 'acme', imei: 'IMEI1', signal: 'vib_x' };
const MONTH = new Date(Date.UTC(2026, 11, 1));
const CFG = { host: 'griddb.internal', port: 10001, clusterName: 'c', username: 'u', password: 'p' };

type Answer = 'hang' | 'fail' | 'ok';

/**
 * A client whose answers are scripted per connection address. A hung call stays hung
 * until the spec lets it go, the way a call on a dead peer does until the kernel gives up.
 */
function fakeGridDb() {
  const answers = new Map<string, Answer>();
  const opened: string[] = [];
  const released: (() => void)[] = [];
  const client = {
    StoreFactory: {
      getInstance: () => ({
        getStore: (props: Record<string, string>) => {
          const member = props.notificationMember;
          opened.push(member);
          return {
            getContainer: () => {
              const answer = answers.get(member) ?? 'ok';
              if (answer === 'fail') return Promise.reject(new Error(`refused by ${member}`));
              if (answer === 'hang') {
                return new Promise((_, reject) => released.push(() => reject(new Error('connection reset'))));
              }
              return Promise.resolve(null);
            },
            putContainer: () => Promise.reject(new Error('not scripted')),
            dropContainer: () => Promise.resolve(),
          };
        },
      }),
    },
    ContainerInfo: class {},
    ContainerType: { TIME_SERIES: 'ts' },
    Type: { TIMESTAMP: 't', DOUBLE: 'd', STRING: 's', LONG: 'l' },
  };
  return { client, answers, opened, releaseAll: () => released.splice(0).forEach((r) => r()) };
}

describe('griddb client: a GridDB that stops answering', () => {
  let address: string;
  let lookups: number;
  let fake: ReturnType<typeof fakeGridDb>;
  const store = (maxHangingCalls = 2) => new GridDbTelemetryStore(CFG, {
    callTimeoutMs: 50,
    maxHangingCalls,
    loadClient: () => fake.client as never,
    lookupIpv4: async () => { lookups++; return address; },
  });

  beforeEach(() => {
    address = '10.0.0.1';
    lookups = 0;
    fake = fakeGridDb();
  });
  afterEach(() => fake.releaseAll());

  it('gives up on a call that never answers, and the next call reconnects to the new address', async () => {
    const s = store();
    fake.answers.set('10.0.0.1:10001', 'hang');
    await expect(s.window(KEY, MONTH, MONTH, MONTH)).rejects.toThrow(/did not answer a read of .* within 50 ms/);

    // GridDB came back somewhere else. The store must look the name up again, not reuse
    // the address it resolved before.
    address = '10.0.0.2';
    await expect(s.window(KEY, MONTH, MONTH, MONTH)).resolves.toEqual([]);
    expect(fake.opened).toEqual(['10.0.0.1:10001', '10.0.0.2:10001']);
    expect(lookups).toBe(2);
  });

  it('reconnects after an ordinary failure too', async () => {
    const s = store();
    fake.answers.set('10.0.0.1:10001', 'fail');
    await expect(s.ping()).rejects.toThrow('refused by 10.0.0.1:10001');
    address = '10.0.0.2';
    await expect(s.ping()).resolves.toBeUndefined();
    expect(fake.opened).toEqual(['10.0.0.1:10001', '10.0.0.2:10001']);
  });

  it('keeps a connection that works: only a failure makes it reconnect', async () => {
    const s = store();
    await s.ping();
    await s.window(KEY, MONTH, MONTH, MONTH);
    await s.count(KEY, MONTH, MONTH);
    expect(fake.opened).toEqual(['10.0.0.1:10001']);
    expect(lookups).toBe(1);
  });

  it('refuses at once, without touching the client, while too many calls are left hanging', async () => {
    const s = store(2);
    fake.answers.set('10.0.0.1:10001', 'hang');
    await expect(s.ping()).rejects.toThrow(/did not answer/);
    await expect(s.ping()).rejects.toThrow(/did not answer/);

    // Two calls are still sitting on the thread pool. A third would wait the full timeout
    // and take another thread; it must be refused before it reaches the client.
    const opened = fake.opened.length;
    const started = Date.now();
    await expect(s.ping()).rejects.toThrow(/2 earlier calls are still waiting, so a ping is refused/);
    expect(Date.now() - started).toBeLessThan(50);
    expect(fake.opened.length).toBe(opened);
  });

  it('takes calls again once the hanging ones finally give up', async () => {
    const s = store(1);
    fake.answers.set('10.0.0.1:10001', 'hang');
    await expect(s.ping()).rejects.toThrow(/did not answer/);
    await expect(s.ping()).rejects.toThrow(/still waiting/);

    fake.releaseAll();
    await new Promise((r) => setImmediate(r));
    address = '10.0.0.2';
    await expect(s.ping()).resolves.toBeUndefined();
  });

  it('a late failure on the old connection does not throw away the new one', async () => {
    const s = store();
    fake.answers.set('10.0.0.1:10001', 'hang');
    await expect(s.ping()).rejects.toThrow(/did not answer/);

    address = '10.0.0.2';
    await s.ping();
    // The call hung on 10.0.0.1 finally fails, minutes late in production.
    fake.releaseAll();
    await new Promise((r) => setImmediate(r));

    await s.ping();
    expect(fake.opened).toEqual(['10.0.0.1:10001', '10.0.0.2:10001']);
  });
});
