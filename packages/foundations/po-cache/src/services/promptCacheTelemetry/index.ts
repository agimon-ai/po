import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

import type { PromptCacheTelemetryPort, PromptCacheTelemetrySnapshot } from '../../types/cache';

export const PO_PROMPT_CACHE_TELEMETRY_SERVICE = 'po/prompt-cache-telemetry';

/** Read-only view of the session's prompt cache telemetry. */
export interface PromptCacheTelemetryService {
  snapshot(): PromptCacheTelemetrySnapshot;
}

/** The session's prompt cache telemetry, bound by the po-cache session root. */
export const PO_PROMPT_CACHE_TELEMETRY_CONTRACT = defineServiceContract<PromptCacheTelemetryService>()(
  'po/prompt-cache-telemetry',
  {
    scope: 'session',
    description: 'Read prompt cache hit, miss and retention observations recorded for this session.',
  },
);

export function createPromptCacheTelemetryService(telemetry: PromptCacheTelemetryPort): PromptCacheTelemetryService {
  return { snapshot: () => telemetry.snapshot() };
}
