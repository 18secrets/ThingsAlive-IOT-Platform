import 'reflect-metadata';
import { DataSource } from 'typeorm';
import { dataSourceOptions } from '../src/database/data-source';
import { runTenantSpanning } from '../src/scope/tenant-session';
import { telemetry } from '../src/telemetry/store/telemetry-store.factory';

// Read from the environment only. A literal here is a live credential in a public
// repository, which is exactly how this line leaked once (2026-10-22).
const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  console.error('DATABASE_URL is not set. Run with: DATABASE_URL=... GRIDDB_...=... npx ts-node scripts/seed-ex05-baseline.ts');
  process.exit(1);
}
const TENANT_ID = 'demo-construction';
const IMEI = '358000000000500';

function local(t: number) {
  const d = new Date(t);
  const utc = d.getTime() + d.getTimezoneOffset() * 60000;
  const ist = new Date(utc + 3600000 * 5.5);
  return { hour: ist.getHours(), dow: ist.getDay() };
}

function running(_t: number) {
  return true; // 24/7 continuous operation
}

function prng(seed: number) {
  let s = seed % 2147483647;
  if (s <= 0) s += 2147483646;
  return () => {
    s = (s * 16807) % 2147483647;
    return (s - 1) / 2147483646;
  };
}

function demoValue(signal: string, t: number, _now: number, noise: () => number) {
  const on = running(t);
  const { hour } = local(t);
  const n = (scale: number) => (noise() - 0.5) * 2 * scale;
  const cycle = Math.sin((2 * Math.PI * (hour - 8)) / 10);
  switch (signal) {
    case 'engine_running_status': return 1;
    case 'engine_load': return Math.min(100, Math.max(5, 58 + 12 * cycle + n(4)));
    case 'engine_oil_pressure': return 390 + 15 * cycle + n(6);
    case 'hydraulic_oil_temperature': return 62 + 5 * cycle + n(1.5);
    case 'fuel_level': return Math.min(98, Math.max(5, 55 + 30 * Math.sin((2 * Math.PI * t) / (3.2 * 86400000)) + n(0.8)));
    case 'engine_coolant_temperature': return 84 + 3 * cycle + n(1.2);
    case 'fuel_consumption': return 12.4 + n(1.5);
    default: return 50;
  }
}

const SIGNALS = [
  { signal: 'engine_running_status', unit: 'state' },
  { signal: 'engine_coolant_temperature', unit: 'degC' },
  { signal: 'engine_oil_pressure', unit: 'kPa' },
  { signal: 'hydraulic_oil_temperature', unit: 'degC' },
  { signal: 'fuel_level', unit: '%' },
  { signal: 'engine_load', unit: '%' },
  { signal: 'fuel_consumption', unit: 'L/h' },
];

async function run() {
  // Readings go to GridDB through the store (D65), which needs a TypeORM handle for the
  // catalog and its locks, and the GRIDDB_* variables of the environment it writes to.
  const ds = new DataSource(dataSourceOptions(process.env, { appRole: null }));
  await ds.initialize();
  console.log('Connected to DB as its owner.');

  const now = Date.now();
  const DAY_MS = 86_400_000;
  const STEP_MS = 600_000; // 10 minutes
  const start = now - 40 * DAY_MS;
  const end = now - 1800_000;

  const times: number[] = [];
  for (let t = start; t <= end; t += STEP_MS) times.push(t);
  const dates = times.map((t) => new Date(t));
  console.log(`Generating ${times.length} ticks across 40 days for EX-05...`);

  for (const [index, s] of SIGNALS.entries()) {
    const noise = prng(505 + index * 17);
    const values = times.map((t) => demoValue(s.signal, t, now, noise));

    for (let i = 0; i < times.length; i += 1500) {
      const sliceDates = dates.slice(i, i + 1500);
      const sliceValues = values.slice(i, i + 1500);
      // First copy stands, as ON CONFLICT DO NOTHING did: a rerun adds nothing it already wrote.
      await runTenantSpanning(ds, 'seed-ex05-baseline readings', (m) => telemetry.insertReadings(m, sliceDates.map((at, j) => ({
        tenantId: TENANT_ID, imei: IMEI, signal: s.signal, value: sliceValues[j], unit: s.unit,
        at, receivedAt: at, source: 'simulated',
      }))));
    }
    console.log(`Seeded signal: ${s.signal}`);
  }

  // Ensure binding valid_from is 2026-01-01
  await ds.query(`
    UPDATE signal_binding_version
       SET valid_from = '2026-01-01 00:00:00+00', expected_period_seconds = 600
     WHERE tenant_id = $1 AND external_id = 'EX-05' AND status = 'active'
  `, [TENANT_ID]);

  // Ensure shift is 24/7
  await ds.query(`
    UPDATE equipment_shift
       SET start_minute = 0, end_minute = 1440, days = ARRAY[0,1,2,3,4,5,6], scored_through = NOW(), arrivals_through = NOW()
     WHERE tenant_id = $1 AND external_id = 'EX-05'
  `, [TENANT_ID]);

  console.log('EX-05 40-day telemetry seeded successfully.');
  await ds.destroy();
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
