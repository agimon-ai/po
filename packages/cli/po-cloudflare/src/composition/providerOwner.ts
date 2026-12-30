// One deployment target's provider credential owner over Durable Object SQL: the signed-in org on
// PoNetworkObject, the bearer self-host's single owner on PoOwnerObject.
import { createModelHealth, type ModelHealth } from '@agimon-ai/po-core/modelTiers';
import type { PoApiHandler } from '@agimon-ai/po-core/packageApi';
import { createProviderAuthOwner, createProviderRoutes, type ProviderAuthOwner } from '@agimon-ai/po-core/providerAuth';
import { registerBunOAuthFlows } from '@earendil-works/pi-ai/bun-oauth';
import { Config, ConfigProvider, Effect, Schema } from 'effect';

import type { CloudSearchAuthority, CloudImageAuthority } from './cloudCodexBackend';
import { defaultEdgeLogger } from './edgeLogger';
import type { EdgeModelEnv } from './modelDependencies';
import { createSealedCredentialStore, type SealedCredentialStore } from './sealedCredentialStore';

/** Constructor-only injection. No environment flag or default transport. */
export interface OwnerSearchPolicy {
  fetch: CloudSearchAuthority['fetch'];
  /** Image access requires a separate grant, never inferred from web search. */
  images?: {
    admittedProfile: NonNullable<OwnerSearchPolicy['admittedProfile']>;
    createClient: CloudImageAuthority['createClient'];
  };
  /** Only return an effective profile for an authenticated session currently admitted to web search. */
  admittedProfile?(identity: {
    org: string;
    workspaceId: string;
    sessionId: string;
    issuer: string;
    subject: string;
  }): Promise<string | undefined>;
}

export interface ProviderOwnerEntry {
  /** Mock only until owner-side member/profile admission and OAuth consent are available. */
  searchAuthority?: (workspaceId: string, sessionId: string) => CloudSearchAuthority;
  imageAuthority?: (workspaceId: string, sessionId: string) => CloudImageAuthority;
  store: SealedCredentialStore;
  owner: ProviderAuthOwner;
  modelHealth: ModelHealth;
  routes: PoApiHandler;
}

const errorName = (error: unknown) => (error instanceof Error ? error.name : typeof error);
const trimSlash = (url: string | undefined) => url?.replace(/\/+$/u, '');
// A malformed knob fails the import by name instead of silently writing a default or a negative window.
const CUSTOM_PROVIDER_KNOBS = Config.all({
  contextWindow: Config.schema(Schema.Int.check(Schema.isGreaterThan(0)), 'PO_PROVIDER_CONTEXT_WINDOW').pipe(
    Config.withDefault(128_000),
  ),
  requiresToolsWithToolHistory: Config.Boolean('PO_PROVIDER_REQUIRES_TOOLS_WITH_TOOL_HISTORY').pipe(
    Config.withDefault(false),
  ),
});

/** The sealed store, its owner and the stock settings routes. `log` prefixes operator warnings. */
export function openProviderOwner(
  sql: SqlStorage,
  scope: string,
  secret: string | undefined,
  log: string,
  search?: {
    policy: OwnerSearchPolicy;
    member(workspaceId: string, sessionId: string): { issuer: string; subject: string } | undefined;
  },
  logger: Pick<Console, 'warn'> = defaultEdgeLogger,
): ProviderOwnerEntry {
  // pi-ai otherwise loads each OAuth flow by a path relative to `import.meta.url`, which a Worker
  // bundle does not have, so every OAuth sign-in failed. These statically bundled flows replace it.
  registerBunOAuthFlows();
  const store = createSealedCredentialStore({ sql, scope, secret });
  const modelHealth = createModelHealth();
  const owner = createProviderAuthOwner({
    credentials: store.credentials,
    modelsStore: store.modelsStore,
    customProviders: store.readCustomProviders(),
    defaultModel: { read: () => store.readDefaultModel(), write: (model) => store.writeDefaultModel(model) },
    defaultThinking: {
      read: () => store.readDefaultThinking(),
      write: (level) => store.writeDefaultThinking(level),
    },
    defaultTier: {
      read: () => store.readDefaultTier(),
      write: (tier) => store.writeDefaultTier(tier),
      tiers: () => store.readModelTiers(),
    },
    onError: (error) => logger.warn(`[${log}] provider snapshot failed: ${errorName(error)}`),
  });
  const routes = createProviderRoutes({
    // The first snapshot waits for the lazily loaded built-in providers, so the routes never see them missing.
    runtime: async () => (await owner.service.snapshot(), owner.authRuntime),
    defaultModel: async () => owner.defaultModel,
    defaultTier: async () => owner.defaultTier,
    // Pins only order the picker, so they skip the owner's snapshot and go straight to the store.
    pinnedModels: async () => ({
      read: async () => store.readPinnedModels(),
      write: async (models) => store.writePinnedModels(models),
    }),
    // Tiers only choose background models, so they go straight to the store like pins.
    modelTiers: async () => ({
      read: async () => store.readModelTiers(),
      write: async (tiers) => store.writeModelTiers(tiers),
    }),
    defaultThinking: async () => owner.defaultThinking,
    modelHealth: () => modelHealth,
    remote: true,
    pollIntervalMs: 1000,
    onNotice: (message) => logger.warn(`[${log}] ${message}`),
  });
  const entry: ProviderOwnerEntry = { store, owner, modelHealth, routes };
  if (search) {
    const authority = (workspaceId: string, sessionId: string, policy: Pick<OwnerSearchPolicy, 'admittedProfile'>) => {
      let admitted: string | undefined;
      return {
        fetch: search.policy.fetch,
        async admitted() {
          const member = search.member(workspaceId, sessionId);
          if (!member) return false;
          const { issuer, subject } = member;
          const profile = await policy.admittedProfile?.({ org: scope, workspaceId, sessionId, issuer, subject });
          const current = search.member(workspaceId, sessionId);
          if (!profile || current?.issuer !== issuer || current.subject !== subject) return false;
          const key = JSON.stringify([issuer, subject, profile]);
          admitted ??= key;
          return admitted === key;
        },
      };
    };
    if (search.policy.admittedProfile)
      entry.searchAuthority = (workspaceId, sessionId) => authority(workspaceId, sessionId, search.policy);
    const images = search.policy.images;
    if (images)
      entry.imageAuthority = (workspaceId, sessionId) => ({
        ...authority(workspaceId, sessionId, images),
        createClient: images.createClient,
      });
  }
  return entry;
}

/**
 * A single key from before provider settings becomes the credential of `PO_DEFAULT_PROVIDER`: that
 * built-in when it is one at its own URL, else a custom endpoint from the `PO_PROVIDER_*` settings.
 * Returns false when those settings cannot say which provider it is; it is never guessed from the key.
 */
export async function importProviderKey(
  { store, owner }: ProviderOwnerEntry,
  env: EdgeModelEnv,
  apiKey: string,
): Promise<boolean> {
  const { PO_DEFAULT_PROVIDER: id, PO_DEFAULT_MODEL: model, PO_PROVIDER_BASE_URL: baseUrl } = env;
  if (!id) return false;
  const { builtinProviders } = await import('@earendil-works/pi-ai/providers/all');
  const builtin = builtinProviders().find((provider) => provider.id === id);
  if (builtin && baseUrl && trimSlash(baseUrl) !== trimSlash(builtin.baseUrl)) return false;
  if (!builtin) {
    if (!baseUrl || !model) return false;
    const { contextWindow, requiresToolsWithToolHistory } = await Effect.runPromise(
      CUSTOM_PROVIDER_KNOBS.parse(
        ConfigProvider.fromEnv({
          env: {
            PO_PROVIDER_CONTEXT_WINDOW: env.PO_PROVIDER_CONTEXT_WINDOW ?? '',
            PO_PROVIDER_REQUIRES_TOOLS_WITH_TOOL_HISTORY: env.PO_PROVIDER_REQUIRES_TOOLS_WITH_TOOL_HISTORY ?? '',
          },
        }),
      ),
    );
    store.writeCustomProviders([
      ...store.readCustomProviders().filter((definition) => definition.id !== id),
      {
        id,
        name: id,
        baseUrl,
        api: 'openai-completions',
        models: [{ id: model, contextWindow }],
        ...(requiresToolsWithToolHistory && { requiresToolsWithToolHistory: true }),
      },
    ]);
  }
  await store.credentials.modify(id, async () => ({ type: 'api_key', key: apiKey }));
  // Also recomputes the snapshot, since the write above went around the owner.
  await owner.setCustomProviders(store.readCustomProviders());
  return true;
}
