import type { PoHostTelemetryService } from '@agimon-ai/po-contract';
import type { PoLogLevel } from '@agimon-ai/po-contract/observability';

import type { PoTelemetry } from '../poTelemetry';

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

// ponytail: the server exporter uses Node sockets, so the edge records nothing. Add a fetch exporter when edge traces matter.
export function createServerTelemetry(
  _options: {
    cwd?: string;
    workspaceRoot?: string;
    env?: Record<string, string | undefined>;
    warn?: (message: string) => void;
    serviceName?: string;
    minimumLogLevel?: PoLogLevel;
    host?: PoHostTelemetryService;
  } = {},
): ServerTelemetry {
  return {
    recordTrace: async () => undefined,
    recordDebug: async () => undefined,
    recordEvent: async () => undefined,
    recordWarning: async () => undefined,
    recordError: async () => undefined,
    isLevelEnabled: () => false,
    runInSpan: async (_name, _attributes, callback) => callback(),
    flush: async () => undefined,
    shutdown: async () => undefined,
  };
}

export { observe } from './observe';
