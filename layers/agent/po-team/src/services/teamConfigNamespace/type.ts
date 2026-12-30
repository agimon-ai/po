import type { TeamConfig } from '../teamConfig';

export interface TeamConfigNamespaceOptions {
  sessionId: string;
  config: TeamConfig;
  translate?: (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string;
  /** Throws when Team or Help mode is no longer available. */
  assertAvailable(): void;
}
