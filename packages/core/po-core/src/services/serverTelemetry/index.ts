import type { PoHostTelemetryService } from '@agimon-ai/po-contract';
import type { PoLogLevel } from '@agimon-ai/po-contract/observability';

import { hostTelemetryBackend } from '../hostTelemetry';
import { createPoTelemetry, type PoTelemetry } from '../poTelemetry';

const SERVICE_NAME = 'po-server';
const PACKAGE_NAME = '@agimon-ai/po';

export type ServerTelemetry = Pick<
  PoTelemetry,
  | 'recordTrace'
  | 'recordDebug'
  | 'recordEvent'
  | 'recordWarning'
  | 'recordError'
  | 'isLevelEnabled'
  | 'runInSpan'
  | 'flush'
  | 'shutdown'
>;

export function createServerTelemetry(
  options: {
    cwd?: string;
    workspaceRoot?: string;
    env?: Record<string, string | undefined>;
    warn?: (message: string) => void;
    serviceName?: string;
    /** Minimum log level admitted by this telemetry instance. */
    minimumLogLevel?: PoLogLevel;
    /** Borrow the host-owned pipeline instead of creating an exporter; its shutdown stays with the host. */
    host?: PoHostTelemetryService;
  } = {},
): ServerTelemetry {
  const serviceName = options.serviceName ?? SERVICE_NAME;
  const minimumLogLevel = options.minimumLogLevel ?? options.host?.minimumLogLevel;
  return createPoTelemetry({
    serviceName,
    packageName: PACKAGE_NAME,
    cwd: options.cwd,
    workspaceRoot: options.workspaceRoot,
    env: options.env,
    warn: options.warn,
    enableLogs: true,
    enableTraces: true,
    ...(minimumLogLevel === undefined ? {} : { minimumLogLevel }),
    ...(options.host === undefined ? {} : { backend: hostTelemetryBackend(options.host, serviceName) }),
  });
}

export { observe } from './observe';
