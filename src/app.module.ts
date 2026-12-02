import { DynamicModule, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuthGuard } from './auth/guards/auth.guard';
import { CapabilityGuard } from './auth/guards/capability.guard';
import { ErrorEnvelopeFilter } from './common/filters/error-envelope.filter';
import { validateEnv } from './config/env.validation';
import { dataSourceOptions } from './database/data-source';
import { HealthController } from './health/health.controller';
import { MeController } from './me/me.controller';
import { ProjectionModule } from './projection/projection.module';
import { CatalogModule } from './catalog/catalog.module';
import { CatalogImportModule } from './catalog-import/catalog-import.module';
import { ClientCatalogModule } from './client-catalog/client-catalog.module';
import { EquipmentModule } from './equipment/equipment.module';
import { GeofenceModule } from './geofence/geofence.module';
import { AssistantModule } from './assistant/assistant.module';
import { FleetImportModule } from './fleet-import/fleet-import.module';
import { ServiceRosterModule } from './service-roster/service-roster.module';
import { RecEngineModule } from './rec-engine/rec-engine.module';
import { EmbeddingModule } from './embedding/embedding.module';
import { RecFrameModule } from './rec-frame/rec-frame.module';
import { SignalBindingModule } from './signal-binding/signal-binding.module';
import { KpiModule } from './kpi/kpi.module';
import { IncidentModule } from './incident/incident.module';
import { ShieldModule } from './shield/shield.module';
import { OnboardingStatusModule } from './onboarding/onboarding-status.module';
import { PageModule } from './page/page.module';
import { SiteTwinModule } from './site-twin/site-twin.module';
import { VaniModule } from './vani/vani.module';
import { MachineHealthModule } from './machine-health/machine-health.module';
import { MotorIngestModule } from './motor-ingest/motor-ingest.module';
import { AssetsModule } from './assets/assets.module';
import { WorkModule } from './work/work.module';
import { AlertModule } from './alert/alert.module';
import { WorkflowModule } from './workflow/workflow.module';
import { ProposalModule } from './proposal/proposal.module';
import { ParameterModule } from './parameters/parameter.module';
import { LegacyModule } from './legacy/legacy.module';
import { ShiftModule } from './shift/shift.module';
import { ForecastModule } from './forecast/forecast.module';
import { ReadingsImportModule } from './readings-import/readings-import.module';
import { ForecastApiModule } from './forecast/forecast-api.module';
import { ForecastSchedulingModule } from './forecast/forecast.scheduler';
import { LegacyShiftMetricsModule } from './legacy/legacy-shift-metrics.module';
import { ShiftFuelModule } from './shift-fuel/shift-fuel.module';
import { EvaluationModule } from './evaluation/evaluation.module';
import { TelemetryPartitionModule } from './telemetry/telemetry-partition.module';
import { GriddbMirrorModule } from './telemetry/griddb/griddb-mirror.module';
import { TelemetryArchiveModule } from './telemetry/archive/telemetry-archive.module';
import { UtilizationModule } from './utilization/utilization.module';
import { ServiceModule } from './service/service.module';
import { DeviceHealthModule } from './device-health/device-health.module';
import { IntelligenceModule } from './intelligence/intelligence.module';
import { DiagnosticsModule } from './diagnostics/diagnostics.module';
import { TenancyModule } from './tenancy/tenancy.module';
import { IdentityModule } from './identity/identity.module';
import { MailModule } from './mail/mail.module';
import { InventoryModule } from './inventory/inventory.module';
import { DeviceCatalogModule } from './device-catalog/device-catalog.module';
import { EquipmentTemplateModule } from './equipment-template/equipment-template.module';
import { PredictionModule } from './prediction/prediction.module';
import { ActivationModule } from './activation/activation.module';
import { ScopeModule } from './scope/scope.module';
import { PlatformReadInterceptor } from './audit/platform-read.interceptor';
import { FieldPolicyInterceptor } from './common/interceptors/field-policy.interceptor';

export interface AppOptions {
  /** Defaults to "whenever DB_HOST is configured". */
  database?: boolean;
}

@Module({})
export class AppModule {
  /**
   * A dynamic module rather than a decorator that reads process.env.
   *
   * The first version of this file decided whether to import TypeORM inside the
   * @Module decorator, which is evaluated when the file is imported — so the module
   * graph depended on whether env was set before or after the import. The HTTP tests
   * cleared DB_HOST in beforeAll, by which point the decision was already made, and
   * the suite hung for five seconds connecting to a database that did not exist.
   *
   * The env is still the default; it is just read at a point the caller controls.
   */
  static register(options: AppOptions = {}): DynamicModule {
    const withDatabase = options.database ?? Boolean(process.env.DB_HOST);

    return {
      module: AppModule,
      imports: [
        ConfigModule.forRoot({ isGlobal: true, validate: validateEnv }),
        JwtModule.register({ global: true }),
        ...(withDatabase
          ? [
              TypeOrmModule.forRoot({
                ...dataSourceOptions(),
                // Fail immediately and say why. The default retry loop turns a wrong
                // host into a silent hang, which is the least useful way to learn
                // that a connection string is wrong.
                retryAttempts: 0,
              }),
              ScopeModule,
              ProjectionModule,
              CatalogModule,
              CatalogImportModule,
              ClientCatalogModule,
              ActivationModule,
              PredictionModule,
              InventoryModule,
              DeviceCatalogModule,
              EquipmentTemplateModule,
              IdentityModule,
              MailModule,
              TenancyModule,
              EquipmentModule,
              GeofenceModule,
              FleetImportModule,
              ServiceRosterModule,
              SignalBindingModule,
              KpiModule,
      PageModule,
      SiteTwinModule,
      VaniModule,
      MachineHealthModule,
      MotorIngestModule,
      IncidentModule,
      ShieldModule,
      OnboardingStatusModule,
      AssetsModule,
              WorkModule,
              ShiftModule,
              ForecastModule,
              ReadingsImportModule,
              ForecastApiModule,
              ForecastSchedulingModule,
              LegacyShiftMetricsModule,
              ShiftFuelModule,
              EvaluationModule,
              TelemetryPartitionModule,
              GriddbMirrorModule,
              TelemetryArchiveModule,
              UtilizationModule,
              ServiceModule,
              DeviceHealthModule,
              IntelligenceModule,
              DiagnosticsModule,
              LegacyModule,
              AlertModule,
              WorkflowModule,
              ProposalModule,
              ParameterModule,
              AssistantModule,
              RecEngineModule,
              EmbeddingModule,
              RecFrameModule,
            ]
          : []),
      ],
      controllers: [HealthController, MeController],
      providers: [
        // Authenticated by default. Opting out is per-route and carries a reason.
        { provide: APP_GUARD, useClass: AuthGuard },
        // Runs after the auth guard, so a scope exists by the time it looks. Global
        // rather than per-controller: a route that declares @Requires must be
        // enforced whether or not somebody remembered to attach the guard to its
        // controller.
        { provide: APP_GUARD, useClass: CapabilityGuard },
        { provide: APP_FILTER, useClass: ErrorEnvelopeFilter },
        // Redaction happens on the way out, once, for every route that declares a
        // policy — not in each handler, where forgetting is silent.
        { provide: APP_INTERCEPTOR, useClass: FieldPolicyInterceptor },
        // Needs the audit table, so it exists only where there is a database. A
        // database-less boot is tests and `--help`; neither reads customer data.
        ...(withDatabase
          ? [{ provide: APP_INTERCEPTOR, useClass: PlatformReadInterceptor }]
          : []),
      ],
    };
  }
}
