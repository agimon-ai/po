import {
  CODEX_PROVIDER_ID,
  createHostProviderRuntime,
  type ProviderCapabilities,
} from '@agimon-ai/po-core/modelGateway';
import type { ModelHealth } from '@agimon-ai/po-core/modelTiers';
import type { PoApi } from '@agimon-ai/po-core/packageApi';
import type { PoPiExtensionSupport } from '@agimon-ai/po-core/piExtensionSupport';
import { AUTH_FILE, piAgentDirectory } from '@agimon-ai/po-core/piSettings';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import { createProviderRoutes } from '@agimon-ai/po-core/providerAuth';
import type { ModelSettingsStore } from '@agimon-ai/po-core/sharedModels';

import { cliHost } from '../../bin/hostBootstrap';
import { createWorkspaceModelSettings, type WorkspaceModelSettingsStore } from './modelSettings';

const { nodeCodexAuthFileStore, nodeCodexOAuthCallbackServer } = cliHost.drivers.codex;

/** The model routes a workspace mount answers; providers, logins and the catalog stay on the host mount. */
const WORKSPACE_MODEL_PATHS = new Set([
  '/default-model',
  '/pinned-models',
  '/default-thinking',
  '/model-tiers',
  '/default-tier',
]);
/** Lists the fields a workspace sets itself (GET) or drops them all so it follows the host again (DELETE). */
const WORKSPACE_OVERRIDES_PATH = '/model-overrides';

/**
 * Machine-owned provider credentials and model catalog, available without a session. A workspace mount answers
 * only the model settings routes, backed by that workspace's own `models` over the host's.
 */
export function createMachineApi(options: {
  modelSettings: ModelSettingsStore;
  piExtensionSupport?: PoPiExtensionSupport;
  onLogout?: (providerId: string) => Promise<void> | void;
  capabilities?: () => ProviderCapabilities | undefined;
  /** The host's shared model failure memory, for `/model-health`. */
  modelHealth?: () => ModelHealth | undefined;
  /** The admitted filesystem, for provider-package manifests and workspace model settings. */
  files: FileSystem;
}): PoApi {
  const { onLogout, capabilities, files } = options;
  const requestedScopes = () => capabilities?.()?.scopesFor(CODEX_PROVIDER_ID) ?? [];
  return {
    basePath: 'po',
    start(context) {
      const workspaceRoot = context.scope === 'workspace' ? context.workspaceRoot : undefined;
      if (context.scope !== 'host' && workspaceRoot === undefined)
        throw new Error('Provider authentication requires the host mount.');
      const homeDirectory = context.homeDirectory ?? cliHost.runtime.homeDirectory;
      if (!homeDirectory) throw new Error('Provider authentication requires an admitted home directory.');
      const environment = context.environment ?? {};
      const workspaceSettings: WorkspaceModelSettingsStore | undefined =
        workspaceRoot === undefined
          ? undefined
          : createWorkspaceModelSettings({
              files,
              homeDirectory,
              environment,
              workspaceRoot,
              host: options.modelSettings,
            });
      const modelSettings: ModelSettingsStore = workspaceSettings ?? options.modelSettings;
      const authPath = cliHost.path.join(piAgentDirectory(environment, homeDirectory, cliHost.path), AUTH_FILE);
      const routes = createProviderRoutes({
        oauthRedirect: () => context.oauthRedirect?.(),
        onChange: () => context.bumpRevision?.('providers'),
        ...(options.modelHealth ? { modelHealth: options.modelHealth } : {}),
        ...(onLogout ? { onLogout } : {}),
        poFeatureRequests: () => capabilities?.()?.requestsFor(CODEX_PROVIDER_ID) ?? [],
        poFeatureStatus: (runtime) =>
          cliHost.drivers.codexFeatureStatus({
            modelRuntime: runtime as unknown as { isUsingSubscription(provider: string): boolean },
            authPath,
            readAuthFile: (file) => nodeCodexAuthFileStore.read(file),
            requiredScopes: requestedScopes(),
          }),
        onNotice: (message) => context.onNotice(message),
        runtime: () =>
          createHostProviderRuntime({
            path: cliHost.path,
            homeDirectory,
            environment,
            modelSettings: () => modelSettings.read(),
            onNotice: (message) => context.onNotice(message),
            files,
            ...(options.piExtensionSupport ? { piExtensionSupport: options.piExtensionSupport } : {}),
            listenForCode: nodeCodexOAuthCallbackServer,
            timingSafeEqual: (left, right) => cliHost.hostCrypto.timingSafeEqual(left, right),
            requestedScopes,
          }),
        // The host's Po-owned default model, in config.yaml `models.default`.
        defaultModel: async () => ({
          read: async () => (await modelSettings.read()).default,
          write: (model) => modelSettings.writeDefault(model),
        }),
        pinnedModels: async () => ({
          read: async () => (await modelSettings.read()).pinned ?? [],
          write: (models) => modelSettings.writePinned(models),
        }),
        defaultThinking: async () => ({
          read: async () => (await modelSettings.read()).thinking,
          write: (level) => modelSettings.writeThinking(level),
        }),
        // The host's background model tiers, in config.yaml `models.tiers`, and the one new sessions start on.
        ...(modelSettings.writeTiers
          ? {
              modelTiers: async () => ({
                read: async () => (await modelSettings.read()).tiers ?? {},
                write: (tiers) => modelSettings.writeTiers!(tiers),
              }),
            }
          : {}),
        ...(modelSettings.writeDefaultTier
          ? {
              defaultTier: async () => ({
                read: async () => (await modelSettings.read()).defaultTier,
                write: (tier) => modelSettings.writeDefaultTier!(tier),
              }),
            }
          : {}),
      });
      if (workspaceSettings === undefined) return routes;
      return {
        ...routes,
        async fetch(request) {
          const { pathname } = new URL(request.url);
          if (pathname === WORKSPACE_OVERRIDES_PATH) {
            if (request.method === 'GET') return Response.json({ fields: await workspaceSettings.overrides() });
            if (request.method === 'DELETE') {
              await workspaceSettings.clear();
              context.bumpRevision?.('providers');
              return Response.json({ fields: [] });
            }
            return Response.json({ error: 'Method not allowed.' }, { status: 405 });
          }
          if (!WORKSPACE_MODEL_PATHS.has(pathname)) return Response.json({ error: 'Not found.' }, { status: 404 });
          return routes.fetch(request);
        },
      };
    },
  };
}
