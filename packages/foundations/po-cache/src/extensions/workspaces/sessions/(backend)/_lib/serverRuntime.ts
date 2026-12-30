import type { PoHeadlessHook } from '@agimon-ai/po-core/headless';
import { Context } from 'effect';

import type { PromptCacheTelemetryPort } from '../../../../../types/cache';

export interface CacheServerScope {
  readonly telemetry: PromptCacheTelemetryPort;
  readonly hooks: readonly PoHeadlessHook[];
}

export interface CacheServerRuntimeId {
  readonly _poCacheServerRuntime: true;
}

/** The session's cache runtime, private to this package's routed files. */
export const CacheServerRuntime = Context.Service<CacheServerRuntimeId, CacheServerScope>(
  '@agimon-ai/po-cache/session-runtime',
);
