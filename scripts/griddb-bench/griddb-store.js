'use strict';
// The GridDB side follows D64: one TimeSeries container per series, row key is the
// reading's source timestamp. The tenant, IMEI and signal live in the container name,
// so they are stored once per series rather than once per row — that is most of the
// expected storage difference, and it is a property of the design, not of the engine.
const griddb = require('griddb-node-api');
const { cfg, series, value, chunks, tsOf } = require('./series');

function connect() {
  return griddb.StoreFactory.getInstance().getStore({
    notificationMember: process.env.GRIDDB_MEMBER,
    clusterName: process.env.GRIDDB_CLUSTER || 'dockerGridDB',
    username: process.env.GRIDDB_USER || 'admin',
    password: process.env.GRIDDB_PASSWORD || 'admin',
  });
}

// Container names allow [A-Za-z0-9_]; anything else is replaced, and D64 requires the
// real store to refuse a name that does not round-trip. The bench data is all safe.
const nameOf = (s) => `tr_${cfg.tenant}_${s.imei}_${s.signal}`.replace(/[^A-Za-z0-9_]/g, '_');

const columns = [
  ['source_timestamp', griddb.Type.TIMESTAMP],
  ['value', griddb.Type.DOUBLE],
  ['unit', griddb.Type.STRING],
  ['received_at', griddb.Type.TIMESTAMP],
  ['source', griddb.Type.STRING],
];

async function schema(store, expiration) {
  for (const s of series()) {
    const name = nameOf(s);
    await store.dropContainer(name);
    const info = { name, columnInfoList: columns, type: griddb.ContainerType.TIME_SERIES, rowKey: true };
    if (expiration) info.expiration = expiration;
    await store.putContainer(new griddb.ContainerInfo(info), false);
  }
}

const row = (s, i, v = value(s.idx, i), r = tsOf(i) + 5000) =>
  [new Date(tsOf(i)), v, s.unit, new Date(r), 'live'];

// multiPut across all series for one time chunk: the shape a batched ingest would use,
// many series per call, and one round trip per call.
async function load(store, batch) {
  const all = series();
  let n = 0;
  for (const [from, to] of chunks(batch)) {
    const param = {};
    for (const s of all) {
      const rows = [];
      for (let i = from; i < to; i++) rows.push(row(s, i));
      param[nameOf(s)] = rows;
      n += rows.length;
    }
    await store.multiPut(param);
  }
  return n;
}

async function readWindow(store, s, fromMs, toMs) {
  const c = await store.getContainer(nameOf(s));
  const q = c.query(`select * where source_timestamp >= TO_TIMESTAMP_MS(${fromMs})
    and source_timestamp < TO_TIMESTAMP_MS(${toMs}) order by source_timestamp asc`);
  const rs = await q.fetch();
  let n = 0;
  while (rs.hasNext()) { rs.next(); n++; }
  return n;
}

async function countAll(store) {
  let n = 0;
  for (const s of series()) {
    const c = await store.getContainer(nameOf(s));
    const rs = await c.query('select count(*)').fetch();
    n += Number(rs.next().get(griddb.Type.LONG));
  }
  return n;
}

async function putOne(store, s, i, v, r) {
  const c = await store.getContainer(nameOf(s));
  // put() reports whether the key already existed; the app's duplicate count needs that.
  return c.put(row(s, i, v, r));
}

async function getOne(store, s, ts) {
  const c = await store.getContainer(nameOf(s));
  const rs = await c.query(`select * where source_timestamp = TO_TIMESTAMP_MS(${ts})`).fetch();
  const rows = [];
  while (rs.hasNext()) rows.push(rs.next());
  return rows[0] && { value: rows[0][1], receivedAt: rows[0][3].getTime(), copies: rows.length };
}

module.exports = { griddb, connect, schema, load, readWindow, countAll, putOne, getOne, nameOf };
