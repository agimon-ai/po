import { createPoTelemetry, type PoTelemetry, type PoTelemetryOptions } from '@agimon-ai/po-core/telemetry';

const SERVICE_NAME = 'po-ui';
const PACKAGE_NAME = '@agimon-ai/po-ui';

export const UI_EVENT = {
  leaderContributionRejected: 'po_pi_ui.leader_contribution_rejected',
  leaderCommandUnavailable: 'po_pi_ui.leader_command_unavailable',
  leaderActionUnavailable: 'po_pi_ui.leader_action_unavailable',
  themeApplyFailed: 'po_pi_ui.theme_apply_failed',
  shellInstalled: 'po_pi_ui.shell_installed',
  eventLoopStalled: 'po_pi_ui.event_loop_stalled',
} as const;

export type UiEventName = (typeof UI_EVENT)[keyof typeof UI_EVENT];
export type UiEventAttributes = Record<string, string | number | boolean>;

export interface UiTelemetryOptions {
  cwd?: string;
  workspaceRoot?: string;
  env?: Record<string, string | undefined>;
  telemetryFactory?: NonNullable<PoTelemetryOptions['telemetryFactory']>;
  warn?: (message: string) => void;
}

export interface UiTelemetry {
  recordError(event: UiEventName, error: unknown, attributes?: UiEventAttributes): Promise<void>;
  recordWarning(event: UiEventName, error: unknown, attributes?: UiEventAttributes): Promise<void>;
  recordEvent(event: UiEventName, attributes?: UiEventAttributes): Promise<void>;
  flush(): Promise<void>;
  shutdown(): Promise<void>;
}

export function createUiTelemetry(options: UiTelemetryOptions = {}): UiTelemetry {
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
