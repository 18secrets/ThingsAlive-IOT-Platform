import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const SRC = join(__dirname, '..', 'src');

/**
 * Postgres holds no raw readings (D65, amended 8 Dec): `TelemetryOffPostgres1767500000000`
 * dropped the table, the function that built its partitions and the mirror's queue.
 *
 * Code that still names one of them compiles, and fails only when it runs: a query
 * string is not type-checked. So the absence is checked here, in a diff, rather than
 * found by the first request that reaches the line. The migrations are the one place
 * allowed to name them, because a committed migration is history and is never edited.
 *
 * Deliberately crude, like the legacy boundary in `wiring.spec.ts`: a comment that names
 * the table trips it too, and rewording a comment costs less than a missed query.
 */
const ALLOWED: { path: string; why: string }[] = [
  { path: 'database/migrations/', why: 'the schema; a committed migration is never edited' },
];

const NAMES_A_DROPPED_OBJECT = /telemetry_reading|ensure_telemetry_partition|griddb_mirror_queue/;

const readFiles = (dir: string): { path: string; body: string }[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = join(dir, e.name);
    if (e.isDirectory()) return readFiles(full);
    return e.name.endsWith('.ts') ? [{ path: full, body: readFileSync(full, 'utf8') }] : [];
  });

const allowed = (rel: string) => ALLOWED.some((a) => rel.split(sep).join('/').startsWith(a.path));

/** The files that name a dropped object, from a list of `{ path relative to src, body }`. */
const offenders = (files: { rel: string; body: string }[]) =>
  files.filter((f) => !allowed(f.rel) && NAMES_A_DROPPED_OBJECT.test(f.body)).map((f) => f.rel);

describe('the telemetry store boundary', () => {
  it('nothing outside the migrations names the readings table, its partition function or the mirror queue', () => {
    const files = readFiles(SRC).map((f) => ({ rel: relative(SRC, f.path), body: f.body }));
    expect(offenders(files)).toEqual([]);
  });

  it('catches each dropped name, even inside src/telemetry, and lets a migration name them', () => {
    // The check is attempted, not assumed: a scanner that matched nothing would pass the
    // test above forever. The store's own folder is no longer exempt; it was the last
    // place that read the table, and the last place one would creep back.
    expect(offenders([
      { rel: 'page/rogue.ts', body: 'await m.query(`SELECT value FROM "telemetry_reading"`);' },
      { rel: 'telemetry/store/rogue.ts', body: "await m.query(`SELECT ensure_telemetry_partition('2026-12-01')`);" },
      { rel: 'telemetry/griddb/rogue.ts', body: 'DELETE FROM griddb_mirror_queue WHERE id = $1' },
      { rel: 'database/migrations/1767500000000-TelemetryOffPostgres.ts', body: 'DROP TABLE "telemetry_reading"' },
    ])).toEqual(['page/rogue.ts', 'telemetry/store/rogue.ts', 'telemetry/griddb/rogue.ts']);
  });
});
