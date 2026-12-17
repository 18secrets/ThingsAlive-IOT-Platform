import { DataSource, EntityManager } from 'typeorm';
import { RequestScope } from '../../auth/types/request-scope';
import { withTenantId } from '../../scope/tenant-session';
import type { Reading } from './telemetry-store';
import { BucketAggregate, MachineRef, Queryable, TelemetrySegment } from './telemetry-store';
import { telemetryStore } from './telemetry-store.factory';

/**
 * D67: a telemetry read that waits on GridDB without holding a database connection.
 *
 * Every read the store answers is a catalog lookup in Postgres (`telemetry_series_month`,
 * bindings) followed by window reads in GridDB. Through a caller's transaction, the
 * connection sat idle in that transaction for every GridDB call; on 17 Dec 2026 those
 * calls hung and the idle sessions took the whole pool, logins included.
 *
 * Here each catalog statement runs in a transaction of its own, opened under the tenant's
 * session and committed at once, so row-level security still decides which series the
 * tenant may see before GridDB is asked anything, and nothing is open while GridDB is
 * read. The store's methods are unchanged: they take anything with a `query`, and this
 * hands them one.
 *
 * The cost is consistency across statements: two catalog lookups in one read may see two
 * snapshots, and so may the caller's own reads made before and after. Readings are
 * appended, not edited, so the worst that does is show a series that has just started
 * one call late. That trade is D67's.
 *
 * Writes are not here, on purpose: a write holds D65's container lock across its GridDB
 * write, and the lock is only as long as the transaction that holds it. So are the two
 * reads that do not belong to one tenant (`anySimulated`) or take an entity manager
 * (`firstReadingAt`): their callers move in later D67 steps.
 */
export interface ScopedTelemetryReader {
  read(imeis: string[], signals: string[], from: Date, to: Date): Promise<Map<string, Reading[]>>;
  latestPerSignal(imeis: string[], signals: string[]): Promise<Map<string, Date>>;
  readBucketed(imeis: string[], signals: string[], bucketSeconds: number, from: Date, to: Date): Promise<Map<string, BucketAggregate[]>>;
  readSegments(segments: TelemetrySegment[], from: Date, to: Date): Promise<Map<string, Reading[]>>;
  latestPerSignalInSegments(segments: TelemetrySegment[], at: Date): Promise<Map<string, Date>>;
  readBucketedSegments(segments: TelemetrySegment[], bucketSeconds: number, from: Date, to: Date): Promise<Map<string, BucketAggregate[]>>;
  readSegmentRows(
    segments: TelemetrySegment[], from: Date, to: Date,
  ): Promise<{ imei: string; signal: string; value: number; unit: string | null; at: Date }[]>;
  latestPerDeviceSignal<T>(imeis: string[], since: Date): Promise<T[]>;
  latestPositions<T>(imeis: string[], since: Date, until: Date): Promise<T[]>;
  latestValuePerSignal<T>(imeis: string[], signals: string[]): Promise<T[]>;
  latestPerBoundRole<T>(machines: MachineRef[], at: Date, roles: string[]): Promise<T[]>;
  latestBoundSignalPerMachine<T>(signal: string): Promise<T[]>;
  baselineAggregates<T>(
    imeis: string[], from: Date, to: Date, machine: MachineRef, periods: { start: Date; end: Date }[] | null,
  ): Promise<T[]>;
  influenceWindow<T>(imeis: string[], signals: string[], from: Date, to: Date, cap: number): Promise<T[]>;
  bucketsBackFrom<T>(imeis: string[], signal: string, from: Date, to: Date, bucketSeconds: number): Promise<T[]>;
  boundWindow<T>(machine: MachineRef, from: Date, to: Date, cap: number): Promise<T[]>;
  boundSince<T>(machine: MachineRef, since: Date, cap: number): Promise<T[]>;
  boundLateArrivals<T>(machine: MachineRef, since: Date, upTo: Date): Promise<T[]>;
  deviceWindow<T>(imei: string, since: Date, until: Date): Promise<T[]>;
  startsInHourBefore<T>(imei: string, minutes: Date[]): Promise<T[]>;
  countStored(imeis: string[], signals: string[], at: string[]): Promise<number>;
  twinEngineLoadTargets<T>(now: Date): Promise<T[]>;
  newestReadingAt(imei: string, opts?: { signals?: string[]; exceptSignals?: string[]; notAfter?: Date }): Promise<Date | null>;
}

/** The reader for a request: the tenant comes from its scope, never from an argument. */
export function scopedTelemetry(ds: DataSource, scope: RequestScope): ScopedTelemetryReader {
  return scopedTelemetryFor(ds, scope.tenantId);
}

/** The same reader for work with a tenant but no request behind it, as `withTenantId` is to `withTenantSession`. */
export function scopedTelemetryFor(ds: DataSource, tenantId: string): ScopedTelemetryReader {
  return readerOver({ query: (sql, parameters) => withTenantId(ds, tenantId, (m) => m.query(sql, parameters)) }, tenantId);
}

/**
 * The same methods through a transaction the caller already holds: the old way, which
 * keeps that transaction open while GridDB answers. For code that is shared with callers
 * D67 has not reached yet, so one function can serve both until they have all moved.
 */
export function telemetryWithin(m: Queryable, tenantId: string): ScopedTelemetryReader {
  return readerOver(m, tenantId);
}

/**
 * What a reader of one tenant's data needs: a way to run database work, and telemetry.
 * `tenantReads` gives each `run` a short transaction of its own and reads telemetry with
 * none open (D67); `withinTransaction` runs everything in a transaction the caller holds,
 * for callers that have not moved yet. Code that takes this works with either, which is
 * how a function shared across D67's steps moves once rather than once per caller.
 */
export interface TenantReads {
  run<R>(fn: (m: EntityManager) => Promise<R>): Promise<R>;
  telemetry: ScopedTelemetryReader;
}

export function tenantReads(ds: DataSource, tenantId: string): TenantReads {
  return { run: (fn) => withTenantId(ds, tenantId, fn), telemetry: scopedTelemetryFor(ds, tenantId) };
}

export function withinTransaction(m: EntityManager, tenantId: string): TenantReads {
  return { run: (fn) => fn(m), telemetry: telemetryWithin(m, tenantId) };
}

function readerOver(q: Queryable, tenantId: string): ScopedTelemetryReader {
  // The store is resolved at each call, as the `telemetry` proxy does, so a spec that
  // chooses its backend after this module loads is still testing the backend it chose.
  const s = () => telemetryStore();
  return {
    read: (imeis, signals, from, to) => s().read(q, tenantId, imeis, signals, from, to),
    latestPerSignal: (imeis, signals) => s().latestPerSignal(q, tenantId, imeis, signals),
    readBucketed: (imeis, signals, bucketSeconds, from, to) => s().readBucketed(q, tenantId, imeis, signals, bucketSeconds, from, to),
    readSegments: (segments, from, to) => s().readSegments(q, tenantId, segments, from, to),
    latestPerSignalInSegments: (segments, at) => s().latestPerSignalInSegments(q, tenantId, segments, at),
    readBucketedSegments: (segments, bucketSeconds, from, to) => s().readBucketedSegments(q, tenantId, segments, bucketSeconds, from, to),
    readSegmentRows: (segments, from, to) => s().readSegmentRows(q, tenantId, segments, from, to),
    latestPerDeviceSignal: <T>(imeis: string[], since: Date) => s().latestPerDeviceSignal<T>(q, tenantId, imeis, since),
    latestPositions: <T>(imeis: string[], since: Date, until: Date) => s().latestPositions<T>(q, tenantId, imeis, since, until),
    latestValuePerSignal: <T>(imeis: string[], signals: string[]) => s().latestValuePerSignal<T>(q, tenantId, imeis, signals),
    latestPerBoundRole: <T>(machines: MachineRef[], at: Date, roles: string[]) => s().latestPerBoundRole<T>(q, tenantId, machines, at, roles),
    latestBoundSignalPerMachine: <T>(signal: string) => s().latestBoundSignalPerMachine<T>(q, tenantId, signal),
    baselineAggregates: <T>(imeis: string[], from: Date, to: Date, machine: MachineRef, periods: { start: Date; end: Date }[] | null) =>
      s().baselineAggregates<T>(q, tenantId, imeis, from, to, machine, periods),
    influenceWindow: <T>(imeis: string[], signals: string[], from: Date, to: Date, cap: number) =>
      s().influenceWindow<T>(q, tenantId, imeis, signals, from, to, cap),
    bucketsBackFrom: <T>(imeis: string[], signal: string, from: Date, to: Date, bucketSeconds: number) =>
      s().bucketsBackFrom<T>(q, tenantId, imeis, signal, from, to, bucketSeconds),
    boundWindow: <T>(machine: MachineRef, from: Date, to: Date, cap: number) => s().boundWindow<T>(q, tenantId, machine, from, to, cap),
    boundSince: <T>(machine: MachineRef, since: Date, cap: number) => s().boundSince<T>(q, tenantId, machine, since, cap),
    boundLateArrivals: <T>(machine: MachineRef, since: Date, upTo: Date) => s().boundLateArrivals<T>(q, tenantId, machine, since, upTo),
    deviceWindow: <T>(imei: string, since: Date, until: Date) => s().deviceWindow<T>(q, tenantId, imei, since, until),
    startsInHourBefore: <T>(imei: string, minutes: Date[]) => s().startsInHourBefore<T>(q, tenantId, imei, minutes),
    countStored: (imeis, signals, at) => s().countStored(q, tenantId, imeis, signals, at),
    twinEngineLoadTargets: <T>(now: Date) => s().twinEngineLoadTargets<T>(q, tenantId, now),
    newestReadingAt: (imei, opts) => s().newestReadingAt(q, tenantId, imei, opts),
  };
}
