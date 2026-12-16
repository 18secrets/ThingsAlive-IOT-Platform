'use strict';
// The predictive-maintenance load test (2026-12-16): can GridDB on Railway carry 90 days
// hot (TELEMETRY_HOT_DAYS=90) with 1 s motor vibration on top of today's 30 s fleet, and
// still answer the long-window reads a baseline or wear trend needs?
//
// QGDB1 (bench.js) left exactly this open: it ran emulated on an ARM Mac, so its timings
// measured the emulator. This runs natively, on Railway, against a throwaway GridDB that
// is started the way the live `griddb` service is, so the numbers mean the platform.
//
// Unlike bench.js it uses D65 as amended: one container per series per month, named the
// way src/telemetry/griddb/griddb-store.ts names them. A 90-day read therefore crosses
// four containers, which is the cost the app actually pays.
//
// One process, every phase in order, each result one line on stdout starting "LOADTEST ".
// It never exits: under Railway's ON_FAILURE restart policy a crash would otherwise start
// the load again from an empty schema, and a finished run would look like a crash loop.
const griddb = require('griddb-node-api');

const env = process.env;
const cfg = {
  label: env.BENCH_LABEL || 'railway-dev',
  tenant: env.TENANT || 'loadtest',
  days: +(env.DAYS || 90),
  // Mid-September to mid-December: a 90-day window spans four calendar months, as a
  // real one usually does. A fixed start, so a rerun writes the same containers.
  start: Date.parse(env.START || '2026-09-16T00:00:00Z'),
  fleet: { assets: +(env.FLEET_ASSETS || 17), signals: +(env.FLEET_SIGNALS || 10), stepS: +(env.FLEET_STEP_S || 30) },
  // A named list replaces the generic fleet signals, so a run can carry the construction
  // demo's own sensors rather than placeholders; its length sets the count.
  signalNames: env.SIGNAL_NAMES ? env.SIGNAL_NAMES.split(',') : null,
  vib: { motors: +(env.VIB_MOTORS || 20), axes: 3, stepS: +(env.VIB_STEP_S || 1) },
  liveMinutes: +(env.LIVE_MINUTES || 10),
  readRuns: +(env.READ_RUNS || 5),
  phases: (env.PHASES || 'schema,load,count,reads,live').split(','),
};
cfg.end = cfg.start + cfg.days * 86400_000;
if (cfg.signalNames) cfg.fleet.signals = cfg.signalNames.length;

const FLEET_SIGNALS = ['temp_bearing', 'temp_winding', 'current_r', 'current_y', 'current_b',
  'voltage', 'rpm', 'pressure', 'flow', 'fuel_level', 'engine_hours', 'battery'];
const AXES = ['vib_x', 'vib_y', 'vib_z'];

function buildSeries() {
  const fleet = [];
  for (let a = 0; a < cfg.fleet.assets; a++) {
    const imei = String(860000000000000 + a);
    for (let s = 0; s < cfg.fleet.signals; s++) {
      const names = cfg.signalNames || FLEET_SIGNALS;
      fleet.push({ idx: fleet.length, imei, signal: names[s % names.length], unit: 'u', stepS: cfg.fleet.stepS });
    }
  }
  const vib = [];
  for (let m = 0; m < cfg.vib.motors; m++) {
    const imei = String(870000000000000 + m);
    for (const signal of AXES) vib.push({ idx: 10_000 + vib.length, imei, signal, unit: 'mm/s', stepS: cfg.vib.stepS });
  }
  return { fleet, vib };
}

// Same rule as containerName() in the app: tenant, IMEI and signal in the name, a hyphen
// mapped to a doubled underscore, and the UTC month last.
function containerName(s, ms) {
  const d = new Date(ms);
  const month = `${d.getUTCFullYear()}_${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  return ['tr', cfg.tenant, s.imei, s.signal].map((p) => p.replace(/-/g, '__')).join('_') + '_' + month;
}

function monthsBetween(from, to) {
  const out = [];
  const d = new Date(from);
  let m = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
  while (m < to) {
    out.push(m);
    const n = new Date(m);
    m = Date.UTC(n.getUTCFullYear(), n.getUTCMonth() + 1, 1);
  }
  return out;
}

// Deterministic values: a slow drift plus noise from an integer hash, so a rerun loads the
// same numbers and a read difference is never the data's.
function value(idx, step) {
  let h = (idx * 2654435761 + step * 40503) >>> 0;
  h = (h ^ (h >>> 13)) >>> 0;
  return Math.round((Math.sin(step / 600 + idx) * 3 + 5 + (h % 1000) / 1000) * 1000) / 1000;
}
const row = (s, ms, v) => [new Date(ms), v, s.unit, new Date(ms + 2000), 'live'];

function out(step, data) {
  console.log('LOADTEST ' + JSON.stringify({ at: new Date().toISOString(), label: cfg.label, step, ...data }));
}

function errText(e) {
  if (e && typeof e.getErrorStackSize === 'function') {
    const parts = [];
    for (let i = 0; i < e.getErrorStackSize(); i++) parts.push(`${e.getErrorCode(i)} ${e.getMessage(i)}`);
    return parts.join(' | ');
  }
  return String(e && e.stack || e);
}

const now = () => Number(process.hrtime.bigint()) / 1e6;
function pct(list, p) {
  if (!list.length) return null;
  const s = [...list].sort((a, b) => a - b);
  return +s[Math.min(s.length - 1, Math.floor(p * s.length))].toFixed(2);
}
const dist = (ms) => ({ n: ms.length, p50: pct(ms, 0.5), p95: pct(ms, 0.95), p99: pct(ms, 0.99), max: pct(ms, 1) });

function connect() {
  return griddb.StoreFactory.getInstance().getStore({
    notificationMember: env.GRIDDB_MEMBER,
    clusterName: env.GRIDDB_CLUSTER_NAME,
    username: env.GRIDDB_USERNAME || 'admin',
    password: env.GRIDDB_PASSWORD,
  });
}

const COLUMNS = [
  ['source_timestamp', griddb.Type.TIMESTAMP],
  ['value', griddb.Type.DOUBLE],
  ['unit', griddb.Type.STRING],
  ['received_at', griddb.Type.TIMESTAMP],
  ['source', griddb.Type.STRING],
];

// A month outside the loaded range has no container (getContainer gives null); a read
// skips it, as the app's catalog would never list it.
// Container handles are cached: the app keeps them too, and re-fetching one per read
// would time the metadata lookup rather than the read.
// Handles belong to the store that opened them, hence one cache per store.
const handles = new WeakMap();
async function container(store, name) {
  if (!handles.has(store)) handles.set(store, new Map());
  const cache = handles.get(store);
  if (!cache.has(name)) cache.set(name, await store.getContainer(name));
  return cache.get(name);
}

async function schema(store, all) {
  // The live phase writes just past the loaded range, which can open one more month.
  const months = monthsBetween(cfg.start, cfg.end + 86400_000);
  let n = 0;
  const t = now();
  for (const s of all) {
    for (const m of months) {
      const name = containerName(s, m);
      await store.dropContainer(name);
      await store.putContainer(new griddb.ContainerInfo({ name, columnInfoList: COLUMNS, type: griddb.ContainerType.TIME_SERIES, rowKey: true }), false);
      n++;
    }
  }
  out('schema', { containers: n, months: months.length, ms: Math.round(now() - t) });
}

// Backfill in time order, every series of a group in one multiPut per chunk: the shape a
// batched ingest uses. A chunk never crosses a month (chunks are whole hours or days and
// months start at midnight UTC), so each series has one container per call.
async function load(store, group, series, chunkS, progressRows) {
  if (!series.length) return;
  const stepS = series[0].stepS;
  const perChunk = chunkS / stepS;
  const totalSteps = (cfg.days * 86400) / stepS;
  const expected = totalSteps * series.length;
  let rows = 0;
  let lastRows = 0;
  let lastT = now();
  const t0 = lastT;
  const callMs = [];
  for (let from = 0; from < totalSteps; from += perChunk) {
    const to = Math.min(from + perChunk, totalSteps);
    const param = {};
    for (const s of series) {
      const list = [];
      for (let i = from; i < to; i++) list.push(row(s, cfg.start + i * stepS * 1000, value(s.idx, i)));
      param[containerName(s, cfg.start + from * stepS * 1000)] = list;
      rows += list.length;
    }
    const c = now();
    await store.multiPut(param);
    callMs.push(now() - c);
    if (rows - lastRows >= progressRows) {
      const t = now();
      // The interval rate, not the running average: a store that slows as it fills shows
      // up here as a falling number, where an average would hide it.
      out(`load.${group}.progress`, { rows, expected, pct: +(100 * rows / expected).toFixed(1),
        intervalRowsPerSec: Math.round((rows - lastRows) / ((t - lastT) / 1000)), elapsedS: Math.round((t - t0) / 1000) });
      lastRows = rows;
      lastT = t;
    }
  }
  const ms = now() - t0;
  out(`load.${group}`, { rows, expected, series: series.length, ms: Math.round(ms), rowsPerSec: Math.round(rows / (ms / 1000)), multiPutMs: dist(callMs) });
}

async function count(store, all) {
  let rows = 0;
  let expected = 0;
  const t = now();
  for (const s of all) {
    expected += (cfg.days * 86400) / s.stepS;
    for (const m of monthsBetween(cfg.start, cfg.end)) {
      const rs = await (await container(store, containerName(s, m))).query('select count(*)').fetch();
      rows += Number(rs.next().get(griddb.Type.LONG));
    }
  }
  out('count', { rows, expected, match: rows === expected, ms: Math.round(now() - t) });
}

const tsql = (from, to) => `source_timestamp >= TO_TIMESTAMP_MS(${from}) and source_timestamp < TO_TIMESTAMP_MS(${to})`;

// A raw window read across however many month containers it touches, every row fetched.
async function readRaw(store, s, from, to) {
  let n = 0;
  for (const m of monthsBetween(from, to)) {
    const c = await container(store, containerName(s, m));
    if (!c) continue;
    const rs = await c.query(`select * where ${tsql(from, to)} order by source_timestamp asc`).fetch();
    while (rs.hasNext()) { rs.next(); n++; }
  }
  return n;
}

async function agg(c, fn, from, to) {
  const rs = await c.query(`select ${fn}(value) where ${tsql(from, to)}`).fetch();
  if (!rs.hasNext()) return null;
  const r = rs.next();
  return fn === 'COUNT' ? Number(r.get(griddb.Type.LONG)) : r.get(griddb.Type.DOUBLE);
}

// What a baseline needs (mean and spread over the window), computed in the store rather
// than by pulling every row to Node. Per month COUNT, AVG and VARIANCE, pooled exactly.
async function readStats(store, s, from, to) {
  let n = 0;
  let sum = 0;
  let sumSq = 0;
  for (const m of monthsBetween(from, to)) {
    const c = await container(store, containerName(s, m));
    if (!c) continue;
    const k = await agg(c, 'COUNT', from, to);
    if (!k) continue;
    const mean = await agg(c, 'AVG', from, to);
    const variance = await agg(c, 'VARIANCE', from, to);
    n += k;
    sum += mean * k;
    sumSq += (variance + mean * mean) * k;
  }
  const mean = n ? sum / n : null;
  return { n, mean, sd: n ? Math.sqrt(Math.max(0, sumSq / n - mean * mean)) : null };
}

// An hourly trend line for a wear chart: one sample an hour instead of 3,600.
async function readSampled(store, s, from, to) {
  let n = 0;
  for (const m of monthsBetween(from, to)) {
    const lo = Math.max(from, m);
    const next = new Date(m);
    const hi = Math.min(to, Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 1));
    const c = await container(store, containerName(s, m));
    if (!c) continue;
    const rs = await c.query(`select TIME_SAMPLING(value, TO_TIMESTAMP_MS(${lo}), TO_TIMESTAMP_MS(${hi - 1}), 1, HOUR)`).fetch();
    while (rs.hasNext()) { rs.next(); n++; }
  }
  return n;
}

// Median of N after one warm-up, as QGDB1 did: the first read pays for cold caches.
async function measure(step, fn) {
  try {
    await fn();
    const ms = [];
    let result;
    for (let i = 0; i < cfg.readRuns; i++) { const t = now(); result = await fn(); ms.push(now() - t); }
    ms.sort((a, b) => a - b);
    out(step, { result, medianMs: +ms[Math.floor(ms.length / 2)].toFixed(2), minMs: +ms[0].toFixed(2), maxMs: +ms[ms.length - 1].toFixed(2) });
  } catch (e) {
    // One read shape failing (say TIME_SAMPLING's syntax) is a finding, not a reason to
    // lose every measurement after it.
    out(step, { error: errText(e) });
  }
}

const DAY = 86400_000;

async function reads(store, { fleet, vib }) {
  // With no motors configured (an all-sensors run), the single-series reads use the
  // first fleet series and "motor" means that machine's sensors.
  const v = vib[0] || fleet[0];
  const motor = (vib.length ? vib : fleet).filter((s) => s.imei === v.imei);
  const machine = fleet.filter((s) => s.imei === fleet[0].imei);
  const end = cfg.end;
  for (const [name, span] of [['1h', 3600_000], ['1d', DAY], ['7d', 7 * DAY], ['30d', 30 * DAY], ['90d', 90 * DAY]]) {
    await measure(`reads.vib.raw.${name}`, () => readRaw(store, v, end - span, end));
  }
  await measure('reads.vib.stats.30d', () => readStats(store, v, end - 30 * DAY, end));
  await measure('reads.vib.stats.90d', () => readStats(store, v, end - 90 * DAY, end));
  await measure('reads.vib.hourly.90d', () => readSampled(store, v, end - 90 * DAY, end));
  await measure('reads.motor.stats.90d', async () => { const r = []; for (const s of motor) r.push(await readStats(store, s, end - 90 * DAY, end)); return r.map((x) => x.n); });
  await measure('reads.machine.page.12h', async () => { let k = 0; for (const s of machine.slice(0, 8)) k += await readRaw(store, s, end - 12 * 3600_000, end); return k; });
  await measure('reads.machine.raw.30d', async () => { let k = 0; for (const s of machine) k += await readRaw(store, s, end - 30 * DAY, end); return k; });
  await measure('reads.machine.raw.90d', async () => { let k = 0; for (const s of machine) k += await readRaw(store, s, end - 90 * DAY, end); return k; });
  // A nightly baseline job: every fleet series over 30 days and every vibration series
  // over 90, stats computed in the store. One run, not a median: it is a job, not a page.
  try {
    let t = now();
    for (const s of fleet) await readStats(store, s, end - 30 * DAY, end);
    out('reads.sweep.fleet.stats.30d', { series: fleet.length, ms: Math.round(now() - t) });
    t = now();
    for (const s of vib) await readStats(store, s, end - 90 * DAY, end);
    out('reads.sweep.vib.stats.90d', { series: vib.length, ms: Math.round(now() - t) });
  } catch (e) { out('reads.sweep', { error: errText(e) }); }
}

// Real time: every second one reading per vibration series, every 30 s one per fleet
// series, written just past the loaded range, while a reader runs the reads a dashboard
// and a baseline make. A write that takes longer than its second means ingest falls behind.
//
// The reader is a child process with its own connection. griddb-node-api does its work on
// the calling thread, so a reader in this process would not run beside the writer: it
// would take turns with it, and starve the writer's timer outright (the first local run
// of this phase hung exactly so).
async function live(store, { fleet, vib }) {
  const base = cfg.end;
  const { fork } = require('child_process');
  // LIVE_READER=0 writes alone: with the reader running, its ~130 reads a second share the
  // server with the writer, and the write times alone would not say which one they measure.
  const child = env.LIVE_READER === '0'
    ? Object.assign(new (require('events').EventEmitter)(), { connected: false })
    : fork(__filename, [], { env: { ...env, PDM_ROLE: 'reader', PDM_LIVE_BASE: String(base) } });
  if (env.LIVE_READER === '0') setImmediate(() => child.emit('message', { stats30d: [], page12h: [], errors: {}, readerExit: 'off' }));
  // A reader that dies must not take the write numbers with it: they are the result.
  child.on('error', () => {});
  const readMs = new Promise((resolve) => {
    child.once('message', resolve);
    child.once('exit', (code) => resolve({ stats30d: [], page12h: [], readerExit: code }));
  });
  const writeMs = [];
  let late = 0;
  const seconds = Math.round(cfg.liveMinutes * 60);
  const t0 = Date.now();
  for (let sec = 0; sec < seconds; sec++) {
    const ts = base + sec * 1000;
    const param = {};
    for (const s of vib) param[containerName(s, ts)] = [row(s, ts, value(s.idx, 9_000_000 + sec))];
    if (sec % cfg.fleet.stepS === 0) for (const s of fleet) param[containerName(s, ts)] = [row(s, ts, value(s.idx, 9_000_000 + sec))];
    const t = now();
    await store.multiPut(param);
    const ms = now() - t;
    writeMs.push(ms);
    if (ms > 1000) late++;
    const wait = t0 + (sec + 1) * 1000 - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  }
  if (child.connected) child.send('stop');
  const reads = await readMs;
  out('live', { seconds, rowsPerSec: vib.length + fleet.length / cfg.fleet.stepS, writesOverOneSecond: late,
    writeMs: dist(writeMs), readStats30dMs: dist(reads.stats30d), readPage12hMs: dist(reads.page12h),
    readErrors: reads.errors || {}, readerExit: reads.readerExit ?? null });
}

async function liveReader() {
  const { fleet, vib } = buildSeries();
  const store = connect();
  const base = +env.PDM_LIVE_BASE;
  const ms = { stats30d: [], page12h: [], errors: {} };
  let stop = false;
  process.on('message', (m) => { if (m === 'stop') stop = true; });
  // A read beside a writer can fail with 60157 DS_CONTAINER_UNEXPECTEDLY_REMOVED on a cached
  // handle (the first run on Railway died of it). Count it, drop the cache, carry on: how
  // often it happens is itself a finding.
  const attempt = async (list, fn) => {
    const t = now();
    try { await fn(); list.push(now() - t); } catch (e) {
      const code = errText(e).split(' ')[0] === '-1' ? errText(e).split('|')[1].trim().split(' ')[0] : 'other';
      ms.errors[code] = (ms.errors[code] || 0) + 1;
      handles.delete(store);
    }
  };
  for (let i = 0; !stop; i++) {
    const pool = vib.length ? vib : fleet;
    await attempt(ms.stats30d, () => readStats(store, pool[i % pool.length], base - 30 * DAY, base));
    await attempt(ms.page12h, () => readRaw(store, fleet[i % fleet.length], base - 12 * 3600_000, base + DAY));
    // Let the stop message in: every GridDB call above returned without yielding.
    await new Promise((r) => setImmediate(r));
  }
  process.send(ms, () => process.exit(0));
}

async function main() {
  const series = buildSeries();
  const all = [...series.fleet, ...series.vib];
  out('start', { cfg, series: { fleet: series.fleet.length, vib: series.vib.length },
    expectedRows: { fleet: series.fleet.length * cfg.days * 86400 / cfg.fleet.stepS, vib: series.vib.length * cfg.days * 86400 / cfg.vib.stepS } });
  const store = connect();
  // Drops every container this configuration names, to free the volume before a run
  // with a different shape. GridDB cannot list containers by prefix, so the
  // configuration that wrote them is the only way to name them.
  if (cfg.phases.includes('drop')) {
    let n = 0;
    for (const s of all) for (const m of monthsBetween(cfg.start, cfg.end + 86400_000)) { await store.dropContainer(containerName(s, m)); n++; }
    out('drop', { containers: n });
  }
  if (cfg.phases.includes('schema')) await schema(store, all);
  if (cfg.phases.includes('load')) {
    // A day a batch at 30 s; an hour at faster sampling, or one call holds millions of rows.
    await load(store, 'fleet', series.fleet, cfg.fleet.stepS >= 30 ? 86400 : 3600, 5_000_000);
    await load(store, 'vib', series.vib, 3600, 20_000_000);
  }
  if (cfg.phases.includes('count')) await count(store, all);
  if (cfg.phases.includes('reads')) await reads(store, series);
  if (cfg.phases.includes('live')) await live(store, series);
  out('done', {});
}

if (env.PDM_ROLE === 'reader') {
  liveReader().catch((e) => { console.error(errText(e)); process.exit(1); });
} else main()
  .catch((e) => out('failed', { error: errText(e) }))
  .finally(() => setInterval(() => {}, 1 << 30));
