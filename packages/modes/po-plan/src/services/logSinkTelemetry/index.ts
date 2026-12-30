import { createPoTelemetry, type PoTelemetry, type PoTelemetryOptions } from '@agimon-ai/po-core/telemetry';

const SERVICE_NAME = 'po-plan';
const PACKAGE_NAME = '@agimon-ai/po-plan';

export const PLAN_EVENT = {
  configLoadFailed: 'po_plan.config_load_failed',
  writePlanFailed: 'po_plan.write_plan_failed',
  writePlanTimedOut: 'po_plan.write_plan_timed_out',
  writePlanUnsafePath: 'po_plan.write_plan_unsafe_path',
  modelResolveFailed: 'po_plan.model_resolve_failed',
  modeEnabled: 'po_plan.mode_enabled',
  modeDisabled: 'po_plan.mode_disabled',
  planWritten: 'po_plan.plan_written',
  planPointerFailed: 'po_plan.plan_pointer_failed',
  planReviewCompleted: 'po_plan.plan_review_completed',
} as const;

export type PlanEventName = (typeof PLAN_EVENT)[keyof typeof PLAN_EVENT];
export type PlanEventAttributes = Record<string, string | number | boolean>;

export interface PlanTelemetryOptions {
  cwd?: string;
  workspaceRoot?: string;
  env?: Record<string, string | undefined>;
  telemetryFactory?: NonNullable<PoTelemetryOptions['telemetryFactory']>;
  warn?: (message: string) => void;
}

export interface PlanTelemetry {
  recordError(event: PlanEventName, error: unknown, attributes?: PlanEventAttributes): Promise<void>;
  recordWarning(event: PlanEventName, error: unknown, attributes?: PlanEventAttributes): Promise<void>;
  recordEvent(event: PlanEventName, attributes?: PlanEventAttributes): Promise<void>;
  flush(): Promise<void>;
  shutdown(): Promise<void>;
}

export function createPlanTelemetry(options: PlanTelemetryOptions = {}): PlanTelemetry {
  const telemetry: PoTelemetry = createPoTelemetry({
    serviceName: SERVICE_NAME,
    packageName: PACKAGE_NAME,
    cwd: options.cwd,
    workspaceRoot: options.workspaceRoot,
    env: options.env,
    telemetryFactory: options.telemetryFactory,
    warn: options.warn,
    enableLogs: true,
    enableTraces: true,
  });
  return {
    recordError: (event, error, attributes) => telemetry.recordError(event, error, attributes),
    recordWarning: (event, error, attributes) => telemetry.recordWarning(event, error, attributes),
    recordEvent: (event, attributes) => telemetry.recordEvent(event, attributes),
    flush: () => telemetry.flush(),
    shutdown: () => telemetry.shutdown(),
  };
}
