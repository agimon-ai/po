// Models for a Durable Object session through its deployment target's credential owner: the org's on
// PoNetworkObject when signed in, the Worker's on PoOwnerObject for bearer self-host.
import { THINKING_LEVELS } from '@agimon-ai/po-agent/modelFallback';
import { PoSessionSetupError } from '@agimon-ai/po-core/headless';
import type { HeadlessModelDependencies, PoModelRuntime } from '@agimon-ai/po-core/headlessSessionHost';
import type { PoProviderAuth } from '@agimon-ai/po-core/platform';
import { createOwnerBackedModelRuntime } from '@agimon-ai/po-core/providerAuth';
import type { CodexBackendService } from '@agimon-ai/po-core/sharedModels';

import type { PoNetworkObject } from './poNetworkObject';
import type { PoOwnerObject } from './poOwnerObject';

/** Worker variables for the default model and for importing a single key from before provider settings. */
export interface EdgeModelEnv {
  readonly PO_DEFAULT_PROVIDER?: string;
  readonly PO_DEFAULT_MODEL?: string;
  /** Base URL of the provider's OpenAI-compatible API, such as `https://api.openai.com/v1`. */
  readonly PO_PROVIDER_BASE_URL?: string;
  /** Self-host only: imported once into sealed storage, then never read. */
  readonly PO_PROVIDER_API_KEY?: string;
  readonly PO_PROVIDER_CONTEXT_WINDOW?: string;
  /** `true` for proxies (such as LiteLLM) that reject a request with tool history but no `tools` list. */
  readonly PO_PROVIDER_REQUIRES_TOOLS_WITH_TOOL_HISTORY?: string;
}
type ModelArgs = Parameters<HeadlessModelDependencies['resolveModel']>[0];
type ThinkingLevel = NonNullable<ModelArgs['thinking']>;

/** `po/provider-auth` for one signed-in session: its org's owner on PoNetworkObject, over RPC. */
export function networkProviderAuth(
  env: { readonly PO_NETWORKS: DurableObjectNamespace<PoNetworkObject> },
  tenant: { readonly org: string; readonly workspaceId: string },
  sessionId: string,
): PoProviderAuth {
  const owner = () => env.PO_NETWORKS.get(env.PO_NETWORKS.idFromName(tenant.org));
  return {
    abiVersion: 1,
    resolveAuth: (provider) => owner().providerResolveAuth(tenant.org, tenant.workspaceId, sessionId, provider),
    snapshot: (sinceVersion) => owner().providerSnapshot(tenant.org, tenant.workspaceId, sessionId, sinceVersion),
    refresh: (options) => owner().providerRefresh(tenant.org, tenant.workspaceId, sessionId, options?.allowNetwork),
  };
}

/** `po/provider-auth` for a bearer self-host session: the Worker's one owner on PoOwnerObject, over RPC. */
export function ownerProviderAuth(env: { readonly PO_OWNER: DurableObjectNamespace<PoOwnerObject> }): PoProviderAuth {
  // The same object selfHost.ts names for sign-ins and the session list.
  const owner = () => env.PO_OWNER.get(env.PO_OWNER.idFromName('owner'));
  return {
    abiVersion: 1,
    resolveAuth: (provider) => owner().providerResolveAuth(provider),
    snapshot: (sinceVersion) => owner().providerSnapshot(sinceVersion),
    refresh: (options) => owner().providerRefresh(options?.allowNetwork),
  };
}
/**
 * The requested model, else the default set in Settings → Providers, else the deployment's default, each only when
 * usable, else the first available one.
 */
async function resolveOwnerModel(
  parsed: ModelArgs,
  modelRuntime: PoModelRuntime,
  env: EdgeModelEnv,
  owner: PoProviderAuth,
) {
  const slash = parsed.provider === undefined && parsed.model?.includes('/') ? parsed.model.indexOf('/') : -1;
  const provider = slash >= 0 ? parsed.model?.slice(0, slash) : parsed.provider;
  const modelId = slash >= 0 ? parsed.model?.slice(slash + 1) : parsed.model;
  const available = await modelRuntime.getAvailable();
  const snapshot = modelId === undefined || parsed.thinking === undefined ? await owner.snapshot() : undefined;
  const chosen = snapshot && 'defaultModel' in snapshot ? snapshot.defaultModel : undefined;
  const rawDefaultThinking =
    parsed.thinking === undefined && snapshot && 'defaultThinking' in snapshot ? snapshot.defaultThinking : undefined;
  const thinkingLevel =
    parsed.thinking ??
    (typeof rawDefaultThinking === 'string' && (THINKING_LEVELS as readonly string[]).includes(rawDefaultThinking)
      ? (rawDefaultThinking as ThinkingLevel)
      : undefined);
  if (modelId === undefined && typeof chosen === 'string') {
    const savedDefault = available.find((candidate) => `${candidate.provider}/${candidate.id}` === chosen);
    if (!savedDefault)
      throw new PoSessionSetupError({
        code: 'model_unavailable',
        message:
          `The default model ${chosen} is not available because its provider is disconnected. ` +
          `Reconnect that provider or choose another default in Settings > Providers.`,
      });
    return { model: savedDefault, ...(thinkingLevel === undefined ? {} : { thinkingLevel }) };
  }
  const model =
    modelId === undefined
      ? (available.find(
          (candidate) => candidate.provider === env.PO_DEFAULT_PROVIDER && candidate.id === env.PO_DEFAULT_MODEL,
        ) ?? available[0])
      : provider === undefined
        ? available.find((candidate) => candidate.id === modelId)
        : modelRuntime.getModel(provider, modelId);
  if (!model)
    throw new PoSessionSetupError({
      code: 'model_unavailable',
      message:
        modelId === undefined
          ? 'No model is available, so the session cannot start. An owner or admin adds a provider in Settings → Providers.'
          : `The model ${provider === undefined ? '' : `${provider}/`}${modelId} is not available.`,
    });
  return { model, ...(thinkingLevel === undefined ? {} : { thinkingLevel }) };
}

/** `modelDependencies` for the session host: no Pi agent directory, no context files, no Pi extensions. */
export function createEdgeModelDependencies(
  env: EdgeModelEnv,
  owner: PoProviderAuth,
  onError?: (error: unknown) => void,
  codexBackend?: CodexBackendService,
): () => Promise<HeadlessModelDependencies> {
  return async () => {
    // The session never holds a credential: each request's auth comes from the owner.
    const modelRuntime = await createOwnerBackedModelRuntime({ owner, ...(onError ? { onError } : {}) });
    return {
      agentDir: '/home/po/.pi/agent',
      modelRuntime,
      projectContextFiles: [],
      ...(codexBackend ? { codexBackend } : {}),
      resolveModel: (parsed) => resolveOwnerModel(parsed, modelRuntime, env, owner),
    };
  };
}
