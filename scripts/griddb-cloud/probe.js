'use strict';
/**
 * Can griddb-node-api reach GridDB Cloud over its public route, and how fast is it?
 *
 * Uses the platform's own container shape (D65) and call sequence (lookup, multiPut,
 * commit), so the timings say what the platform would feel. It creates containers of
 * its own, named ta2_probe_<time>..., and drops them. It touches nothing else.
 */
const fs = require('fs');
const env = process.env;
const need = (k) => { if (!env[k]) { console.error(`${k} is not set`); process.exit(2); } return env[k]; };

const props = {
  clusterName: need('GRIDDB_CLUSTER_NAME'),
  username: need('GRIDDB_USERNAME'),
  password: need('GRIDDB_PASSWORD'),
};
if (env.GRIDDB_DATABASE) props.database = env.GRIDDB_DATABASE;
if (env.GRIDDB_NOTIFICATION_PROVIDER) props.notificationProvider = env.GRIDDB_NOTIFICATION_PROVIDER;
else props.notificationMember = need('GRIDDB_NOTIFICATION_MEMBER');
if (env.GRIDDB_CONNECTION_ROUTE) props.connectionRoute = env.GRIDDB_CONNECTION_ROUTE;
if (env.GRIDDB_SSL_MODE) props.sslMode = env.GRIDDB_SSL_MODE;

// The client has no timeout of its own, and a blocked port hangs rather than fails.
const LIMIT_S = Number(env.PROBE_TIMEOUT_S ?? 300);
setTimeout(() => { console.error(`FAIL: no answer within ${LIMIT_S} s (allow-list, route or port)`); process.exit(1); }, LIMIT_S * 1000).unref();

const griddb = require('griddb-node-api');

function explain(err) {
  if (typeof err.getErrorStackSize !== 'function') return err.stack ?? String(err);
  const out = [];
  for (let i = 0; i < err.getErrorStackSize(); i++) out.push(`[${err.getErrorCode(i)}] ${err.getMessage(i)}`);
  // GridDB quotes the provider URL in its errors, and that URL is not for logs.
  return (out.join('\n') || String(err)).replace(/https?:\/\/\S+/g, '<url>');
}

async function timed(label, n, op) {
  const ms = [];
  for (let i = 0; i < n; i++) { const t = process.hrtime.bigint(); await op(i); ms.push(Number(process.hrtime.bigint() - t) / 1e6); }
  ms.sort((a, b) => a - b);
  const at = (q) => ms[Math.min(ms.length - 1, Math.floor(q * ms.length))].toFixed(1);
  console.log(`${label.padEnd(44)} median ${at(0.5)} ms   p95 ${at(0.95)} ms   (n=${n})`);
}

async function main() {
  const loaded = fs.readFileSync('/proc/self/maps', 'utf8').match(/\S*libgridstore\S*/g) ?? [];
  console.log('library:', [...new Set(loaded)].join(', '));
  console.log('settings:', JSON.stringify({ ...props, username: '***', password: '***', notificationProvider: props.notificationProvider && '***' }));

  const store = griddb.StoreFactory.getInstance().getStore(props);
  const name = `ta2_probe_${Date.now()}`;
  const infoFor = (n) => new griddb.ContainerInfo({
    name: n,
    columnInfoList: [
      ['source_timestamp', griddb.Type.TIMESTAMP], ['value', griddb.Type.DOUBLE], ['unit', griddb.Type.STRING],
      ['received_at', griddb.Type.TIMESTAMP], ['source', griddb.Type.STRING],
    ],
    type: griddb.ContainerType.TIME_SERIES,
    rowKey: true,
  });
  const t = Date.now();
  await store.getContainer(name);
  console.log(`connected: first call took ${Date.now() - t} ms`);
  await store.putContainer(infoFor(name), false);
  const fleet = Array.from({ length: Number(env.PROBE_FLEET ?? 30) }, (_, i) => `${name}_${i}`);
  try {
    const start = Date.UTC(2026, 11, 1);
    const rows = (from, n) => Array.from({ length: n }, (_, i) => {
      const at = new Date(start + (from + i) * 1000);
      return [at, from + i, 'mm/s', at, 'probe'];
    });
    const write = async (batch) => {
      const c = await store.getContainer(name);
      c.setAutoCommit(false);
      await c.multiPut(batch);
      await c.commit();
    };
    await timed('container lookup', 20, () => store.getContainer(name));
    await timed('write 1 reading (lookup, put, commit)', 20, (i) => write(rows(i, 1)));
    await timed('write 1,000 readings', 5, (i) => write(rows(1000 * (i + 1), 1000)));
    const c = await store.getContainer(name);
    let read = 0;
    await timed('read the whole container', 5, async () => {
      const rs = await c.query('select * order by source_timestamp asc').fetch();
      read = 0;
      while (rs.hasNext()) { rs.next(); read++; }
    });
    const agg = (await c.query('select count(*)').fetch()).next();
    const counted = Number(agg.get(griddb.Type.LONG));
    if (read !== 5020 || counted !== 5020) throw new Error(`expected 5020 readings, read ${read}, counted ${counted}`);
    // One reading into each of many containers: the platform's real shape. One container at
    // a time is what it does today; one multiPut for all is what Cloud's guide advises.
    for (const n of fleet) await store.putContainer(infoFor(n), false);
    const one = (i) => rows(i, 1);
    await timed(`${fleet.length} containers, one at a time`, 2, async (i) => {
      for (const n of fleet) {
        const f = await store.getContainer(n);
        f.setAutoCommit(false);
        await f.multiPut(one(i));
        await f.commit();
      }
    });
    await timed(`${fleet.length} containers, one multiPut`, 5, (i) => store.multiPut(Object.fromEntries(fleet.map((n) => [n, one(10 + i)]))));
    for (const n of fleet) {
      const held = Number((await (await store.getContainer(n)).query('select count(*)').fetch()).next().get(griddb.Type.LONG));
      if (held !== 7) throw new Error(`${n} holds ${held} readings, expected 7`);
    }
    console.log('PASS: 5020 readings written, read back and counted');
  } finally {
    for (const n of [...fleet, name]) await store.dropContainer(n);
    console.log(`dropped ${name} and its ${fleet.length} fleet containers`);
  }
}

main().then(() => process.exit(0), (err) => { console.error('FAIL:', explain(err)); process.exit(1); });
