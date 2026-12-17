import { Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { runTenantSpanning, withTenantId } from '../../scope/tenant-session';
import { telemetry } from '../store/telemetry-store.factory';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Each read runs this many times; the first pays for the connection, so the median is the number to quote. */
export const TIMING_RUNS = 5;

export interface ReadTiming {
  read: string;
  rows: number;
  ms: { min: number; median: number; max: number };
}

export interface TimingReport {
  at: string;
  series: { tenantId: string; imei: string; signals: number } | null;
  timings: ReadTiming[];
}

/**
 * How fast GridDB answers the reads the platform makes most (D65's open question).
 *
 * The x86 timing run D65 asked for was waived on 2 Dec, so nobody has measured GridDB
 * serving real traffic. This times the store's own reads, through a tenant session as a
 * dashboard's would run, against the device with the most series this month: the worst
 * case a page meets today, not a synthetic one. It reads and never writes.
 */
@Injectable()
export class GriddbTimingService {
  private readonly logger = new Logger(GriddbTimingService.name);

  constructor(private readonly ds: DataSource) {}

  async measure(now = new Date()): Promise<TimingReport> {
    const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString().slice(0, 10);
    // Minute series only: the reads timed here are the dashboards', and a month of a
    // per-second series (D66) is past what GridDB returns to one query.
    const [busiest] = await runTenantSpanning(this.ds, 'griddb timing: busiest device', (m) => m.query(
      `SELECT tenant_id, imei, array_agg(signal ORDER BY signal) AS signals FROM telemetry_series_month
        WHERE month = $1::date AND right(signal, 3) <> '_1s'
        GROUP BY tenant_id, imei ORDER BY count(*) DESC, tenant_id, imei LIMIT 1`,
      [month],
    )) as { tenant_id: string; imei: string; signals: string[] }[];
    if (!busiest) return { at: now.toISOString(), series: null, timings: [] };

    const { tenant_id: tenantId, imei, signals } = busiest;
    const one = [signals[0]];
    const reads: [string, () => Promise<number>][] = [
      ['read: every signal, last 24 h', async () => count(await this.as(tenantId, (m) =>
        telemetry.read(m, tenantId, [imei], signals, new Date(now.getTime() - DAY), now)))],
      ['read: one signal, last 30 days', async () => count(await this.as(tenantId, (m) =>
        telemetry.read(m, tenantId, [imei], one, new Date(now.getTime() - 30 * DAY), now)))],
      ['readBucketed: every signal, hourly, last 7 days', async () => count(await this.as(tenantId, (m) =>
        telemetry.readBucketed(m, tenantId, [imei], signals, 3600, new Date(now.getTime() - 7 * DAY), now)))],
      ['latestPerSignal: every signal', async () => (await this.as(tenantId, (m) =>
        telemetry.latestPerSignal(m, tenantId, [imei], signals))).size],
      ['latestPerDeviceSignal: since 24 h ago', async () => (await this.as(tenantId, (m) =>
        telemetry.latestPerDeviceSignal<unknown>(m, tenantId, [imei], new Date(now.getTime() - DAY)))).length],
    ];

    const timings: ReadTiming[] = [];
    for (const [read, run] of reads) {
      const ms: number[] = [];
      let rows = 0;
      for (let i = 0; i < TIMING_RUNS; i += 1) {
        const started = process.hrtime.bigint();
        rows = await run();
        ms.push(Number(process.hrtime.bigint() - started) / 1e6);
      }
      ms.sort((a, b) => a - b);
      timings.push({ read, rows, ms: { min: round(ms[0]), median: round(ms[Math.floor(ms.length / 2)]), max: round(ms[ms.length - 1]) } });
    }
    return { at: now.toISOString(), series: { tenantId, imei, signals: signals.length }, timings };
  }

  /** Measures and logs one line, for the scheduler: its logs are readable where the API is not. */
  async log(now = new Date()): Promise<void> {
    try {
      this.logger.log(`GridDB read timings: ${JSON.stringify(await this.measure(now))}`);
    } catch (err) {
      this.logger.warn(`GridDB read timings failed: ${(err as Error).message}`);
    }
  }

  private as<R>(tenantId: string, fn: Parameters<typeof withTenantId<R>>[2]): Promise<R> {
    return withTenantId(this.ds, tenantId, fn);
  }
}

function count(by: Map<string, unknown[]>): number {
  let n = 0;
  for (const list of by.values()) n += list.length;
  return n;
}

const round = (ms: number) => Math.round(ms * 10) / 10;
