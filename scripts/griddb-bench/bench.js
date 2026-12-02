'use strict';
// node bench.js <step> — steps: schema, load, count, resend, reads, backlog, expiry.
// Every step appends its result to results/<BENCH_LABEL>.jsonl, labelled with where it
// ran, because numbers from an emulated run and a native one must never be mixed up.
const fs = require('fs');
const path = require('path');
const { cfg, series, tsOf } = require('./series');
const pgs = require('./pg-store');
const gds = require('./griddb-store');

const label = process.env.BENCH_LABEL || 'unlabelled';
const which = (process.env.STORES || 'pg,griddb').split(',');
const BATCH = +(process.env.BATCH || 2880); // one day of one series per batch

function record(step, store, data) {
  const line = { at: new Date().toISOString(), label, step, store, cfg, ...data };
  fs.mkdirSync(path.join(__dirname, 'results'), { recursive: true });
  fs.appendFileSync(path.join(__dirname, 'results', `${label}.jsonl`), JSON.stringify(line) + '\n');
  console.log(JSON.stringify({ step, store, ...data }));
}

async function timed(fn) {
  const t = process.hrtime.bigint();
  const out = await fn();
  return { out, ms: Number(process.hrtime.bigint() - t) / 1e6 };
}

// Median of N runs after one warm-up: the first read pays for cold caches on both
// sides, and a single number would mostly measure that.
async function median(n, fn) {
  await fn();
  const ms = [];
  let out;
  for (let i = 0; i < n; i++) { const r = await timed(fn); ms.push(r.ms); out = r.out; }
  ms.sort((a, b) => a - b);
  return { rows: out, medianMs: +ms[Math.floor(n / 2)].toFixed(2), minMs: +ms[0].toFixed(2), maxMs: +ms[n - 1].toFixed(2) };
}

async function withStores(fn) {
  const pg = which.includes('pg') ? await pgs.connect() : null;
  const gd = which.includes('griddb') ? gds.connect() : null;
  try { await fn(pg, gd); } finally { if (pg) await pg.end(); }
}

const steps = {
  async schema(pg, gd) {
    if (pg) { await pgs.schema(pg); record('schema', 'pg', { ok: true }); }
    if (gd) { await gds.schema(gd); record('schema', 'griddb', { ok: true, containers: series().length }); }
  },

  async load(pg, gd) {
    const expected = series().length * cfg.perSeries;
    if (pg) {
      const r = await timed(() => pgs.load(pg, BATCH));
      record('load', 'pg', { rows: r.out, expected, ms: Math.round(r.ms), rowsPerSec: Math.round(r.out / (r.ms / 1000)) });
    }
    if (gd) {
      const r = await timed(() => gds.load(gd, BATCH));
      record('load', 'griddb', { rows: r.out, expected, ms: Math.round(r.ms), rowsPerSec: Math.round(r.out / (r.ms / 1000)) });
    }
  },

  async count(pg, gd) {
    const expected = series().length * cfg.perSeries;
    if (pg) record('count', 'pg', { ...(await pgs.size(pg)), expected });
    if (gd) record('count', 'griddb', { rows: await gds.countAll(gd), expected });
  },

  // The same reading sent twice: once unchanged but arriving an hour later (a logger
  // retry), once with a different value (a corrected resend). What matters is which copy
  // survives and whether the arrival clock (G06) is kept, not only that there is one row.
  async resend(pg, gd) {
    const s = series()[0];
    const step = 100;
    const ts = tsOf(step);
    const later = ts + 5000 + 3600 * 1000;
    const { value } = require('./series');
    const original = value(s.idx, step);
    if (pg) {
      const before = await pgs.getOne(pg, s, ts);
      const dupCount1 = await pgs.insertRows(pg, s, [{ v: original, t: ts, r: later }]);
      const afterRetry = await pgs.getOne(pg, s, ts);
      const dupCount2 = await pgs.insertRows(pg, s, [{ v: original + 1, t: ts, r: later }]);
      const afterCorrection = await pgs.getOne(pg, s, ts);
      record('resend', 'pg', { before, afterRetry, afterCorrection, insertedOnRetry: dupCount1, insertedOnCorrection: dupCount2 });
    }
    if (gd) {
      const before = await gds.getOne(gd, s, ts);
      const existed1 = await gds.putOne(gd, s, step, original, later);
      const afterRetry = await gds.getOne(gd, s, ts);
      const existed2 = await gds.putOne(gd, s, step, original + 1, later);
      const afterCorrection = await gds.getOne(gd, s, ts);
      record('resend', 'griddb', { before, afterRetry, afterCorrection, putReturnedOnRetry: existed1, putReturnedOnCorrection: existed2 });
    }
  },

  // D29's machine page (12 h × 8 signals, one machine) and D28's replay (90 days, every
  // signal of one machine). Both read the newest data, as the app does.
  async reads(pg, gd) {
    const n = +(process.env.READ_RUNS || 5);
    const machine = series().filter((s) => s.imei === series()[0].imei);
    const pageFrom = cfg.end - 12 * 3600 * 1000;
    const page = machine.slice(0, 8);
    if (pg) {
      record('reads.page', 'pg', await median(n, async () => {
        let k = 0; for (const s of page) k += await pgs.readWindow(pg, s.imei, s.signal, pageFrom, cfg.end); return k; }));
      record('reads.replay', 'pg', await median(n, async () => {
        let k = 0; for (const s of machine) k += await pgs.readWindow(pg, s.imei, s.signal, cfg.start, cfg.end); return k; }));
    }
    if (gd) {
      record('reads.page', 'griddb', await median(n, async () => {
        let k = 0; for (const s of page) k += await gds.readWindow(gd, s, pageFrom, cfg.end); return k; }));
      record('reads.replay', 'griddb', await median(n, async () => {
        let k = 0; for (const s of machine) k += await gds.readWindow(gd, s, cfg.start, cfg.end); return k; }));
    }
  },

  // D12's real burst: a store-and-forward logger dumping 8 hours, 960 readings per
  // signal, for one machine, written just past the loaded range.
  async backlog(pg, gd) {
    const machine = series().filter((s) => s.imei === series()[0].imei);
    const base = cfg.perSeries;
    if (pg) {
      const r = await timed(async () => {
        let k = 0;
        for (const s of machine) {
          const rows = [];
          for (let i = base; i < base + 960; i++) rows.push({ v: 1, t: tsOf(i), r: tsOf(i) + 5000 });
          k += await pgs.insertRows(pg, s, rows);
        }
        return k;
      });
      record('backlog', 'pg', { rows: r.out, ms: Math.round(r.ms) });
    }
    if (gd) {
      const r = await timed(async () => {
        const param = {};
        for (const s of machine) {
          const rows = [];
          for (let i = base; i < base + 960; i++) rows.push([new Date(tsOf(i)), 1, s.unit, new Date(tsOf(i) + 5000), 'live']);
          param[gds.nameOf(s)] = rows;
        }
        await gd.multiPut(param);
        return machine.length * 960;
      });
      record('backlog', 'griddb', { rows: r.out, ms: Math.round(r.ms) });
    }
  },

  // D14 needs "export, verify, then drop". Row expiry is driven by the clock, so this
  // checks whether rows past the window disappear on their own, with no export step.
  async expiry(_pg, gd) {
    if (!gd) return;
    const { griddb } = gds;
    const name = 'tr_bench_expiry_probe';
    await gd.dropContainer(name);
    let c;
    try {
      c = await gd.putContainer(new griddb.ContainerInfo({
        name,
        columnInfoList: [['source_timestamp', griddb.Type.TIMESTAMP], ['value', griddb.Type.DOUBLE]],
        type: griddb.ContainerType.TIME_SERIES,
        rowKey: true,
        expiration: new griddb.ExpirationInfo(90, griddb.TimeUnit.DAY, 8),
      }), false);
    } catch (e) {
      // GridDB 5.x CE refuses this outright (1007 CM_NOT_SUPPORTED). That is a result,
      // not a harness failure: it decides how D14's retention can be done at all.
      const msg = typeof e.getErrorStackSize === 'function' ? `${e.getErrorCode(0)} ${e.getMessage(0)}` : String(e);
      record('expiry', 'griddb', { supported: false, error: msg });
      return;
    }
    const now = Date.now();
    const days = [1, 30, 89, 91, 120, 200];
    await c.multiPut(days.map((d) => [new Date(now - d * 86400 * 1000), d]));
    const rs = await c.query('select *').fetch();
    const visible = [];
    while (rs.hasNext()) visible.push(rs.next()[1]);
    record('expiry', 'griddb', { insertedDaysAgo: days, visibleDaysAgo: visible.sort((a, b) => a - b) });
    await gd.dropContainer(name);
  },
};

const step = process.argv[2];
if (!steps[step]) { console.error(`usage: node bench.js <${Object.keys(steps).join('|')}>`); process.exit(2); }
withStores(steps[step]).catch((e) => {
  if (e && typeof e.getErrorStackSize === 'function') {
    for (let i = 0; i < e.getErrorStackSize(); i++) console.error(e.getErrorCode(i), e.getMessage(i));
  } else console.error(e);
  process.exit(1);
});
