/**
 * The KPI reader moved into the telemetry store (task QGDB2), so nothing outside
 * `src/telemetry` names the readings table. This name stays for the readers and specs
 * that already hold it; new code takes `PostgresTelemetryStore` or, better, the
 * `TelemetryStore` port.
 */
export { PostgresTelemetryStore as TelemetryWindowReader } from '../../telemetry/store/postgres-telemetry-store';
export type { BucketAggregate, TelemetrySegment } from '../../telemetry/store/telemetry-store';
