import { DataSource, DataSourceOptions } from 'typeorm';
import { EquipmentProjection } from '../projection/entities/equipment-projection.entity';
import { DeviceProjection } from '../projection/entities/device-projection.entity';
import { SensorMapProjection } from '../projection/entities/sensor-map-projection.entity';
import { ProjectionRejection } from '../projection/entities/projection-rejection.entity';
import { TenantMap } from '../projection/entities/tenant-map.entity';
import { PlatformAccessLog } from '../audit/platform-access-log.entity';
import { EquipmentClassProfile } from '../catalog/entities/equipment-class-profile.entity';
import { EquipmentClassFormula } from '../catalog/entities/equipment-class-formula.entity';
import { NamedFormula } from '../catalog/entities/named-formula.entity';
import { EquipmentClassSensorRequirement } from '../catalog/entities/equipment-class-sensor-requirement.entity';
import { SensorRoleCapability } from '../device-catalog/entities/sensor-role-capability.entity';
import { ScenarioDefinition } from '../catalog/entities/scenario-definition.entity';
import { SignalAlias } from '../catalog/entities/signal-alias.entity';
import { AlertRuleTemplate } from '../catalog/entities/alert-rule-template.entity';
import { ClientCatalogEntitlement } from '../catalog/entities/client-catalog-entitlement.entity';
import { EquipmentProfile } from '../equipment/equipment-profile.entity';
import { ClientEquipmentClass } from '../client-catalog/entities/client-equipment-class.entity';
import { ClientScenario } from '../client-catalog/entities/client-scenario.entity';
import { ClientFormula } from '../client-catalog/entities/client-formula.entity';
import { EquipmentScenario } from '../activation/entities/equipment-scenario.entity';
import { ScenarioActivationEvent } from '../activation/entities/scenario-activation-event.entity';
import { Plant } from '../equipment/entities/plant.entity';
import { GeofenceZone } from '../geofence/entities/geofence-zone.entity';
import { GeofenceVisit } from '../geofence/entities/geofence-visit.entity';
import { EquipmentPlacementEvent } from '../equipment/entities/equipment-placement-event.entity';
import { WorkOrder, WorkOrderCounter } from '../work/entities/work-order.entity';
import { WorkOrderEvent } from '../work/entities/work-order-event.entity';
import { AlertRule } from '../alert/entities/alert-rule.entity';
import { WorkflowDefinition } from '../workflow/entities/workflow-definition.entity';
import { WorkflowLayout } from '../workflow/entities/workflow-layout.entity';
import { WorkflowVersion } from '../workflow/entities/workflow-version.entity';
import { AlertEvent } from '../alert/entities/alert-event.entity';
import { EquipmentShift } from '../shift/entities/equipment-shift.entity';
import { ShiftTemplate } from '../shift/entities/shift-template.entity';
import { ShiftRun } from '../shift/entities/shift-run.entity';
import { UtilizationShift } from '../utilization/entities/utilization-shift.entity';
import { EquipmentServiceRecord } from '../service/entities/equipment-service-record.entity';
import { DeviceLinkHealth } from '../device-health/entities/device-link-health.entity';
import { CausalChainDefinition } from '../intelligence/entities/causal-chain.entity';
import { Tenant } from '../tenancy/entities/tenant.entity';
import { AppUser } from '../identity/entities/app-user.entity';
import { UserInvitation } from '../identity/entities/user-invitation.entity';
import { UserSecurityEvent } from '../identity/entities/user-security-event.entity';
import { UserSession } from '../identity/entities/user-session.entity';
import { TenantRole } from '../identity/entities/tenant-role.entity';
import { UserEquipmentAccess, UserPlantAccess } from '../identity/entities/user-access.entity';
import { PlatformUser } from '../identity/entities/platform-user.entity';
import { PlatformSession } from '../identity/entities/platform-session.entity';
import { PlatformInvitation } from '../identity/entities/platform-invitation.entity';
import { DeviceInventory } from '../inventory/entities/device-inventory.entity';
import { DeviceInventoryEvent } from '../inventory/entities/device-inventory-event.entity';
import { SensorCategory } from '../device-catalog/entities/sensor-category.entity';
import { Sensor } from '../device-catalog/entities/sensor.entity';
import { ToolMapping } from '../device-catalog/entities/tool-mapping.entity';
import { EquipmentTemplate } from '../equipment-template/entities/equipment-template.entity';
import { Prediction } from '../prediction/entities/prediction.entity';
import { PredictionBaseline } from '../prediction/entities/prediction-baseline.entity';
import { DomainEvent } from '../events/domain-event.entity';
import { NotificationDelivery } from '../events/notification-delivery.entity';
import { VaniAccountLink, VaniCall, VaniCallOutcome, VaniConversationTurn, VaniMachineLink } from '../vani/vani.entities';
import { CatalogImportBatch } from '../catalog-import/entities/catalog-import-batch.entity';
import { CatalogImportRow } from '../catalog-import/entities/catalog-import-row.entity';
import { SignalBindingVersion } from '../signal-binding/entities/signal-binding-version.entity';
import { SensorInstance } from '../signal-binding/entities/sensor-instance.entity';
import { CalibrationVersion } from '../signal-binding/entities/calibration-version.entity';
import { EquipmentParameter } from '../signal-binding/entities/equipment-parameter.entity';
import { TenantParameter } from '../parameters/entities/tenant-parameter.entity';
import { SignalState } from '../device-catalog/entities/signal-state.entity';
import { EquipmentClassFailureMode } from '../catalog/entities/equipment-class-failure-mode.entity';
import { EquipmentClassRecommendation } from '../catalog/entities/equipment-class-recommendation.entity';
import { ClientEquipmentClassFailureMode } from '../client-catalog/entities/client-equipment-class-failure-mode.entity';
import { ClientEquipmentClassRecommendation } from '../client-catalog/entities/client-equipment-class-recommendation.entity';
import { EquipmentClassLayout } from '../catalog/entities/equipment-class-layout.entity';
import { SiteClass, SiteClassLayout } from '../catalog/entities/site-class.entity';
import { ClientEquipmentClassLayout } from '../client-catalog/entities/client-equipment-class-layout.entity';
import { EquipmentClassVisual, EquipmentClassVisualAnchor } from '../catalog/entities/equipment-class-visual.entity';
import { ShieldEvidenceRecord } from '../shield/shield-evidence-record.entity';
import { ClientEquipmentTemplate } from '../equipment-template/entities/client-equipment-template.entity';
import { ClientEquipmentTemplateRating } from '../equipment-template/entities/client-equipment-template-rating.entity';
import { EquipmentTemplateRating } from '../equipment-template/entities/equipment-template-rating.entity';
import { EquipmentModel } from '../equipment/entities/equipment-model.entity';
import { EquipmentTemplateCurvePoint } from '../equipment-template/entities/equipment-template-curve-point.entity';
import { ClientEquipmentTemplateCurvePoint } from '../equipment-template/entities/client-equipment-template-curve-point.entity';
import { SITE_TWIN_ENTITIES } from '../site-twin/site-twin.entity';
import { BreakdownEvent } from '../utilization/entities/breakdown-event.entity';
import { IndustryType } from '../device-catalog/entities/industry-type.entity';
import { Incident } from '../incident/entities/incident.entity';
import { IncidentAlert, IncidentEvent, IncidentSlaPolicy } from '../incident/entities/incident-link.entities';
import { TelemetryArchive } from '../telemetry/archive/telemetry-archive.entity';
import { AssistantUsage } from '../assistant/assistant-usage.entity';
import { AssistantProposal } from '../assistant/assistant-proposal.entity';
import { RecEvidenceBundle } from '../rec-engine/rec-evidence-bundle.entity';
import { ArtifactProposal } from '../proposal/entities/artifact-proposal.entity';
import { ReplayRun } from '../proposal/entities/replay-run.entity';
import { ProposalRuleEnablement } from '../proposal/entities/proposal-rule-enablement.entity';
import { RecFrame } from '../rec-frame/rec-frame.entity';
import { FORECAST_ENTITIES } from '../forecast/forecast.entities';
import { EMBEDDING_ENTITIES } from '../embedding/embedding.entities';
import { MANUAL_ENTITIES } from '../manuals/equipment-document.entity';
import { EVALUATION_ENTITIES } from '../evaluation/evaluation.entities';
import { SHIFT_FUEL_ENTITIES } from '../shift-fuel/shift-fuel.entities';
import { ClientEquipmentClassVisualAnchor } from '../client-catalog/entities/client-equipment-class-visual-anchor.entity';
import { DtcMasterCatalog } from '../diagnostics/entities/dtc-master.entity';
import { FaultCodeTypeGrant } from '../diagnostics/entities/fault-code-type-grant.entity';
import { EquipmentTemplateGrant } from '../equipment-template/entities/equipment-template-grant.entity';
import { MotorFaultCode } from '../diagnostics/entities/motor-fault-code.entity';
import { DeviceDtcEpisode } from '../diagnostics/entities/device-dtc-episode.entity';
import { DtcPullWatermark } from '../diagnostics/entities/dtc-pull-watermark.entity';

/**
 * 2.0 owns its own database. Nothing here joins to the existing platform's schema —
 * foreign data arrives as projections through a contract, never as a cross-database
 * query. See the projection module for why.
 */
export const ENTITIES = [
  TenantMap,
  EquipmentProjection,
  DeviceProjection,
  SensorMapProjection,
  ProjectionRejection,
  PlatformAccessLog,
  EquipmentClassProfile,
  ScenarioDefinition,
  SignalAlias,
  AlertRuleTemplate,
  ClientCatalogEntitlement,
  EquipmentProfile,
  ClientEquipmentClass,
  ClientScenario,
  ClientFormula,
  EquipmentScenario,
  ScenarioActivationEvent,
  DomainEvent,
  NotificationDelivery,
  VaniAccountLink,
  VaniMachineLink,
  VaniCall,
  VaniCallOutcome,
  VaniConversationTurn,
  Prediction,
  PredictionBaseline,
  DeviceInventory,
  DeviceInventoryEvent,
  TenantRole,
  AppUser,
  UserPlantAccess,
  UserEquipmentAccess,
  UserInvitation,
  UserSession,
  UserSecurityEvent,
  Tenant,
  Plant,
  GeofenceZone,
  GeofenceVisit,
  EquipmentPlacementEvent,
  WorkOrder,
  WorkOrderCounter,
  WorkOrderEvent,
  EquipmentShift,
  ShiftTemplate,
  ShiftRun,
  UtilizationShift,
  EquipmentServiceRecord,
  DeviceLinkHealth,
  CausalChainDefinition,
  AlertRule,
  WorkflowDefinition,
  WorkflowVersion,
  WorkflowLayout,
  AlertEvent,
  PlatformUser,
  PlatformSession,
  PlatformInvitation,
  SensorCategory,
  Sensor,
  ToolMapping,
  EquipmentTemplate,
  CatalogImportBatch,
  CatalogImportRow,
  EquipmentClassFormula,
  NamedFormula,
  EquipmentClassSensorRequirement,
  SensorRoleCapability,
  SignalBindingVersion,
  SensorInstance,
  CalibrationVersion,
  EquipmentParameter,
  EquipmentClassFailureMode,
  EquipmentClassRecommendation,
  ClientEquipmentClassFailureMode,
  ClientEquipmentClassRecommendation,
  EquipmentClassLayout,
  ClientEquipmentClassLayout,
  SiteClass,
  SiteClassLayout,
  TenantParameter,
  EquipmentClassVisual,
  EquipmentClassVisualAnchor,
  ClientEquipmentClassVisualAnchor,
  SignalState,
  ShieldEvidenceRecord,
  ClientEquipmentTemplate,
  ClientEquipmentTemplateRating,
  EquipmentTemplateRating,
  EquipmentModel,
  EquipmentTemplateCurvePoint,
  ClientEquipmentTemplateCurvePoint,
  BreakdownEvent,
  IndustryType,
  Incident,
  IncidentAlert,
  IncidentEvent,
  IncidentSlaPolicy,
  TelemetryArchive,
  AssistantUsage,
  AssistantProposal,
  RecEvidenceBundle,
  RecFrame,
  ArtifactProposal,
  ReplayRun,
  ProposalRuleEnablement,
  DtcMasterCatalog,
  MotorFaultCode,
  FaultCodeTypeGrant,
  EquipmentTemplateGrant,
  DeviceDtcEpisode,
  DtcPullWatermark,
  ...FORECAST_ENTITIES,
  ...EMBEDDING_ENTITIES,
  ...MANUAL_ENTITIES,
  ...EVALUATION_ENTITIES,
  ...SHIFT_FUEL_ENTITIES,
  ...SITE_TWIN_ENTITIES,
];

export interface DataSourceChoices {
  /**
   * The role every connection in this pool runs as. Null keeps the login user, which
   * migrations need — they create tables, and `ta_app` cannot.
   *
   * Everything else uses the constrained role. It is set at connection start rather
   * than per query, so a query that skipped ScopedRepository is *also* subject to
   * row-level security. A pool that connects as the owner would leave the policy
   * protecting only the code that was already filtering correctly.
   */
  appRole?: string | null;
  /** For the spec only: production always takes `IDLE_IN_TRANSACTION_TIMEOUT_MS`. */
  idleInTransactionTimeoutMs?: number;
}

/**
 * How long Postgres lets an application session sit inside a transaction without sending
 * a statement before it ends the session.
 *
 * A backstop, not a budget. On 17 Dec 2026 six API sessions sat idle in transaction from
 * 01:13 until the API was restarted, each waiting on a GridDB that had moved, and the pool
 * had nothing left to give a login. A timeout ends a session like that without a restart.
 * It is fifteen minutes because some work is idle in transaction on purpose, for minutes:
 * a Vani answer waits on up to five Gemini rounds holding its lock, the GridDB expiry
 * counts and drops a whole month between two statements, and an alert email goes out per
 * recipient inside the outbox transaction. None of those comes near fifteen; a session
 * that does is not working, it is stuck.
 *
 * Postgres measures the gap between statements, not the length of the transaction, so a
 * long transaction that keeps querying is never touched.
 */
export const IDLE_IN_TRANSACTION_TIMEOUT_MS = 15 * 60_000;

export function dataSourceOptions(
  env = process.env,
  choices: DataSourceChoices = {},
): DataSourceOptions {
  const appRole = choices.appRole === undefined ? (env.DB_APP_ROLE ?? 'ta_app') : choices.appRole;
  const url = env.DATABASE_URL ? new URL(env.DATABASE_URL) : null;
  const host = url ? url.hostname : (env.DB_HOST ?? 'localhost');
  const port = url ? Number(url.port || 5432) : Number(env.DB_PORT ?? 5432);
  const username = url ? decodeURIComponent(url.username) : (env.DB_USERNAME ?? 'postgres');
  const password = url ? decodeURIComponent(url.password) : (env.DB_PASSWORD ?? '');
  const database = url ? url.pathname.replace(/^\//, '') : (env.DB_DATABASE ?? 'ta2');
  const useSsl = env.DB_SSL === 'true' || Boolean(url && url.hostname !== 'localhost' && !url.hostname.endsWith('.internal'));

  return {
    type: 'postgres',
    host,
    port,
    username,
    password,
    database,
    // Migrations only. The existing platform sets this too; the difference is that
    // here there is no history of it ever having been true.
    synchronize: false,
    logging: false,
    entities: ENTITIES,
    migrations: [__dirname + '/migrations/*.{ts,js}'],
    // TLS is required anywhere the database is not on the same private network.
    ssl: useSsl ? { rejectUnauthorized: false } : false,
    // A startup parameter, so it applies from the first statement on every pooled
    // connection. If the role does not exist the service refuses to connect, which is
    // the right failure: migrations create it, and a silent fall back to the login
    // user would look healthy while enforcing nothing.
    //
    // The idle-in-transaction timeout rides on the same startup parameter, and for the
    // same reason it is not `ALTER ROLE ta_app SET ...`: a role's own settings apply only
    // to the role a session logs in as, and these sessions log in as the owner and become
    // `ta_app` here. The migration pool is left alone: it has no role parameter, and a
    // migration is not a request anybody is waiting on.
    ...(appRole ? {
      extra: {
        options: `-c role=${appRole} -c idle_in_transaction_session_timeout=`
          + `${choices.idleInTransactionTimeoutMs ?? IDLE_IN_TRANSACTION_TIMEOUT_MS}`,
      },
    } : {}),
  };
}

/**
 * The migration data source. Runs as the login user: `ta_app` is deliberately unable
 * to create or alter a table, so migrations cannot run under it.
 */
export default new DataSource(dataSourceOptions(process.env, { appRole: null }));
