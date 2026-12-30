import { createPoTelemetry, type PoTelemetry, type PoTelemetryOptions } from '@agimon-ai/po-core/telemetry';

import { SERVICE_NAME, type AutocompactTelemetry } from '.';
const PACKAGE_NAME = '@agimon-ai/po-autocompact';

export interface AutocompactTelemetryOptions {
  cwd?: string;
  workspaceRoot?: string;
  env?: PoTelemetryOptions['env'];
  telemetryFactory?: NonNullable<PoTelemetryOptions['telemetryFactory']>;
  warn?: (message: string) => void;
}

export function createAutocompactTelemetry(options: AutocompactTelemetryOptions = {}): AutocompactTelemetry {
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
    recordError: (event, error, attributes, errorOptions) =>
      telemetry.recordError(event, error, attributes, errorOptions),
    recordWarning: (event, error, attributes) => telemetry.recordWarning(event, error, attributes),
    recordDebug: (event, attributes) => telemetry.recordDebug(event, attributes),
    recordEvent: (event, attributes) => telemetry.recordEvent(event, attributes),
    runInSpan: (name, attributes, callback) => telemetry.runInSpan(name, attributes, callback),
    flush: () => telemetry.flush(),
    shutdown: () => telemetry.shutdown(),
  };
}
