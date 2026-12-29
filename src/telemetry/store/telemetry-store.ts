import { EntityManager } from 'typeorm';
import type { Reading } from '../../catalog/formula/baseline-operators';

export type { Reading };

export interface BucketAggregate {
  bucket: Date;
  avg: number;
  min: number;
  max: number;
  sum: number;
  count: number;
  first: number;
  last: number;
}

/**
 * One device's tenure on one signal of one machine: the binding's IMEI, over the
 * binding's validity window `[from, to)` (task QFIX-DEVICES). A reading counts for this
 * machine only inside its segment — the device was somewhere else before and after.
 */
export interface TelemetrySegment {
  signal: string;
  imei: string;
  from: Date;
  /** Null: still bound. */
  to: Date | null;
}

/**
 * Whatever runs a statement: a tenant session's `EntityManager`, the `DataSource` a
 * demo writer holds, or a caller's narrower handle. Only `query` is used, so all fit.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Queryable = { query(sql: string, parameters: any[]): Promise<any> };

/** One reading as a writer hands it over: every column, the tenant resolved on the server. */
export interface NewReading {
  tenantId: string;
  imei: string;
  signal: string;
  value: number;
  unit: string | null;
  at: Date;
  receivedAt: Date;
  source: string;
}

/** A machine's bindings, as the bound reads take them. */
export interface MachineRef {
  sourceSystem: string;
  externalId: string;
}

/**
 * Every read and write of raw readings, behind one port (D65, task QGDB2).
 *
 * Nothing outside `src/telemetry` names the readings table; it asks this. Each method
 * takes the caller's session (`m`), so a read still runs inside the tenant session or
 * the tenant-spanning transaction it ran in before, and a server-resolved tenant — never
 * a table, partition or container name.
 *
 * The methods are shaped by what their callers ask, not by a query language: they began
 * as the SQL each caller ran against Postgres. GridDB answers them by reading the series'
 * windows and joining or aggregating in Node, bounded by the same windows, because
 * GridDB cannot join to `signal_binding_version` the way those statements did.
 */
export interface TelemetryStore {
  // ------------------------------------------------- KPI windows (task QCE2)
  read(m: Queryable, tenantId: string, imeis: string[], signals: string[], from: Date, to: Date): Promise<Map<string, Reading[]>>;
  latestPerSignal(m: Queryable, tenantId: string, imeis: string[], signals: string[]): Promise<Map<string, Date>>;
  readBucketed(
    m: Queryable, tenantId: string, imeis: string[], signals: string[], bucketSeconds: number, from: Date, to: Date,
  ): Promise<Map<string, BucketAggregate[]>>;
  readSegments(m: Queryable, tenantId: string, segments: TelemetrySegment[], from: Date, to: Date): Promise<Map<string, Reading[]>>;
  latestPerSignalInSegments(m: Queryable, tenantId: string, segments: TelemetrySegment[], at: Date): Promise<Map<string, Date>>;
  readBucketedSegments(
    m: Queryable, tenantId: string, segments: TelemetrySegment[], bucketSeconds: number, from: Date, to: Date,
  ): Promise<Map<string, BucketAggregate[]>>;
  readSegmentRows(
    m: Queryable, tenantId: string, segments: TelemetrySegment[], from: Date, to: Date,
  ): Promise<{ imei: string; signal: string; value: number; unit: string | null; at: Date }[]>;

  // ------------------------------------------------- newest values
  latestPerDeviceSignal<T>(m: Queryable, tenantId: string, imeis: string[], since: Date): Promise<T[]>;
  latestPositions<T>(m: Queryable, tenantId: string, imeis: string[], since: Date, until: Date): Promise<T[]>;
  latestValuePerSignal<T>(m: Queryable, tenantId: string, imeis: string[], signals: string[]): Promise<T[]>;
  latestPerBoundRole<T>(
    m: Queryable, tenantId: string, machines: MachineRef[], at: Date, roles: string[],
  ): Promise<T[]>;
  latestBoundSignalPerMachine<T>(m: Queryable, tenantId: string, signal: string): Promise<T[]>;
  firstReadingAt(m: EntityManager, tenantId: string, imeis: string[]): Promise<Date | null>;

  // ------------------------------------------------- windows and aggregates
  baselineAggregates<T>(
    m: Queryable, tenantId: string, imeis: string[], from: Date, to: Date, machine: MachineRef,
    periods: { start: Date; end: Date }[] | null,
  ): Promise<T[]>;
  influenceWindow<T>(
    m: Queryable, tenantId: string, imeis: string[], signals: string[], from: Date, to: Date, cap: number,
  ): Promise<T[]>;
  bucketsBackFrom<T>(
    m: Queryable, tenantId: string, imeis: string[], signal: string, from: Date, to: Date, bucketSeconds: number,
  ): Promise<T[]>;
  boundWindow<T>(m: Queryable, tenantId: string, machine: MachineRef, from: Date, to: Date, cap: number): Promise<T[]>;
  boundSince<T>(m: Queryable, tenantId: string, machine: MachineRef, since: Date, cap: number): Promise<T[]>;
  boundLateArrivals<T>(m: Queryable, tenantId: string, machine: MachineRef, since: Date, upTo: Date): Promise<T[]>;
  deviceWindow<T>(m: Queryable, tenantId: string, imei: string, since: Date, until: Date): Promise<T[]>;
  startsInHourBefore<T>(m: Queryable, tenantId: string, imei: string, minutes: Date[]): Promise<T[]>;
  anySimulated(m: Queryable, tenantIds: string[], from: Date, to: Date): Promise<boolean>;
  countStored(m: Queryable, tenantId: string, imeis: string[], signals: string[], at: string[]): Promise<number>;
  twinEngineLoadTargets<T>(m: Queryable, tenantId: string, now: Date): Promise<T[]>;

  /** The newest reading's time for one device, optionally of some signals or none of others, at or before `notAfter`. */
  newestReadingAt(
    m: Queryable, tenantId: string, imei: string, opts?: { signals?: string[]; exceptSignals?: string[]; notAfter?: Date },
  ): Promise<Date | null>;

  // ------------------------------------------------- writes
  // Three rules, as G06 has them. A device's resend: the first copy stands
  // (`insertReadings`, `insertImported`, the twin's). A revision the writer meant: the
  // latest value stands (`upsertMinutes`). A counter: the minute's values add up
  // (`addToMinutes`). The last two keep the stored unit and source and move received_at.

  /**
   * Stores the readings not already held, and returns how many that was. `reproducible` is
   * for a simulator, which draws the same value for the same moment every time: a series
   * whose readings are all newer than the catalog's newest is written without first being
   * read. Never for a device: after a rolled-back write GridDB can hold a reading the
   * catalog does not list, and a device's resend must then find it (D65).
   */
  insertReadings(m: Queryable, rows: NewReading[], opts?: { reproducible?: boolean }): Promise<number>;
  insertImported(
    m: Queryable, tenantId: string, receivedAt: Date, source: string,
    rows: { imeis: string[]; signals: string[]; values: number[]; units: (string | null)[]; at: string[] },
  ): Promise<number>;
  upsertMinutes(m: Queryable, rows: NewReading[]): Promise<void>;
  addToMinutes(m: Queryable, rows: NewReading[]): Promise<void>;
  insertTwinReading(
    m: Queryable, tenantId: string, imei: string, signal: string, value: number, unit: string | null, at: Date,
  ): Promise<void>;
  insertTwinLoad(m: Queryable, tenantId: string, imei: string, signal: string, value: number, at: Date): Promise<void>;
  /**
   * Removes every reading one account holds, and returns how many series-months that was.
   * The demo reset only: deleting an account's Postgres rows no longer deletes its readings.
   */
  removeAccount(m: Queryable, tenantId: string): Promise<number>;
  /** Removes one device's readings before `before`; returns how many. The demo's 'new' machines only. */
  trimBefore(m: Queryable, tenantId: string, imei: string, before: Date): Promise<number>;
}
