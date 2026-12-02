import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const SRC = join(__dirname, '..', 'src');

/**
 * Raw readings are reached only through the telemetry store (D65, task QGDB2).
 *
 * The readings are moving to GridDB, which has no SQL join, no RLS and no table called
 * `telemetry_reading`. A reader that names the table works today and breaks the day reads
 * flip, silently if its test fixtures still write to Postgres. So the boundary is checked
 * here, in a diff, rather than discovered at the flip.
 *
 * Deliberately crude, like the legacy boundary in `wiring.spec.ts`: a comment that names
 * the table trips it too, and rewording a comment costs less than a missed reader.
 */
const ALLOWED: { path: string; why: string }[] = [
  { path: 'telemetry/', why: 'the store itself, its ingest, partitions, archive and mirror' },
  { path: 'database/migrations/', why: 'the schema; a committed migration is never edited' },
  { path: 'database/seeds/', why: 'demo and test data, written before any store exists to ask' },
  { path: 'database/data-source.ts', why: 'registers the entity with TypeORM' },
];

const NAMES_THE_TABLE = /telemetry_reading|telemetry-reading\.entity/;

const readFiles = (dir: string): { path: string; body: string }[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = join(dir, e.name);
    if (e.isDirectory()) return readFiles(full);
    return e.name.endsWith('.ts') ? [{ path: full, body: readFileSync(full, 'utf8') }] : [];
  });

const allowed = (rel: string) => ALLOWED.some((a) => rel.split(sep).join('/').startsWith(a.path));

/** The files that break the boundary, from a list of `{ path relative to src, body }`. */
const offenders = (files: { rel: string; body: string }[]) =>
  files.filter((f) => !allowed(f.rel) && NAMES_THE_TABLE.test(f.body)).map((f) => f.rel);

describe('the telemetry store boundary', () => {
  it('nothing outside the store names the readings table or imports its entity', () => {
    const files = readFiles(SRC).map((f) => ({ rel: relative(SRC, f.path), body: f.body }));
    expect(offenders(files)).toEqual([]);
  });

  it('catches a reader that names the table, and one that imports the entity', () => {
    // The check is attempted, not assumed: a scanner that matched nothing would pass the
    // test above forever.
    expect(offenders([
      { rel: 'page/rogue.ts', body: 'await m.query(`SELECT value FROM "telemetry_reading"`);' },
      { rel: 'kpi/rogue.ts', body: "import { TelemetryReading } from '../telemetry/telemetry-reading.entity';" },
      { rel: 'telemetry/store/postgres-telemetry-store.ts', body: 'FROM "telemetry_reading"' },
    ])).toEqual(['page/rogue.ts', 'kpi/rogue.ts']);
  });
});
