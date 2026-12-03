import { Logger } from '@nestjs/common';
import { TelemetryStore } from './telemetry-store';

export interface ComparisonTally {
  same: number;
  differ: number;
  failed: number;
  /** Entirely inside the last SETTLE_MS: GridDB may not have it yet, so not compared. */
  unsettled: number;
}

/**
 * How far behind Postgres GridDB may be and still be right: the mirror moves readings
 * every 15 s, in batches. A read whose window reaches into the last two minutes is
 * compared over the part before them, asked again of both stores; one that lies wholly
 * inside them is not compared at all. Without this every live window would "differ" by
 * the readings still in the queue, and a clean shift could never happen.
 */
export const SETTLE_MS = 2 * 60_000;

/**
 * Where each compared method takes its window: argument indexes, counting the session as
 * 0. A method missing here has no upper bound (`latestPerSignal`, `boundSince`, ...);
 * it is compared only when Postgres's answer is itself settled, holding no moment
 * inside the last SETTLE_MS.
 */
const WINDOW_ARGS: Record<string, { from?: number; to: number }> = {
  read: { from: 4, to: 5 },
  readBucketed: { from: 5, to: 6 },
  readSegments: { from: 3, to: 4 },
  readBucketedSegments: { from: 4, to: 5 },
  readSegmentRows: { from: 3, to: 4 },
  latestPerSignalInSegments: { to: 3 },
  latestPositions: { from: 3, to: 4 },
  latestPerBoundRole: { to: 3 },
  baselineAggregates: { from: 3, to: 4 },
  influenceWindow: { from: 4, to: 5 },
  bucketsBackFrom: { from: 4, to: 5 },
  boundWindow: { from: 3, to: 4 },
  // By arrival time, which is what the mirror lags by.
  boundLateArrivals: { from: 3, to: 4 },
  deviceWindow: { from: 3, to: 4 },
  anySimulated: { from: 2, to: 3 },
  // A live question about the last two minutes: asked again, of both, as of the horizon.
  twinEngineLoadTargets: { to: 2 },
};

/** GridDB is given this long to answer before the comparison counts it as failed. */
export const COMPARE_TIMEOUT_MS = 5_000;
/** Each method logs at most this many differences, so a systematic one cannot flood the log. */
const LOGGED_PER_METHOD = 20;

/**
 * D65's comparison cycle (QGDB4): Postgres answers every read, as before, and the same
 * read is asked of GridDB and compared. The caller always gets Postgres's answer, so a
 * GridDB that is wrong, slow or down changes nothing anyone sees; it only shows up here.
 *
 * GridDB is asked after Postgres has answered and inside the same call, not in the
 * background: the caller's session is the one the GridDB store reads the series catalog
 * through, and it is gone once the call returns. That costs a compare-mode read GridDB's
 * time on top, which is why this mode is for the one shift D65 asks for, not to stay on.
 *
 * Only methods the GridDB store answers itself are compared; its pass-throughs would
 * compare Postgres with Postgres and prove nothing.
 */
export class ComparingTelemetryStore {
  private readonly logger = new Logger('TelemetryStoreComparison');
  readonly tally = new Map<string, ComparisonTally>();

  constructor(
    private readonly primary: TelemetryStore,
    private readonly candidate: TelemetryStore,
    private readonly compared: readonly string[],
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** The port, with the compared methods wrapped. */
  asStore(): TelemetryStore {
    return new Proxy(this.primary, {
      get: (target, prop, receiver) => {
        const value = Reflect.get(target, prop, receiver);
        if (typeof value !== 'function') return value;
        if (typeof prop !== 'string' || !this.compared.includes(prop)) return value.bind(target);
        return async (...args: unknown[]) => {
          const want = await value.apply(target, args);
          await this.compare(prop, args, want);
          return want;
        };
      },
    });
  }

  async compare(method: string, args: unknown[], answered: unknown): Promise<void> {
    const t = this.tally.get(method) ?? { same: 0, differ: 0, failed: 0, unsettled: 0 };
    this.tally.set(method, t);
    const horizon = new Date(this.now().getTime() - SETTLE_MS);
    const settled = settle(method, args, horizon);
    // countStored answers a number; the moments it is about are the keys it was asked.
    const about = method === 'countStored' ? (args[4] as string[]).map((t) => new Date(t)) : answered;
    if (!settled || (!WINDOW_ARGS[method] && holdsAfter(about, horizon))) {
      t.unsettled++;
      return;
    }
    let want = answered;
    let got: unknown;
    try {
      // The caller's answer is reused when its window was already settled; otherwise
      // Postgres is asked again over the settled part, so both stores answer one question.
      if (settled !== args) want = await (this.primary as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[method].apply(this.primary, settled);
      const fn = (this.candidate as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[method];
      got = await Promise.race([
        fn.apply(this.candidate, settled),
        new Promise((_, reject) => setTimeout(() => reject(new Error(`no answer in ${COMPARE_TIMEOUT_MS} ms`)), COMPARE_TIMEOUT_MS).unref?.()),
      ]);
    } catch (err) {
      t.failed++;
      if (t.failed <= LOGGED_PER_METHOD) this.logger.warn(`${method} ${describe(args)}: GridDB failed: ${(err as Error).message}`);
      return;
    }
    const difference = firstDifference(canonical(trimTiedEdge(method, settled, want)), canonical(trimTiedEdge(method, settled, got)));
    if (difference === null) { t.same++; return; }
    t.differ++;
    if (t.differ <= LOGGED_PER_METHOD) this.logger.warn(`${method} ${describe(args)}: differs at ${difference}`);
  }

  summary(): string {
    return [...this.tally.entries()].sort()
      .map(([m, t]) => `${m}: ${t.same} same, ${t.differ} differ, ${t.failed} failed, ${t.unsettled} too recent`)
      .join('; ') || 'nothing compared yet';
  }
}

/**
 * The arguments with the window cut at `horizon`, the same array when nothing needed
 * cutting, or null when the whole window is after it.
 */
function settle(method: string, args: unknown[], horizon: Date): unknown[] | null {
  const w = WINDOW_ARGS[method];
  if (!w) return args;
  const to = args[w.to] as Date;
  if (w.from !== undefined && (args[w.from] as Date) > horizon) return null;
  if (to <= horizon) return args;
  const out = [...args];
  out[w.to] = horizon;
  return out;
}

/** The capped reads: which argument is the cap, and which column the rows are ordered by. */
const CAPPED: Record<string, { cap: number; by: string }> = {
  influenceWindow: { cap: 6, by: 'source_timestamp' },
  boundWindow: { cap: 5, by: 'source_timestamp' },
  boundSince: { cap: 4, by: 'source_timestamp' },
};

/**
 * A capped read that filled its cap, without the rows sharing the last row's moment.
 * Several signals of one logger share an instant, and a LIMIT that falls among them may
 * keep any of them: Postgres promises no order there, so neither store's choice is wrong
 * and comparing it would count a difference in the data that is not one. Everything
 * before that moment is still compared, and so is the length.
 */
export function trimTiedEdge(method: string, args: unknown[], answer: unknown): unknown {
  const c = CAPPED[method];
  if (!c || !Array.isArray(answer) || answer.length === 0 || answer.length < (args[c.cap] as number)) return answer;
  const edge = new Date(answer[answer.length - 1][c.by]).getTime();
  const kept = answer.filter((r) => new Date(r[c.by]).getTime() !== edge);
  return { rows: kept, length: answer.length };
}

/** Whether an answer names any moment after `horizon`, anywhere inside it. */
function holdsAfter(v: unknown, horizon: Date): boolean {
  if (v instanceof Date) return v > horizon;
  if (v instanceof Map) return [...v.values()].some((x) => holdsAfter(x, horizon));
  if (Array.isArray(v)) return v.some((x) => holdsAfter(x, horizon));
  if (v && typeof v === 'object') return Object.values(v).some((x) => holdsAfter(x, horizon));
  return false;
}

/** The arguments that say which read it was; the session itself is left out. */
function describe(args: unknown[]): string {
  return JSON.stringify(args.slice(1), (_, v) => (v instanceof Date ? v.toISOString() : v)).slice(0, 400);
}

/**
 * A comparable form: Maps become sorted entries, Dates their milliseconds, and arrays of
 * rows are sorted, because readings that share a timestamp come back from Postgres in no
 * promised order and the order is not what is being checked.
 */
export function canonical(v: unknown): unknown {
  if (v instanceof Date) return v.getTime();
  if (v instanceof Map) return [...v.entries()].map(([k, x]) => [k, canonical(x)]).sort((a, b) => cmp(a[0], b[0]));
  if (Array.isArray(v)) {
    const items = v.map(canonical);
    return items.every((x) => x !== null && typeof x === 'object' && !Array.isArray(x))
      ? items.sort((a, b) => cmp(JSON.stringify(a), JSON.stringify(b)))
      : items;
  }
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => cmp(a, b)).map(([k, x]) => [k, canonical(x)]));
  }
  return v;
}

const cmp = (a: unknown, b: unknown) => (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0);

/**
 * Null when equal. Numbers are equal within a relative 1e-9: an average summed in
 * another order differs in the last bits, and that is not a difference in the data.
 */
export function firstDifference(a: unknown, b: unknown, path = '$'): string | null {
  if (typeof a === 'number' && typeof b === 'number') {
    return a === b || Math.abs(a - b) <= 1e-9 * Math.max(Math.abs(a), Math.abs(b)) ? null : `${path}: ${a} vs ${b}`;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return `${path}: ${a.length} items vs ${b.length}`;
    for (let i = 0; i < a.length; i++) {
      const d = firstDifference(a[i], b[i], `${path}[${i}]`);
      if (d) return d;
    }
    return null;
  }
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
    for (const k of keys) {
      const d = firstDifference((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], `${path}.${k}`);
      if (d) return d;
    }
    return null;
  }
  return a === b ? null : `${path}: ${JSON.stringify(a)} vs ${JSON.stringify(b)}`;
}
