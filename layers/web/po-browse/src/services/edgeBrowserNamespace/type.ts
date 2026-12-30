import type { PoNotificationRequest } from '@agimon-ai/po-core/notification';
import type { PoBrowserSessionService } from '@agimon-ai/po-core/platform';

export interface EdgeBrowserEnvironmentBinding {
  readonly environmentId: string;
  readonly generation: number;
  readonly signal: AbortSignal;
}

export interface EdgeBrowserEnvironmentGuard {
  /** Authoritative operation-boundary check. Throws if no environment is currently bound. */
  resolve(signal?: AbortSignal): Promise<EdgeBrowserEnvironmentBinding>;
  /** Synchronous check whether a captured binding is still current. */
  isCurrent(binding: EdgeBrowserEnvironmentBinding): boolean;
  /** True only when the remote browser adapter guarantees environment-partitioned state isolation. */
  readonly supportsEnvironmentIsolation?: boolean;
  withEnvironment?<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T>;
}

export interface EdgeBrowserNamespaceOptions {
  /** The session this namespace belongs to; runs from any other session are refused. */
  readonly sessionId: string;
  readonly browser: PoBrowserSessionService;
  /** Optional environment fence. When present, operations fail closed if isolation is unsupported. */
  readonly environment?: EdgeBrowserEnvironmentGuard;
  /** Sends a message to the person's client. Live View links travel only this way, never to the model. */
  readonly notify: (request: PoNotificationRequest) => void | Promise<void>;
}
