'use strict';
// The Postgres side mirrors telemetry_reading as 1758030000000-TelemetryPartitioning
// leaves it: monthly RANGE partitions on source_timestamp, the dedupe unique index and
// the lookup index, both declared on the parent. RLS is left off: it costs nothing on
// disk, and the read benchmark measures the store, not the policy.
const { Client } = require('pg');
const { cfg, series, value, chunks, tsOf } = require('./series');

async function connect() {
  const c = new Client({ connectionString: process.env.PG_URL });
  await c.connect();
  return c;
}

async function schema(c) {
  await c.query('DROP TABLE IF EXISTS telemetry_reading CASCADE');
  await c.query(`
    CREATE TABLE telemetry_reading (
      id uuid NOT NULL DEFAULT gen_random_uuid(),
      tenant_id text NOT NULL,
      imei text NOT NULL,
      signal text NOT NULL,
      value double precision NOT NULL,
      unit text,
      source_timestamp timestamptz NOT NULL,
      received_at timestamptz NOT NULL DEFAULT now(),
      source text NOT NULL DEFAULT 'live',
      PRIMARY KEY (id, source_timestamp)
    ) PARTITION BY RANGE (source_timestamp)`);
  await c.query(`CREATE UNIQUE INDEX uq_telemetry_reading_dedupe
    ON telemetry_reading (imei, signal, source_timestamp)`);
  await c.query(`CREATE INDEX ix_telemetry_reading_lookup
    ON telemetry_reading (tenant_id, imei, signal, source_timestamp)`);
  const d = new Date(cfg.start);
  let m = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
  while (m.getTime() < cfg.end) {
    const n = new Date(Date.UTC(m.getUTCFullYear(), m.getUTCMonth() + 1, 1));
    const name = `telemetry_reading_${m.getUTCFullYear()}_${String(m.getUTCMonth() + 1).padStart(2, '0')}`;
    await c.query(`CREATE TABLE ${name} PARTITION OF telemetry_reading
      FOR VALUES FROM ('${m.toISOString()}') TO ('${n.toISOString()}')`);
    m = n;
  }
}

// Same statement shape as the app's orIgnore(): ON CONFLICT DO NOTHING, the unique
// index arbitrates. Arrays + unnest keep it to one round trip per batch.
const INSERT = `
  INSERT INTO telemetry_reading (tenant_id, imei, signal, value, unit, source_timestamp, received_at)
  SELECT $1, $2, $3, v, $4, to_timestamp(t / 1000.0), to_timestamp(r / 1000.0)
  FROM unnest($5::float8[], $6::float8[], $7::float8[]) AS u(v, t, r)
  ON CONFLICT (imei, signal, source_timestamp) DO NOTHING`;

async function insertRows(c, s, rows) {
  const res = await c.query(INSERT, [cfg.tenant, s.imei, s.signal, s.unit,
    rows.map((r) => r.v), rows.map((r) => r.t), rows.map((r) => r.r)]);
  return res.rowCount;
}

async function load(c, batch) {
  let n = 0;
  for (const s of series()) {
    for (const [from, to] of chunks(batch)) {
      const rows = [];
      for (let i = from; i < to; i++) rows.push({ v: value(s.idx, i), t: tsOf(i), r: tsOf(i) + 5000 });
      n += await insertRows(c, s, rows);
    }
  }
  return n;
}

async function size(c) {
  await c.query('VACUUM ANALYZE telemetry_reading');
  const r = await c.query(`
    SELECT count(*)::bigint AS rows,
      (SELECT sum(pg_relation_size(i.inhrelid)) FROM pg_inherits i
        WHERE i.inhparent = 'telemetry_reading'::regclass)::bigint AS heap,
      (SELECT sum(pg_total_relation_size(i.inhrelid)) FROM pg_inherits i
        WHERE i.inhparent = 'telemetry_reading'::regclass)::bigint AS total
    FROM telemetry_reading`);
  return r.rows[0];
}

async function readWindow(c, imei, signal, fromMs, toMs) {
  const r = await c.query(`SELECT source_timestamp, value FROM telemetry_reading
    WHERE tenant_id = $1 AND imei = $2 AND signal = $3
      AND source_timestamp >= to_timestamp($4 / 1000.0) AND source_timestamp < to_timestamp($5 / 1000.0)
    ORDER BY source_timestamp`, [cfg.tenant, imei, signal, fromMs, toMs]);
  return r.rows.length;
}

async function getOne(c, s, ts) {
  const r = await c.query(`SELECT value, extract(epoch from received_at) * 1000 AS r,
      (SELECT count(*) FROM telemetry_reading WHERE imei = $1 AND signal = $2
         AND source_timestamp = to_timestamp($3 / 1000.0))::int AS copies
    FROM telemetry_reading WHERE imei = $1 AND signal = $2 AND source_timestamp = to_timestamp($3 / 1000.0)`,
  [s.imei, s.signal, ts]);
  return r.rows[0] && { value: r.rows[0].value, receivedAt: Math.round(+r.rows[0].r), copies: r.rows[0].copies };
}

module.exports = { connect, schema, load, size, readWindow, insertRows, getOne };
