import { PoProtocolError } from '@agimon-ai/po-contract';
import { PoHeadlessHost, type PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import { formatMessage, PO_LANG_CONTRACT, PO_PERSON_LOCALE_CONTRACT } from '@agimon-ai/po-core/locale';
import {
  PO_MODEL_SETTINGS_CONTRACT,
  PO_PROVIDER_CAPABILITIES_CONTRACT,
  PO_SHARED_MODELS_CONTRACT,
} from '@agimon-ai/po-core/modelGateway';
import { PO_MODEL_HEALTH_CONTRACT } from '@agimon-ai/po-core/modelTiers';
import type { PoApi } from '@agimon-ai/po-core/packageApi';
import { PO_PI_EXTENSION_SUPPORT_CONTRACT } from '@agimon-ai/po-core/piExtensionSupport';
import {
  defineEffectServerPlugin,
  defineRoot,
  defineRoute,
  defineServerCommand,
  defineTool,
  PoInvocation,
} from '@agimon-ai/po-core/pluginAbi';
import { createContextPackageApi } from '@agimon-ai/po-core/runtimeContextApi';
import {
  PO_FS_CONTRACT,
  PO_PRIVATE_DOCUMENTS_CONTRACT,
  PO_REMOTE_GATEWAY_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
} from '@agimon-ai/po-core/serverPlugin';
import { createSessionFilesApi } from '@agimon-ai/po-core/sessionFilesApi';
import { createRemoteApi } from '@agimon-ai/po-remote';
import { Effect, Path } from 'effect';

import { createMachineApi } from '../builders/server/machineApi';
import { createSetupDiagnosticsTool } from './setupDiagnostics';

const PACKAGE_NAME = '@agimon-ai/po-cli';

// The host mount waits for the composition root's config.yaml binding, and restarts when it is rebound.
const hostRoot = defineRoot(
  Effect.gen(function* () {
    const modelSettings = yield* PO_MODEL_SETTINGS_CONTRACT;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const fs = yield* PO_FS_CONTRACT;
    const piExtensionSupport = yield* PO_PI_EXTENSION_SUPPORT_CONTRACT;
    return { modelSettings, scope, fs, piExtensionSupport };
  }),
  {
    id: `${PACKAGE_NAME}/host`,
    exclusive: true,
    inject: [PO_MODEL_SETTINGS_CONTRACT, PO_SERVER_SCOPE_CONTRACT, PO_FS_CONTRACT, PO_PI_EXTENSION_SUPPORT_CONTRACT],
  },
);

const sessionRoot = defineRoot(
  Effect.gen(function* () {
    const agent = yield* PoHeadlessHost;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const fs = yield* PO_FS_CONTRACT;
    // Aborts once this generation unmounts, so a diagnostics run never outlives the package build.
    const owner = new AbortController();
    yield* Effect.addFinalizer(() => Effect.sync(() => owner.abort()));
    // Read at use time: language packs and the device locale may bind after the session mounts.
    const t = (key: string, fallback: string): string =>
      scope.resolve(PO_LANG_CONTRACT)?.t(scope.resolve(PO_PERSON_LOCALE_CONTRACT)?.read(), key, fallback) ??
      formatMessage(fallback);
    return { agent, fs, signal: owner.signal, t };
  }),
  {
    id: `${PACKAGE_NAME}/session`,
    exclusive: true,
    inject: [PoHeadlessHost, PO_SERVER_SCOPE_CONTRACT, PO_FS_CONTRACT],
  },
);

// A session can build its own enclosing roots. Only the actual host may contribute these APIs.
// The route collector drops undefined, though defineRoute requires PoApi.
const omittedRoute = undefined as unknown as PoApi;

const machineRoute = defineRoute(
  Effect.map(hostRoot.tag, ({ modelSettings, scope, fs, piExtensionSupport }) => {
    if (scope.level !== 'host') return omittedRoute;
    return createMachineApi({
      modelSettings,
      piExtensionSupport,
      files: fs,
      onLogout: (providerId) => scope.resolve(PO_SHARED_MODELS_CONTRACT)?.notifyProviderLogout?.(providerId),
      capabilities: () => scope.resolve(PO_PROVIDER_CAPABILITIES_CONTRACT),
      modelHealth: () => scope.resolve(PO_MODEL_HEALTH_CONTRACT),
    });
  }),
);

// A workspace mount answers only that workspace's model settings, layered over the host's.
const workspaceModelsRoute = defineRoute(
  Effect.map(hostRoot.tag, ({ modelSettings, scope, fs }) => {
    if (scope.level !== 'workspace') return omittedRoute;
    return createMachineApi({ modelSettings, files: fs });
  }),
);

// Optional: the gateway is bound only when remote control is on, and an undefined route is dropped.
const remoteRoute = defineRoute(
  Effect.gen(function* () {
    const { scope } = yield* hostRoot.tag;
    if (scope.level !== 'host') return omittedRoute;
    if (scope.resolve(PO_REMOTE_GATEWAY_CONTRACT) === undefined) return omittedRoute;
    const invocation = yield* PoInvocation;
    return createRemoteApi(
      {
        fetch: (request) => {
          const current = scope.resolve(PO_REMOTE_GATEWAY_CONTRACT);
          if (current === undefined)
            return Promise.resolve(Response.json({ error: 'Remote Control is unavailable.' }, { status: 503 }));
          return current.fetch(request);
        },
      },
      invocation,
    );
  }),
);

// Read per mount: the host binds its owner-only documents, where each session leaves its context detail.
const contextRoute = defineRoute(
  Effect.gen(function* () {
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const path = yield* Path.Path;
    const { homeDirectory } = (yield* PO_SERVER_HOST_CONTRACT).context;
    return createContextPackageApi(() =>
      homeDirectory === undefined
        ? undefined
        : {
            privateDocuments: scope.resolve(PO_PRIVATE_DOCUMENTS_CONTRACT),
            path,
            homeDirectory,
          },
    );
  }),
);

const filesRoute = defineRoute(Effect.map(sessionRoot.tag, ({ fs }) => createSessionFilesApi({ fs })));

const fastCommand = defineServerCommand(
  Effect.map(sessionRoot.tag, ({ t }) => ({
    name: 'fast',
    get description() {
      return t('cli.fast.description', 'Opt this session into Codex priority service (may increase cost)');
    },
    async execute(args: string, context: PoHeadlessExecutionContext) {
      const value = args.trim().toLowerCase();
      if (value !== 'on' && value !== 'off') throw new Error(t('cli.fast.usage', 'Usage: /fast on|off'));
      if (!context.session.setFastMode)
        throw new Error(t('cli.fast.unavailable', 'Fast mode is unavailable in this session'));
      await context.session.setFastMode(value === 'on');
    },
  })),
);

const setupDiagnosticsTool = defineTool(
  Effect.map(sessionRoot.tag, ({ agent, signal: ownerSignal }) =>
    createSetupDiagnosticsTool(
      () => agent.context,
      (signal) => {
        ownerSignal.throwIfAborted();
        agent.assertActive(PACKAGE_NAME);
        if (!(agent.context.selection.state?.['mode'] ?? []).includes('help'))
          // The model reads this refusal; plain thrown text is masked at the tool boundary.
          throw new PoProtocolError({ code: 'invalid', message: 'Help mode is not active.' });
        return signal ? AbortSignal.any([signal, ownerSignal]) : ownerSignal;
      },
    ),
  ),
);

export const poServerPlugin = defineEffectServerPlugin({
  name: PACKAGE_NAME,
  host: { roots: [hostRoot], contributions: { api: [machineRoute, remoteRoute] } },
  workspace: { roots: [], contributions: { api: [workspaceModelsRoute] } },
  session: {
    roots: [sessionRoot],
    contributions: { api: [contextRoute, filesRoute], commands: [fastCommand], tools: [setupDiagnosticsTool] },
  },
});

export default poServerPlugin;
