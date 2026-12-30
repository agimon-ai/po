import { PoHeadlessHost } from '@agimon-ai/po-core/headless';
import { PO_MCP_PROJECTION_CONTRACT } from '@agimon-ai/po-core/mcpProjection';
import { PO_MODEL_PROMPTS_CONTRACT } from '@agimon-ai/po-core/modelPrompts';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { defineRoot, defineService, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { PO_FS_CONTRACT, PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect, Path } from 'effect';
import { Digest } from 'effect/crypto';

import {
  PO_CONFIG_CHANGED_EVENT,
  PO_CONFIG_CONTRACT,
  PO_GLOBAL_CONFIG_WRITER_CONTRACT,
  PO_HOST_CONFIG_CONTRACT,
  PO_REVIEW_CONFIG_CONTRACT,
  PO_SAVED_CONFIG_CONTRACT,
  PO_SESSION_CONFIG_STORE_CONTRACT,
  PO_WORKSPACE_CONFIG_CONTRACT,
} from '../../../../schemas/configContract';
import { createConfigRuntime } from '../../../../services/configRuntime';
import { createConfigStore, unavailableConfigStore } from '../../../../services/configStore';
import { createModelPromptService } from '../../../../services/modelPrompts';
import { createPromptLayers } from '../../../../services/promptLayers';
import { PO_READINESS_CONTRACT } from '../../../../services/readiness';
import { createReviewConfigService } from '../../../../services/reviewConfig';
import {
  readAdmittedPoConfig,
  refreshPoConfigSettings,
  replacePoConfigContext,
} from '../../../../services/sessionConfig';
import { readSessionConfigOverrides } from '../../../../services/sessionConfigLayer';
import { readStoryConsent } from '../../../../services/storyCandidates/consent';
import { ConfigWorkspaceEngine } from '../../../../services/workspaceEngine';
const buildReviewConfig = Effect.gen(function* () {
  const agent = yield* PoHeadlessHost;
  const { environment, configEnvironment, configHomeDirectory } = agent.context;
  const scope = yield* PO_SERVER_SCOPE_CONTRACT;
  const fs = yield* PO_FS_CONTRACT;
  const path = yield* Path.Path;
  const service = createReviewConfigService({
    parseReview: (yield* ConfigWorkspaceEngine).parseReview,
    fs,
    async readStoryConsent() {
      const host = scope.resolve(PO_HOST_CONFIG_CONTRACT);
      return host && readStoryConsent(fs, host, path);
    },
    path,
    digest: yield* Digest.Digest,
    invocation: yield* PoInvocation,
    environment: configEnvironment ? { ...environment, PO_HOME: configEnvironment.PO_HOME } : environment,
    workspaceRoot: agent.context.configRoot ?? agent.context.cwd,
    homeDirectory: configHomeDirectory ?? environment.HOME,
    // readAdmittedPoConfig excludes workspace feature overrides until trust is established.
    getTrustedFeatureSources: () => ({
      host: scope.resolve(PO_CONFIG_CONTRACT)?.getSnapshot().settings.review?.features,
    }),
    getConfigService: () => scope.resolve(PO_CONFIG_CONTRACT),
  });
  yield* Effect.addFinalizer(() => Effect.sync(() => service.dispose()));
  return service;
});

/**
 * One prompt service per session. Overrides come from the raw host file (the person's own) and this session's
 * workspace file, resolved late because the saved-config services may bind after this root.
 */
const buildModelPrompts = Effect.gen(function* () {
  const agent = yield* PoHeadlessHost;
  const host = yield* PO_SERVER_HOST_CONTRACT;
  const scope = yield* PO_SERVER_SCOPE_CONTRACT;
  const fs = yield* PO_FS_CONTRACT;
  const path = yield* Path.Path;
  const { environment, configHomeDirectory } = agent.context;
  const layers = createPromptLayers({
    path,
    fs,
    ioContext: BACKGROUND_CONTEXT,
    host: () => scope.resolve(PO_SAVED_CONFIG_CONTRACT)?.host ?? scope.resolve(PO_HOST_CONFIG_CONTRACT),
    workspace: () => scope.resolve(PO_SAVED_CONFIG_CONTRACT)?.workspace ?? scope.resolve(PO_WORKSPACE_CONFIG_CONTRACT),
  });
  // Config writes need a home directory and a filesystem that can write; hosts without either only read.
  const writable = Boolean(configHomeDirectory ?? environment.HOME) && typeof fs.writeFile === 'function';
  return createModelPromptService({
    templates: (yield* ConfigWorkspaceEngine).templates,
    layers,
    writable,
    warn: (message) => host.context.onNotice(message),
  });
});

/**
 * The session's hierarchical store: journal overrides over workspace, host and global. Any committed write this
 * session hears, its own or one relayed from above, refreshes `PO_CONFIG_CONTRACT` with the overrides on top.
 */
const buildSessionConfigStore = Effect.gen(function* () {
  const host = yield* PO_SERVER_HOST_CONTRACT;
  const agent = yield* PoHeadlessHost;
  const scope = yield* PO_SERVER_SCOPE_CONTRACT;
  const fs = yield* PO_FS_CONTRACT;
  const path = yield* Path.Path;
  const engine = yield* ConfigWorkspaceEngine;
  const execution = agent.context;
  const { environment, configEnvironment, configHomeDirectory } = execution;
  const homeDirectory = configHomeDirectory ?? environment?.HOME;
  if (!homeDirectory) return unavailableConfigStore('session', 'Missing admitted session configuration context.');
  const harnessRoot = () => scope.resolve(PO_CONFIG_CONTRACT)?.getSnapshot().harness.root;
  const refresh = async () => {
    const service = scope.resolve(PO_CONFIG_CONTRACT);
    if (!service) return;
    const current = () => scope.resolve(PO_CONFIG_CONTRACT)?.generation === service.generation;
    const sessionOverrides = await readSessionConfigOverrides(execution.session);
    if (!current()) return;
    replacePoConfigContext(service, { ...service.getSnapshot(), sessionOverrides });
    await refreshPoConfigSettings(
      service,
      () => readAdmittedPoConfig(fs, execution, harnessRoot(), undefined, path, engine),
      current,
    );
  };
  scope.own(
    scope.on(PO_CONFIG_CHANGED_EVENT, () => {
      void refresh().catch((error) => {
        host.context.onNotice(`[po-config] Settings kept the last good copy: ${String(error)}`);
      });
    }),
  );
  return createConfigStore({
    onNotice: (message) => host.context.onNotice(message),
    path,
    level: 'session',
    fs,
    context: BACKGROUND_CONTEXT,
    homeDirectory,
    // The admitted locator wins over the profile environment, as readAdmittedPoConfig reads it.
    environment: configEnvironment ? { ...environment, PO_HOME: configEnvironment.PO_HOME } : (environment ?? {}),
    workspaceRoot: () => harnessRoot() ?? execution.configRoot ?? execution.cwd,
    journal: execution.session,
    globalWriter: () => scope.resolve(PO_GLOBAL_CONFIG_WRITER_CONTRACT),
    // Upward: this session refreshes, the workspace and host relay their own layers to siblings.
    publish: (change) => scope.emit(PO_CONFIG_CHANGED_EVENT, change),
    follow: (listener) => scope.on(PO_CONFIG_CHANGED_EVENT, listener),
  });
});

const readiness = defineService(
  PO_READINESS_CONTRACT,
  Effect.gen(function* () {
    const agent = yield* PoHeadlessHost;
    const fs = yield* PO_FS_CONTRACT;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const runtime = yield* createConfigRuntime(scope, agent.context, fs, yield* ConfigWorkspaceEngine);
    scope.own(runtime.dispose);
    // A generation can lose its filesystem while the mount is waiting on readiness.
    const stopFs = scope.follow(PO_FS_CONTRACT, () => () => void runtime.dispose());
    scope.own(stopFs);
    // Pi previously awaited the barrier, then reported handler errors and continued.
    // Keep that degraded outcome, observable through readiness and notification.
    yield* runtime.ready.pipe(
      Effect.tap((ready) => Effect.annotateCurrentSpan('config.outcome', ready ? 'ready' : 'degraded')),
      Effect.asVoid,
      Effect.withSpan('po_config.initialize', {}, { captureStackTrace: false }),
    );
    return runtime.readiness;
  }),
);
export default defineRoot(Effect.void, {
  id: '@agimon-ai/po-config/session',
  exclusive: true,
  inject: [PoHeadlessHost, PO_FS_CONTRACT, ConfigWorkspaceEngine],
  // A degraded session publishes neither snapshot.
  publishes: [PO_CONFIG_CONTRACT, PO_MCP_PROJECTION_CONTRACT],
  services: [
    readiness,
    defineService(PO_REVIEW_CONFIG_CONTRACT, buildReviewConfig),
    defineService(PO_MODEL_PROMPTS_CONTRACT, buildModelPrompts),
    defineService(PO_SESSION_CONFIG_STORE_CONTRACT, buildSessionConfigStore),
  ],
});
