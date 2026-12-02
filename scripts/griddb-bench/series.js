'use strict';
// One deterministic data set, generated identically for both stores, so a size or read
// difference is the store's and never the data's. Values come from a seeded function of
// (series, step) rather than Math.random(), so a rerun loads the same numbers.

const cfg = {
  assets: +(process.env.ASSETS || 17),
  signals: +(process.env.SIGNALS || 10),
  days: +(process.env.DAYS || 90),
  stepS: +(process.env.STEP_S || 30),
  // A fixed start, not "now": partitions and expiry windows must line up across runs.
  start: Date.parse(process.env.START || '2026-08-01T00:00:00Z'),
  tenant: 'bench-tenant',
};
cfg.perSeries = (cfg.days * 86400) / cfg.stepS;
cfg.end = cfg.start + cfg.days * 86400 * 1000;

const SIGNAL_NAMES = ['vib_x', 'vib_y', 'vib_z', 'temp_bearing', 'temp_winding',
  'current_r', 'current_y', 'current_b', 'voltage', 'rpm', 'pressure', 'flow'];
const UNITS = ['mm/s', 'mm/s', 'mm/s', 'degC', 'degC', 'A', 'A', 'A', 'V', 'rpm', 'bar', 'm3/h'];

function series() {
  const out = [];
  for (let a = 0; a < cfg.assets; a++) {
    // 15 digits, like a real IMEI, so text widths in Postgres match production.
    const imei = String(860000000000000 + a);
    for (let s = 0; s < cfg.signals; s++) {
      out.push({ idx: out.length, imei, signal: SIGNAL_NAMES[s % 12], unit: UNITS[s % 12] });
    }
  }
  return out;
}

function value(seriesIdx, step) {
  const x = Math.sin(step / 120 + seriesIdx) * 10 + 50;
  // Cheap integer hash for noise; deterministic across runs and machines.
  let h = (seriesIdx * 2654435761 + step * 40503) >>> 0;
  h = (h ^ (h >>> 13)) >>> 0;
  return Math.round((x + (h % 1000) / 500) * 1000) / 1000;
}

// Yields [stepFrom, stepTo) chunks so loaders can batch without holding 260k rows.
function* chunks(batch) {
  for (let from = 0; from < cfg.perSeries; from += batch) {
    yield [from, Math.min(from + batch, cfg.perSeries)];
  }
}

const tsOf = (step) => cfg.start + step * cfg.stepS * 1000;

module.exports = { cfg, series, value, chunks, tsOf };
