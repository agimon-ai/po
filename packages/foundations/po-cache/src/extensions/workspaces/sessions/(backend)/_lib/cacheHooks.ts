import { type PoHeadlessHook } from '@agimon-ai/po-core/headless';

import { canonicalJson } from '../../../../../services/canonical';
import { sha256Base64Url } from '../../../../../services/digest';
import { createPromptCacheKey, createPromptCacheModelFingerprint } from '../../../../../services/namespace';
import { rewritePromptCacheKey } from '../../../../../services/providerPolicy';
import type { PromptCacheModelIdentity } from '../../../../../types/cache';

function record(value: unknown): Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : {};
}

function modelIdentity(
  model: { provider: string; id: string; api?: string } | undefined,
  payload: unknown,
): PromptCacheModelIdentity {
  const request = record(payload);
  return {
    virtualProvider: model?.provider,
    virtualModel: model?.id,
    api: model?.api,
    wireModel: typeof request.model === 'string' ? request.model : undefined,
  };
}

/**
 * The session alone, not its selection. A session's transcript is append-only: a mode, profile or preset
 * change reaches the model as a later system message, so the request prefix survives it. Keying on the
 * selection sent the next request to a fresh cache and paid for the whole prefix again on every toggle.
 */
function cacheNamespace(sessionId: string): string {
  return `dph_${sha256Base64Url(canonicalJson({ version: 2, session: sessionId }))}`;
}

export const cacheHooks: PoHeadlessHook[] = [
  {
    event: 'before_provider_request',
    handle(event, execution) {
      const payload = record(event.payload);
      const identity = modelIdentity(event.model, payload);
      const modelFingerprint = createPromptCacheModelFingerprint(identity, sha256Base64Url);
      const key = createPromptCacheKey(
        cacheNamespace(execution.sessionId),
        'parent',
        modelFingerprint,
        sha256Base64Url,
      );
      const rewritten = rewritePromptCacheKey(payload, identity.api, key, true);
      return rewritten === undefined ? undefined : { payload: rewritten };
    },
  },
];
