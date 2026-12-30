import { BUILTIN_MODEL_ADDITIONS, type BuiltinModelAddition, defaultModelCandidates } from '@agimon-ai/po-provider';
import {
  createModels,
  createProvider,
  envApiKeyAuth,
  getModelType,
  ModelsError,
  type AnyModel,
  type AuthContext,
  type AuthInteraction,
  type CredentialStore,
  type ModelsStore,
  type ModelsStoreEntry,
  type Provider,
} from '@earendil-works/pi-ai';
import { anthropicMessagesApi } from '@earendil-works/pi-ai/api/anthropic-messages.lazy';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { openAIResponsesApi } from '@earendil-works/pi-ai/api/openai-responses.lazy';

import type { PoCustomProviderDefinition, PoProviderAuth, PoProviderAuthSnapshot } from '../../schemas/platform';
import type { PoModelRuntime } from '../../systems/main/types/headlessSessionHost';
import type { AuthRuntime } from '../../types/server/auth';
import type { OwnerBackedModelRuntimeOptions, ProviderAuthOwner, ProviderAuthOwnerOptions } from './type';

export type { OwnerBackedModelRuntimeOptions, ProviderAuthOwner, ProviderAuthOwnerOptions } from './type';

const MANAGED_BY_ADMINS = 'Org admins manage providers in Settings → Providers.';

/** No env vars or ambient files: on a shared host they belong to the host, not to the deployment target. */
const NO_AMBIENT_AUTH: AuthContext = { env: async () => undefined, fileExists: async () => false };

function withBuiltinModelAdditions(
  providers: readonly Provider[],
  additions: readonly BuiltinModelAddition[] = BUILTIN_MODEL_ADDITIONS,
): readonly Provider[] {
  return providers.map((provider) => {
    const entries = additions.filter((addition) => addition.providerId === provider.id);
    if (entries.length === 0) return provider;
    const existing = provider.getModels();
    const added = entries.flatMap((entry) => {
      if (existing.some((model) => model.id === entry.id)) return [];
      const base = existing.find((model) => model.id === entry.baseModelId);
      return base ? [{ ...base, id: entry.id, name: entry.name }] : [];
    });
    if (added.length === 0) return provider;
    return {
      ...provider,
      getModels: () => [...provider.getModels(), ...added],
      getAllModels: () => [...(provider.getAllModels?.() ?? provider.getModels()), ...added],
    };
  });
}

/** The built-in catalog is megabytes of model data, so it loads on first use instead of at Worker startup. */
export const builtinProviders = async (): Promise<readonly Provider[]> =>
  withBuiltinModelAdditions((await import('@earendil-works/pi-ai/providers/all')).builtinProviders());

const CUSTOM_API = {
  'openai-completions': openAICompletionsApi,
  'openai-responses': openAIResponsesApi,
  'anthropic-messages': anthropicMessagesApi,
} as const;

/** A hand-added endpoint as a provider, with the defaults Pi gives a models.json provider. */
export function customProvider(definition: PoCustomProviderDefinition): Provider {
  // Stored definitions are JSON: only a real `true` on a completions endpoint reaches the model.
  const compat =
    definition.api === 'openai-completions' && definition.requiresToolsWithToolHistory === true
      ? { compat: { requiresToolsWithToolHistory: true } }
      : {};
  return createProvider({
    id: definition.id,
    name: definition.name,
    baseUrl: definition.baseUrl,
    auth: { apiKey: envApiKeyAuth(`${definition.name} API key`, []) },
    models: definition.models.map((model) => ({
      id: model.id,
      name: model.name ?? model.id,
      api: definition.api,
      provider: definition.id,
      baseUrl: definition.baseUrl,
      reasoning: model.reasoning ?? false,
      input: [...(model.input ?? ['text'])],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: model.contextWindow ?? 128000,
      maxTokens: model.maxTokens ?? 16384,
      ...compat,
    })),
    api: CUSTOM_API[definition.api](),
  });
}

/** A URL without userinfo, query or fragment; unchanged when it carries none, so path joins keep working. */
function publicUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return '';
  }
  if (url.username === '' && url.password === '' && url.search === '' && url.hash === '') return value;
  url.username = '';
  url.password = '';
  url.search = '';
  url.hash = '';
  return url.href;
}

/** A dynamic catalog fit to leave the owner: no headers, no URL secrets, data only. */
export function sanitizeModelsEntry(entry: ModelsStoreEntry): ModelsStoreEntry {
  return JSON.parse(
    JSON.stringify({
      ...entry,
      models: entry.models.map(({ headers: _headers, ...model }) => ({ ...model, baseUrl: publicUrl(model.baseUrl) })),
    }),
  ) as ModelsStoreEntry;
}

const availableKey = (model: Pick<AnyModel, 'provider' | 'id'> & { type?: string }): string =>
  `${model.type ?? 'chat'}\0${model.provider}\0${model.id}`;

/**
 * The owner side: a real pi-ai `Models` over the deployment target's credential store, so login, OAuth
 * refresh and request auth behave exactly as on a local machine. Every change that sessions can see
 * produces a new snapshot version.
 */
export function createProviderAuthOwner(options: ProviderAuthOwnerOptions): ProviderAuthOwner {
  // A failed recompute stays in `pending`, so settled() rethrows it to the next caller; the next change retries.
  const report = options.onError ?? ((): void => undefined);
  let pending: Promise<void> = Promise.resolve();
  const changed = (): Promise<void> => {
    pending = pending.then(recompute, recompute);
    return pending;
  };
  const credentials: CredentialStore = {
    read: (providerId, operation) => options.credentials.read(providerId, operation),
    list: (operation) => options.credentials.list(operation),
    modify: async (providerId, fn, operation) => {
      const result = await options.credentials.modify(providerId, fn, operation);
      void changed().catch(report);
      return result;
    },
    delete: async (providerId, operation) => {
      await options.credentials.delete(providerId, operation);
      void changed().catch(report);
    },
  };
  const models = createModels({ credentials, modelsStore: options.modelsStore, authContext: NO_AMBIENT_AUTH });

  let customProviders: readonly PoCustomProviderDefinition[] = [];
  const applyCustomProviders = (definitions: readonly PoCustomProviderDefinition[]): void => {
    for (const previous of customProviders)
      if (!definitions.some((definition) => definition.id === previous.id)) models.deleteProvider(previous.id);
    for (const definition of definitions) models.setProvider(customProvider(definition));
    customProviders = definitions;
  };
  applyCustomProviders(options.customProviders ?? []);
  // Custom providers go on again after built-ins, so a hand-added endpoint keeps a built-in's id.
  const install = (providers: readonly Provider[]): void => {
    for (const provider of providers) models.setProvider(provider);
    for (const definition of customProviders) models.setProvider(customProvider(definition));
  };
  const ready = options.providers ? Promise.resolve(install(options.providers())) : builtinProviders().then(install);
  pending = ready;

  // Starts from the clock, so a restarted owner never repeats a version a session still holds.
  let version = Date.now();
  let lastBody = '';
  let current: PoProviderAuthSnapshot | undefined;
  async function recompute(): Promise<void> {
    const providers = models.getProviders();
    const stored = new Map((await credentials.list()).map(({ providerId, type }) => [providerId, type]));
    const checks = await Promise.all(
      providers.map(async (provider) => ({
        provider,
        check: await models.checkAuth(provider.id).catch(() => undefined),
      })),
    );
    const catalogs: Record<string, ModelsStoreEntry> = {};
    for (const provider of providers) {
      if (provider.refreshModels === undefined) continue;
      const entry = await options.modelsStore.read(provider.id);
      if (entry !== undefined) catalogs[provider.id] = sanitizeModelsEntry(entry);
    }
    const defaultThinking = options.defaultThinking?.read();
    const available = await models.getAllAvailable();
    // The default tier's first available model, else the stored default model, as sessions start on it.
    const storedDefault = options.defaultModel?.read();
    const storedTier = options.defaultTier?.read();
    const tierChoice = defaultModelCandidates({
      ...(storedDefault === undefined ? {} : { default: storedDefault }),
      ...(storedTier === undefined ? {} : { defaultTier: storedTier, tiers: options.defaultTier?.tiers() ?? {} }),
    }).find(
      (candidate) =>
        candidate.source === 'tier' &&
        available.some((model) => model.provider === candidate.provider && model.id === candidate.id),
    );
    const defaultModel = tierChoice ? `${tierChoice.provider}/${tierChoice.id}` : storedDefault;
    const body = {
      providers: checks.flatMap(({ provider, check }) =>
        check === undefined
          ? []
          : [
              {
                id: provider.id,
                type: check.type,
                source: stored.get(provider.id) === check.type ? 'stored' : check.source,
                subscription: check.type === 'oauth' && provider.auth.oauth?.isSubscription === true,
              },
            ],
      ),
      available: available.map((model) => ({
        provider: model.provider,
        id: model.id,
        type: getModelType(model),
      })),
      models: catalogs,
      customProviders,
      ...(defaultModel === undefined ? {} : { defaultModel }),
      ...(defaultThinking === undefined ? {} : { defaultThinking }),
    };
    const serialized = JSON.stringify(body);
    if (serialized === lastBody && current !== undefined) return;
    lastBody = serialized;
    version += 1;
    current = { version, ...(JSON.parse(serialized) as Omit<PoProviderAuthSnapshot, 'version'>) };
  }
  const settled = async (): Promise<PoProviderAuthSnapshot> => {
    await pending;
    if (current === undefined) await changed();
    return current as PoProviderAuthSnapshot;
  };
  void changed().catch(report);

  const statusOf = (providerId: string) => current?.providers.find((entry) => entry.id === providerId);
  const refresh: PoProviderAuth['refresh'] = async (refreshOptions) => {
    await ready;
    const result = await models.refresh({ allowNetwork: refreshOptions?.allowNetwork ?? true });
    await changed();
    const snapshot = await settled();
    return {
      version: snapshot.version,
      errors: Object.fromEntries([...result.errors].map(([providerId, error]) => [providerId, error.message])),
    };
  };

  const service: PoProviderAuth = {
    abiVersion: 1,
    resolveAuth: async (providerId) => {
      await ready;
      const auth = await models.getAuth(providerId);
      return { version: (await settled()).version, ...(auth === undefined ? {} : { auth }) };
    },
    snapshot: async (sinceVersion) => {
      const snapshot = await settled();
      return sinceVersion === snapshot.version ? { version: snapshot.version } : snapshot;
    },
    refresh,
  };

  const authRuntime: AuthRuntime = {
    getProviders: () => models.getProviders(),
    getProviderAuthStatus: (providerId) => {
      const status = statusOf(providerId);
      return status === undefined ? { configured: false } : { configured: true, source: status.source };
    },
    getAvailableSnapshot: () => (current?.available ?? []).filter((model) => model.type === 'chat'),
    hasConfiguredAuth: (providerId) => statusOf(providerId) !== undefined,
    isUsingOAuth: (providerId) => statusOf(providerId)?.type === 'oauth',
    refresh: (refreshOptions) => refresh(refreshOptions),
    login: async (providerId, type, interaction) => {
      await ready;
      await models.login(providerId, type, interaction as AuthInteraction);
      await settled();
    },
    logout: async (providerId, logoutOptions) => {
      await ready;
      await models.logout(providerId, logoutOptions);
      await settled();
    },
  };

  return {
    service,
    authRuntime,
    setCustomProviders: async (definitions) => {
      applyCustomProviders(definitions);
      await changed();
    },
    defaultModel: {
      read: async () => options.defaultModel?.read(),
      write: async (model) => {
        if (!options.defaultModel) throw new Error('This owner keeps no default model.');
        options.defaultModel.write(model);
        await changed();
      },
    },
    defaultThinking: {
      read: async () => options.defaultThinking?.read(),
      write: async (level) => {
        if (!options.defaultThinking) throw new Error('This owner keeps no default thinking level.');
        options.defaultThinking.write(level);
        await changed();
      },
    },
    defaultTier: {
      read: async () => options.defaultTier?.read(),
      write: async (tier) => {
        if (!options.defaultTier) throw new Error('This owner keeps no default tier.');
        options.defaultTier.write(tier);
        await changed();
      },
    },
  };
}

/** Session credentials stay empty: every request's auth comes from the owner and is never kept. */
const NO_SESSION_CREDENTIALS: CredentialStore = {
  read: async () => undefined,
  list: async () => [],
  modify: async () => {
    throw new ModelsError('auth', MANAGED_BY_ADMINS);
  },
  delete: async () => {
    throw new ModelsError('auth', MANAGED_BY_ADMINS);
  },
};

/**
 * The session side: pi-ai `Models` with the same providers as the owner, whose auth asks the owner and
 * whose status and availability come from the owner's snapshot. Requests, streaming and header merges
 * run locally, unchanged; the session never holds a credential.
 */
export async function createOwnerBackedModelRuntime(options: OwnerBackedModelRuntimeOptions): Promise<PoModelRuntime> {
  const { owner } = options;
  let snapshot: PoProviderAuthSnapshot | undefined;
  let availableKeys = new Set<string>();
  const statusOf = (providerId: string) => snapshot?.providers.find((entry) => entry.id === providerId);
  const isAvailable = (model: AnyModel): boolean =>
    availableKeys.has(availableKey({ provider: model.provider, id: model.id, type: getModelType(model) }));

  const modelsStore: ModelsStore = {
    read: async (providerId) => snapshot?.models[providerId],
    // The owner persists catalogs; a session only restores the snapshot's copy.
    write: async () => undefined,
    delete: async () => undefined,
  };
  const models = createModels({
    credentials: NO_SESSION_CREDENTIALS,
    modelsStore,
    authContext: NO_AMBIENT_AUTH,
  });

  // A failed sync keeps the last snapshot; the next version the owner reports retries it.
  const report = options.onError ?? ((): void => undefined);
  let syncing: Promise<void> = Promise.resolve();
  const pull = async (): Promise<void> => {
    const next = await owner.snapshot(snapshot?.version);
    if (!('providers' in next)) return;
    const previousCustom = snapshot?.customProviders ?? [];
    snapshot = next;
    availableKeys = new Set(next.available.map(availableKey));
    for (const previous of previousCustom)
      if (!next.customProviders.some((definition) => definition.id === previous.id)) models.deleteProvider(previous.id);
    for (const definition of next.customProviders) models.setProvider(ownerBacked(customProvider(definition)));
    await models.refresh({ allowNetwork: false });
  };
  const sync = (): Promise<void> => {
    syncing = syncing.then(pull, pull);
    return syncing;
  };
  const observe = (version: number): void => {
    if (version !== snapshot?.version) void sync().catch(report);
  };

  const ownerBacked = (provider: Provider): Provider => {
    const apiKey = provider.auth.apiKey;
    return {
      ...provider,
      auth: {
        ...provider.auth,
        apiKey: {
          name: apiKey?.name ?? provider.name,
          check: async () => {
            const status = statusOf(provider.id);
            return status === undefined
              ? undefined
              : { type: status.type, ...(status.source === undefined ? {} : { source: status.source }) };
          },
          resolve: async ({ credential, signal }) => {
            // A key the caller passed for this request resolves locally, as it would on a machine.
            if (credential?.key !== undefined && apiKey !== undefined)
              return apiKey.resolve({ ctx: NO_AMBIENT_AUTH, credential, signal });
            const result = await owner.resolveAuth(provider.id);
            observe(result.version);
            return result.auth;
          },
        },
      },
      filterModels: (list) => list.filter(isAvailable),
      filterAllModels: (list) => list.filter(isAvailable),
    } as Provider;
  };
  for (const provider of options.providers?.() ?? (await builtinProviders())) models.setProvider(ownerBacked(provider));
  await sync();

  const managedByAdmins = async (): Promise<never> => {
    throw new ModelsError('auth', MANAGED_BY_ADMINS);
  };
  const refused = (): never => {
    throw new ModelsError('provider', MANAGED_BY_ADMINS);
  };
  return {
    getProviders: models.getProviders.bind(models),
    getProvider: models.getProvider.bind(models),
    getModels: models.getModels.bind(models),
    getModel: models.getModel.bind(models),
    getModelsOfType: models.getModelsOfType.bind(models),
    getModelOfType: models.getModelOfType.bind(models),
    getAllModels: models.getAllModels.bind(models),
    checkAuth: models.checkAuth.bind(models),
    getAvailable: async (...args: Parameters<typeof models.getAvailable>) => {
      await sync();
      return models.getAvailable(...args);
    },
    getAvailableOfType: models.getAvailableOfType.bind(models),
    getAllAvailable: models.getAllAvailable.bind(models),
    getAuth: models.getAuth.bind(models),
    stream: models.stream.bind(models),
    complete: models.complete.bind(models),
    streamSimple: models.streamSimple.bind(models),
    completeSimple: models.completeSimple.bind(models),
    streamDeferred: models.streamDeferred.bind(models),
    fetchDeferred: models.fetchDeferred.bind(models),
    cancelDeferred: models.cancelDeferred.bind(models),
    generateImages: models.generateImages.bind(models),
    classify: models.classify.bind(models),
    refresh: async (refreshOptions?: { allowNetwork?: boolean }) => {
      const result = await owner.refresh({ allowNetwork: refreshOptions?.allowNetwork ?? true });
      if (result.version !== snapshot?.version) await sync();
      return {
        aborted: false,
        errors: new Map(
          Object.entries(result.errors).map(([providerId, message]) => [
            providerId,
            new ModelsError('model_source', message),
          ]),
        ),
      };
    },
    getAvailableSnapshot: () => models.getModels().filter(isAvailable),
    getError: () => undefined,
    hasConfiguredAuth: (providerId: string) => statusOf(providerId) !== undefined,
    isUsingOAuth: (providerId: string) => statusOf(providerId)?.type === 'oauth',
    isUsingSubscription: (providerId: string) => statusOf(providerId)?.subscription === true,
    getProviderAuthStatus: (providerId: string) => {
      const status = statusOf(providerId);
      return status === undefined ? { configured: false } : { configured: true, source: status.source };
    },
    login: managedByAdmins,
    logout: managedByAdmins,
    setRuntimeApiKey: managedByAdmins,
    removeRuntimeApiKey: managedByAdmins,
    listCredentials: async () => [],
    getRegisteredNativeProvider: () => undefined,
    getRegisteredProviderConfig: () => undefined,
    getRegisteredProviderIds: () => [],
    getCompatibilityRequestConfig: refused,
    registerProvider: refused,
    registerNativeProvider: refused,
    unregisterProvider: refused,
    registerVirtualModel: refused,
    unregisterVirtualModel: refused,
  } as unknown as PoModelRuntime;
}
