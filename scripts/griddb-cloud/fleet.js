'use strict';
/**
 * Two questions about writing to many containers over a long link: does one multiPut save
 * the round trips when it may skip the per-container lookups, and does a call leave Node
 * free to do other work while it waits? Creates and drops containers of its own.
 */
const env = process.env;
const griddb = require('griddb-node-api');
const props = { clusterName: env.GRIDDB_CLUSTER_NAME, username: env.GRIDDB_USERNAME, password: env.GRIDDB_PASSWORD };
for (const [k, v] of Object.entries({ database: 'GRIDDB_DATABASE', notificationProvider: 'GRIDDB_NOTIFICATION_PROVIDER',
  notificationMember: 'GRIDDB_NOTIFICATION_MEMBER', connectionRoute: 'GRIDDB_CONNECTION_ROUTE', sslMode: 'GRIDDB_SSL_MODE' })) if (env[v]) props[k] = env[v];
const T = griddb.Type;
const median = (a) => a.sort((x, y) => x - y)[Math.floor(a.length / 2)].toFixed(0);

async function main() {
  const store = griddb.StoreFactory.getInstance().getStore(props);
  const base = `ta2_probe_${Date.now()}`;
  const names = Array.from({ length: Number(env.PROBE_FLEET ?? 30) }, (_, i) => `${base}_${i}`);
  const made = [];
  try {
    for (const name of names) {
      await store.putContainer(new griddb.ContainerInfo({ name, type: griddb.ContainerType.TIME_SERIES, rowKey: true, columnInfoList: [
        ['source_timestamp', T.TIMESTAMP], ['value', T.DOUBLE], ['unit', T.STRING], ['received_at', T.TIMESTAMP], ['source', T.STRING]] }), false);
      made.push(name);
    }
    const at = (i) => new Date(Date.UTC(2026, 11, 1) + i * 1000);
    const put = (i, per, same) => store.multiPut(Object.fromEntries(names.map((n) => [n,
      Array.from({ length: per }, (_, k) => [at(i * 100 + k), k, 'mm/s', at(i), 'probe'])])), ...(same ? [true] : []));
    for (const [label, per, n] of [['1 reading each', 1, 7], ['30 readings each', 30, 5]]) {
      const ms = [];
      for (let i = 0; i < n; i++) { const t = Date.now(); await put(i + (per > 1 ? 10 : 0), per, true); ms.push(Date.now() - t); }
      console.log(`${names.length} containers, one multiPut without lookups, ${label}: median ${median(ms)} ms, worst ${Math.max(...ms)} ms`);
    }
    const last = await store.getContainer(names[names.length - 1]);
    const held = Number((await (last.query('select count(*)')).fetch()).next().get(T.LONG));
    if (held !== 7 + 150) throw new Error(`last container holds ${held}, expected 157`);
    let ticks = 0;
    const timer = setInterval(() => ticks++, 5);
    await new Promise((r) => setTimeout(r, 20));
    ticks = 0;
    const t = Date.now();
    await Promise.all(names.slice(0, 10).map((n) => store.getContainer(n)));
    const took = Date.now() - t;
    clearInterval(timer);
    console.log(`10 lookups started together: ${took} ms; a 5 ms timer ran ${ticks} times (a free Node would allow about ${Math.floor(took / 5)})`);
    console.log('PASS: rows verified');
  } finally {
    for (const n of made) await store.dropContainer(n);
    console.log(`dropped ${made.length} containers`);
  }
}
main().then(() => process.exit(0), (e) => { console.error('FAIL', String(e.message ?? e).replace(/https?:\/\/\S+/g, '<url>')); process.exit(1); });
