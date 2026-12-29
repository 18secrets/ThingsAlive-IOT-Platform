import { DataSource } from 'typeorm';
import { dataSourceOptions } from '../../database/data-source';
import { runTenantSpanning } from '../../scope/tenant-session';
import {
  BackfillStore, containerName, GridDbTelemetryStore, gridDbConfigFromEnv, isDailySeries, MirrorReading, SeriesBackend, SeriesKey,
} from './griddb-store';
import { GridDbWebApiStore, webApiConfigFromEnv } from './griddb-webapi-store';

const DAY = 86_400_000;
/** Series copied side by side: the time goes on trips to another region, not on work. Each holds a Postgres connection. */
const SIDE_BY_SIDE = 6;
/** A month no larger than this is copied in one piece; a larger one a day at a time. */
const ONE_PIECE = 10_000;

export type CopyStore = SeriesBackend & Pick<BackfillStore, 'count' | 'write'>;

export interface CopyOptions {
  /** Look inside a month whose counts agree if it took a reading after this: a revision changes no count. */
  arrivedAfter?: Date;
  log?: (line: string) => void;
}

export interface CopyResult {
  months: number;
  alreadyThere: number;
  copied: number;
  /** Months whose counts still differ after copying, or that failed, each with why. */
  problems: string[];
}

/**
 * Copies every reading the catalog lists from one GridDB to another (D69): to Cloud before
 * it is switched on, and back before it is given up.
 *
 * Safe beside live writers and safe to repeat. Each piece of each series is copied under the
 * container lock every writer takes, and a reading is written only where the target has
 * none or holds one that arrived earlier. So a run after the switch cannot put an old value
 * back over a new one, whichever store the writers are using by then.
 *
 * It never removes anything, and does not touch the catalog: both stores answer to the same
 * one, which is why the switch is a variable and not a migration.
 */
export async function copyReadings(ds: DataSource, from: CopyStore, to: CopyStore, opts: CopyOptions = {}): Promise<CopyResult> {
  const log = opts.log ?? (() => undefined);
  const series: { tenant_id: string; imei: string; signal: string; month: string; last_received_at: Date | null }[] =
    await runTenantSpanning(ds, 'griddb copy: catalog', (m) => m.query(
      `SELECT tenant_id, imei, signal, to_char("month", 'YYYY-MM-DD') AS month, last_received_at
         FROM telemetry_series_month ORDER BY "month" DESC, tenant_id, imei, signal`,
    ));
  const result: CopyResult = { months: series.length, alreadyThere: 0, copied: 0, problems: [] };
  let done = 0;
  const copyOne = async (s: (typeof series)[number]): Promise<void> => {
    const key: SeriesKey = { tenantId: s.tenant_id, imei: s.imei, signal: s.signal };
    const month = new Date(`${s.month}T00:00:00Z`);
    const end = new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth() + 1, 1));
    const counts = async () => [await from.count(key, month, end), await to.count(key, month, end)];
    const revised = !!opts.arrivedAfter && !!s.last_received_at && new Date(s.last_received_at) > opts.arrivedAfter;
    try {
      const [source, target] = await counts();
      if (target >= source && !revised) {
        result.alreadyThere++;
        return;
      }
      const piece = isDailySeries(s.signal) || source > ONE_PIECE ? DAY : end.getTime() - month.getTime();
      for (let t = month.getTime(); t < end.getTime(); t += piece) {
        // Awaited before it is added: `copied += await` would lose what another series added meanwhile.
        const n = await copyPiece(ds, from, to, key, month, new Date(t), new Date(t + piece - 1));
        result.copied += n;
      }
      // More in the target is not a fault: it is what writers added since the switch.
      const [was, is] = await counts();
      if (is < was) result.problems.push(`${s.tenant_id} ${s.imei} ${s.signal} ${s.month}: ${is} of ${was}`);
    } catch (err) {
      result.problems.push(`${s.tenant_id} ${s.imei} ${s.signal} ${s.month}: ${(err as Error).message}`);
    }
    if (++done % 100 === 0) log(`${done} of ${series.length} series-months, ${result.copied} readings copied, ${result.problems.length} problem(s)`);
  };
  const left = series[Symbol.iterator]();
  await Promise.all(Array.from({ length: SIDE_BY_SIDE }, async () => { for (const s of left) await copyOne(s); }));
  result.problems.sort();
  return result;
}

/** One piece under one lock, small enough that a live writer waits a moment and not a minute. */
async function copyPiece(
  ds: DataSource, from: CopyStore, to: CopyStore, key: SeriesKey, month: Date, first: Date, last: Date,
): Promise<number> {
  const container = containerName({ ...key, sourceTimestamp: isDailySeries(key.signal) ? first : month });
  return runTenantSpanning(ds, 'griddb copy: a piece', async (m) => {
    await m.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`griddb-container:${container}`]);
    const rows = await from.window(key, month, first, last);
    if (!rows.length) return 0;
    const held = new Map((await to.window(key, month, first, last)).map((r) => [r.at.getTime(), r.receivedAt.getTime()]));
    const wanted: MirrorReading[] = rows
      .filter((r) => !(held.get(r.at.getTime())! >= r.receivedAt.getTime()))
      .map((r) => ({ ...key, value: r.value, unit: r.unit, sourceTimestamp: r.at, receivedAt: r.receivedAt, source: r.source }));
    if (wanted.length) await to.write(wanted);
    return wanted.length;
  });
}

async function main(): Promise<void> {
  const [direction, arrivedAfter] = process.argv.slice(2);
  if (direction !== 'to-cloud' && direction !== 'from-cloud') {
    throw new Error('usage: node dist/telemetry/griddb/griddb-copy.js to-cloud|from-cloud [arrived-after ISO time]');
  }
  const after = arrivedAfter ? new Date(arrivedAfter) : undefined;
  if (after && Number.isNaN(after.getTime())) throw new Error(`"${arrivedAfter}" is not a time`);
  const native = gridDbConfigFromEnv();
  const cloud = webApiConfigFromEnv();
  if (!native || !cloud) throw new Error(`${native ? 'GRIDDB_CLOUD_*' : 'GRIDDB_*'} is not fully set; a copy needs both`);
  const [a, b] = [new GridDbTelemetryStore(native), new GridDbWebApiStore(cloud)];
  const ds = await new DataSource(dataSourceOptions(process.env as never)).initialize();
  try {
    // eslint-disable-next-line no-console
    const log = (line: string) => console.log(line);
    const r = await copyReadings(ds, direction === 'to-cloud' ? a : b, direction === 'to-cloud' ? b : a, { arrivedAfter: after, log });
    log(`${direction}: ${r.months} series-months, ${r.alreadyThere} already there, ${r.copied} readings copied, ${r.problems.length} problem(s)`);
    for (const p of r.problems) log(`  ${p}`);
    if (r.problems.length) process.exitCode = 1;
  } finally {
    await ds.destroy();
  }
}

if (require.main === module) {
  main().catch((err) => {
    // eslint-disable-next-line no-console
    console.error((err as Error).message);
    process.exit(1);
  });
}
