import { loadTokenCounter } from '@agimon-ai/po-agent/tokenCount';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { Effect } from 'effect';

import {
  PO_CHILD_SESSION_MCP_TOOL_CONTRACT,
  PO_CHILD_SESSION_MCP_TOOL_SERVICE,
  PO_CHILD_SESSION_HOOKS_CONTRACT,
} from '../../../exports/childSession';
import { registerPoSessionEnvironment } from '../../../exports/extensionRunnerHost';
import type { PoHeadlessSelection } from '../../../exports/headless';
import type { PoSessionContext } from '../../../exports/hubChannel';
import type { PoMcpSkill, PoMcpUiResource } from '../../../exports/mcpFacet';
import { PO_AGENT_MODEL_ENTRY_TYPE } from '../../../schemas/agentModel';
import { PO_LANG_CONTRACT } from '../../../schemas/lang';
import { isTimeZone, type PersonTimeZone, type PoPersonTimeZone } from '../../../schemas/personTimeZone';
import { createDirectHarnessRuntime } from '../../../server/directHarnessRuntime';
import { removeContextDetail } from '../../../services/contextDetailStore';
import {
  findRetiredSessionEntries,
  PO_CONTEXT_ENTRY_TYPE,
  RETIRED_SESSION_NOTICE,
} from '../../../services/contextProjection';
import { createHeadlessClient } from '../../../services/headlessClient';
import { runWithHostTelemetry } from '../../../services/hostTelemetry';
import { createNodeModelDependencies } from '../../../services/nodeModelDependencies';
import { piAgentDirectory } from '../../../services/piSettings/core';
import { requirePath } from '../../../services/platformFiles/path';
import {
  PO_SESSION_ARTIFACT_DIR,
  PO_SESSION_TEMP_DIR,
  prepareSessionEnvironment,
} from '../../../services/sessionFiles';
import { findNewestDurableEntry } from '../../../services/transcriptPages';
import type { SessionFrame } from '../../../types/server/session';
import type { SessionSkillDescriptor, SessionUiResourceDescriptor } from '../../../types/server/sessionToolSurface';
import {
  composeChildSessionHooks,
  createPoChildSessionHookRegistry,
  createHeadlessChildSessionServiceProvider,
} from '../../child/adapters/headlessChildSessionService';
import type { HeadlessSessionHost, HeadlessSessionHostOptions } from '../types/headlessSessionHost';
import { sessionForkService } from './headlessForkTools';
import { createSessionHostApi } from './headlessSessionApi';
import { formatProjectContext, repositoryInstructions, readWorkflowInstructions } from './headlessSessionComposition';
import { createExecutionContext, createSessionCodexBackend } from './headlessSessionExecution';
import {
  type AnyRecord,
  type AppliedSessionTool,
  createFailureReporter,
  normalizeError,
  restoreHeadlessSelection,
  eventHook,
  validateHeadlessLaunch,
} from './headlessSessionHostSupport';
import { attachSessionLifecycle, sessionLifecycle } from './headlessSessionLifecycle';
import { createMcpSurfaceClosures } from './headlessSessionMcp';
import { createPackageClosures } from './headlessSessionPackages';
import { createSessionPreparation } from './headlessSessionPreparation';
import { createPromptClosures } from './headlessSessionPrompt';
import { createRuntimeOptions } from './headlessSessionRuntimeOptions';
import { createSessionServices } from './headlessSessionServices';
import type { HeadlessSessionState } from './headlessSessionState';
import { createSessionSurfaces } from './headlessSessionSurfaces';
import { bindSessionSwitch } from './headlessSessionSwitch';
import { childParentTools, createToolSurfaceClosures } from './headlessSessionTools';
import { createSelectionCommand } from './selectionCommand';

export {
  RETIRED_COMMANDS,
  promptSection,
  systemPromptSectionKeys,
  restoreHeadlessSelection,
  toolAdapter,
} from './headlessSessionHostSupport';

/**
 * Its Pi extensions run in the server's process, so the session's admitted environment is
 * registered under its id for them to read instead of `process.env`, and released with it.
 */
export async function createHeadlessSessionHost(options: HeadlessSessionHostOptions): Promise<HeadlessSessionHost> {
  validateHeadlessLaunch(options);
  const initialEnvironment = options.environment;
  let releaseEnvironment: (() => void) | undefined;
  try {
    options = { ...options, environment: await prepareSessionEnvironment(options) };
    releaseEnvironment = registerPoSessionEnvironment(options.sessionId, options.environment);
    return await composeHeadlessSessionHost(options, releaseEnvironment);
  } catch (error) {
    removeContextDetail(options.platform, options.sessionId, options.environment);
    if (initialEnvironment !== options.environment)
      removeContextDetail(options.platform, options.sessionId, initialEnvironment);
    releaseEnvironment?.();
    throw normalizeError(error);
  }
}

async function composeHeadlessSessionHost(
  options: HeadlessSessionHostOptions,
  releaseEnvironment: () => void,
): Promise<HeadlessSessionHost> {
  const retention = options.environment.PI_CACHE_RETENTION;
  const launch = options.launch ?? {};
  const hostCrypto = options.platform.hostCrypto;
  const models = await (options.modelDependencies
    ? options.modelDependencies(options)
    : createNodeModelDependencies(
        options,
        hostCrypto ? { timingSafeEqual: (left, right) => hostCrypto.timingSafeEqual(left, right) } : undefined,
      ));
  const { agentDir } = models;
  // The harness and tools hold this reference for their lifetime. Switch its delegate only
  // after the isolated registry is ready, never mutating the host's shared routes.
  let registry = models;
  const modelRuntime = models.detachProviders
    ? new Proxy(models.modelRuntime, {
        get(_target, key) {
          const current = registry.modelRuntime;
          const value: unknown = Reflect.get(current, key);
          return typeof value === 'function' ? value.bind(current) : value;
        },
      })
    : models.modelRuntime;
  const { platform } = options;
  const path = requirePath(platform.path);
  // Every mutable local the session's closures share, built once and read and written through by them all.
  const shared = {
    cacheRetention: retention === 'long' || retention === 'none' ? retention : 'short',
    options,
    models,
    modelRuntime,
    platform,
    releaseEnvironment,
    mcpServiceRoot: undefined,
  } as HeadlessSessionState;
  const reportFailure = createFailureReporter(options.onNotice, options.platform.telemetry);
  // A workflow's own instructions replace the AGENTS.md files Pi discovered for its step.
  const workflowInstructions = options.workflowContext?.instructions;
  const projectContextFiles =
    workflowInstructions === undefined
      ? models.projectContextFiles
      : [
          {
            path: workflowInstructions,
            content: await readWorkflowInstructions(platform, options.cwd, workflowInstructions),
          },
        ];
  const instructions = await repositoryInstructions(platform, options.repoRoot, agentDir, projectContextFiles);
  type ProviderConfig = ReturnType<typeof modelRuntime.getRegisteredProviderConfig>;
  const applied = new Map<string, { baseUrl: string; previous: ProviderConfig }>();
  const reconcileProviders = async (selection: PoHeadlessSelection, signal?: AbortSignal): Promise<void> => {
    const next = new Map<string, string>();
    for (const override of options.providerOverrides?.(selection) ?? []) {
      if (!override.name.trim() || override.name !== override.name.trim())
        throw new Error('Invalid native provider identity.');
      const url = new URL(override.baseUrl);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
        throw new Error('Invalid native provider base URL.');
      // Legacy registration deletes a same-name native provider. Native auth/stream wins.
      if (!modelRuntime.getRegisteredNativeProvider(override.name)) next.set(override.name, override.baseUrl);
    }
    if (next.size > 0 && registry.detachProviders) registry = await registry.detachProviders();
    signal?.throwIfAborted();
    for (const [name, route] of applied) {
      if (next.has(name)) continue;
      if (!modelRuntime.getRegisteredNativeProvider(name)) {
        modelRuntime.unregisterProvider(name);
        if (route.previous) modelRuntime.registerProvider(name, route.previous);
      }
      applied.delete(name);
    }
    for (const [name, baseUrl] of next) {
      const route = applied.get(name);
      if (route?.baseUrl === baseUrl) continue;
      const previous = route ? route.previous : modelRuntime.getRegisteredProviderConfig?.(name);
      modelRuntime.registerProvider(name, { baseUrl });
      applied.set(name, { baseUrl, previous });
    }
  };
  await reconcileProviders(options.selection, options.startupSignal);
  try {
    await options.registerModelProviders?.(modelRuntime);
  } catch (error) {
    reportFailure('Consumer model providers failed to register', error);
  }
  const resolved = await registry.resolveModel(launch);
  const reportedToolErrors = new Set<string>();
  shared.promptPreparationFailed = false;
  shared.promptPreparationError = undefined;
  shared.headlessReady = false;
  shared.preparation = createSessionPreparation(shared);
  shared.admissionLifecycle = new AbortController();
  shared.admissionOpen = false;
  shared.admissionListeners = new Set();
  shared.canAdmit = () =>
    !shared.disposed &&
    shared.preparation.phase === 'ready' &&
    !shared.runtime.storageQuarantined &&
    shared.headlessReady &&
    !shared.promptPreparationFailed &&
    shared.headlessHost?.status.ready === true;
  shared.notifyAdmission = () => {
    if (!shared.admissionOpen || !shared.canAdmit()) return;
    for (const notify of shared.admissionListeners) notify();
  };
  shared.sessionStarted = false;
  // Guidance for the tools currently applied, refreshed by applyTools so a mode
  // switch adds and removes its tools' prompt text with the tools themselves.
  shared.toolGuidance = [];
  const initialSystemPrompt = [launch.systemPrompt, ...(launch.appendSystemPrompt ?? [])].filter(Boolean).join('\n\n');
  // Re-read at a tool boundary by refreshProjectContext; prompt composition reads shared.projectContextBlock.
  const projectContextBlock = formatProjectContext(projectContextFiles);
  const workingDirectoryLine = `Current working directory: ${options.cwd.replace(/\\/g, '/')}`;
  // The person's zone, never the server's: Po may run far from them. Their profile's own zone wins.
  shared.deviceTimeZone = undefined;
  shared.profileTimeZone = undefined;
  shared.deviceLocale = undefined;
  shared.deviceColorScheme = undefined;
  const readPersonTimeZone = (): PersonTimeZone | undefined =>
    shared.profileTimeZone !== undefined
      ? { timeZone: shared.profileTimeZone, source: 'profile' }
      : shared.deviceTimeZone !== undefined
        ? { timeZone: shared.deviceTimeZone, source: 'device' }
        : undefined;
  const personTimeZone: PoPersonTimeZone = {
    read: readPersonTimeZone,
    setProfile(timeZone) {
      shared.profileTimeZone = isTimeZone(timeZone) ? timeZone : undefined;
    },
  };
  const countTokens = await loadTokenCounter();
  shared.promptSnapshot = undefined;
  shared.promptTexts = {};
  Object.assign(shared, {
    reportFailure,
    instructions,
    resolved,
    reportedToolErrors,
    initialSystemPrompt,
    projectContextBlock,
    workingDirectoryLine,
    readPersonTimeZone,
    personTimeZone,
    countTokens,
  });
  const prompt = createPromptClosures(shared);
  /** The last prompt a turn actually built, once one has. */
  shared.builtSystemPrompt = undefined;
  const selectionCommand = createSelectionCommand(platform.asyncContext);
  // Declared before the runtime, whose constructor already reads the prompt section list.
  shared.headlessHost = undefined;
  shared.selectionCommand = selectionCommand;
  const runtime = await createDirectHarnessRuntime(createRuntimeOptions(shared, prompt));
  // The runtime already holds the history lease. A storage failure while opening must
  // release it, or every retry of this session id fails on the stale lease.
  const opened = await (async () => {
    await runtime.updateSessionMetadata({
      workspaceRoot: options.repoRoot,
      execution: JSON.stringify({
        cwd: options.cwd,
        repoRoot: options.repoRoot,
        workspaceId: options.workspaceId,
        groupingRoot: options.groupingRoot ?? options.repoRoot,
        parentSessionId: options.parentSessionId,
        sessionProvenance: options.sessionProvenance,
        interaction: options.interaction,
        files: {
          agentDirectory: path.resolve(piAgentDirectory(options.environment, platform.homeDirectory, path)),
          ...(options.environment[PO_SESSION_TEMP_DIR] === undefined
            ? {}
            : { temporaryDirectory: options.environment[PO_SESSION_TEMP_DIR] }),
          ...(options.environment[PO_SESSION_ARTIFACT_DIR] === undefined
            ? {}
            : { artifactDirectory: options.environment[PO_SESSION_ARTIFACT_DIR] }),
        },
      }),
    });
    const selected = (await runtime.readAgentSelection()).model;
    const model = selected ? modelRuntime.getModel(selected.provider, selected.id) : undefined;
    const latest = await findNewestDurableEntry(
      runtime.scanEntries.bind(runtime),
      BACKGROUND_CONTEXT,
      (entry) => entry.type === 'custom' && entry.customType === PO_CONTEXT_ENTRY_TYPE,
    );
    const entries = (latest ? [latest] : []) as unknown as AnyRecord[];
    return { model, entries };
  })().catch(async (error: unknown) => {
    await runtime
      .dispose()
      .catch((disposeError: unknown) => reportFailure('Session runtime failed to close', disposeError));
    throw normalizeError(error);
  });
  shared.currentModel = opened.model;
  // Last journaled po-agent-model projection; a model_select naming the same model is noise.
  shared.publishedAgentModel = undefined;
  // One frozen baseline, shared by every surface this session exposes.
  const sessionContext: PoSessionContext | undefined =
    options.workspaceId === undefined
      ? undefined
      : Object.freeze({
          sessionId: runtime.sessionId,
          workspaceId: options.workspaceId,
          workspaceRoot: options.groupingRoot ?? options.repoRoot,
          checkoutRoot: options.repoRoot,
          cwd: options.cwd,
          ...(options.parentSessionId === undefined ? {} : { parentSessionId: options.parentSessionId }),
          ...(options.sessionProvenance === undefined ? {} : { provenance: options.sessionProvenance }),
          ...(options.interaction === undefined ? {} : { interaction: options.interaction }),
        });
  const entries = opened.entries;
  const listeners = new Set<(frame: SessionFrame) => void>();
  const selectionListeners = new Set<(selection: PoHeadlessSelection) => void>();
  const backgroundWorkListeners = new Set<(active: boolean | null) => void>();
  shared.backgroundWorkActive = null;
  shared.backgroundWorkBinding = undefined;
  shared.latestSelection = options.selection;
  const initialSelection = restoreHeadlessSelection(entries, options.selection);
  shared.requestedProfile = options.requestedProfile;
  shared.mcpLifecycle = new AbortController();
  const chatgptLifecycle = new AbortController();
  shared.piHost = undefined;
  shared.client = undefined;
  shared.disposed = false;
  shared.disposePromise = undefined;
  shared.closeReason = undefined;
  shared.publishComposition = async () => {
    throw new Error('Direct headless composition publisher is not installed.');
  };
  Object.assign(shared, {
    runtime,
    sessionContext,
    entries,
    listeners,
    selectionListeners,
    backgroundWorkListeners,
    initialSelection,
    chatgptLifecycle,
  });
  const services = createSessionServices(shared);
  shared.switchBinding = bindSessionSwitch(shared, services, prompt);
  const { emitFrame } = services;
  // The model-visible package tools of the latest surface that a subagent may borrow, run as `caller: 'child'`.
  shared.childRun = platform.asyncContext!.create();
  shared.appliedChildTools = [];
  shared.bindChildTools = () => shared.appliedChildTools;
  const childHookRegistry = createPoChildSessionHookRegistry();
  const childSessionProvider = (options.childSessions ?? createHeadlessChildSessionServiceProvider)({
    warnChild: (message: string, error: unknown) =>
      runWithHostTelemetry(platform.telemetry, Effect.logWarning(message, error)),
    runtime,
    cwd: options.cwd,
    fs: platform.env(options.cwd),
    path,
    ...(platform.spawnProcess === undefined ? {} : { spawn: platform.spawnProcess }),
    subscribeMcpTool: (listener) => {
      // Provider notifications can arrive mid-selection, before the parent grants are readable.
      const unwatch = shared.mcpServiceRoot?.watch(PO_CHILD_SESSION_MCP_TOOL_SERVICE, listener);
      const unsubscribe = shared.headlessHost?.subscribeSelection(() => listener());
      return () => {
        unsubscribe?.();
        unwatch?.();
      };
    },
    hooks: () => {
      if (shared.disposed || !shared.headlessReady || !shared.headlessHost?.status.ready)
        throw new Error('Headless capabilities are not installed.');
      return composeChildSessionHooks(
        [shared.mcpServiceRoot?.resolve(PO_CHILD_SESSION_HOOKS_CONTRACT), ...childHookRegistry.list()],
        options.onNotice,
      );
    },
    mcpTool: () => {
      if (shared.disposed || !shared.headlessReady || !shared.headlessHost?.status.ready) return undefined;
      return shared.mcpServiceRoot?.resolve(PO_CHILD_SESSION_MCP_TOOL_CONTRACT);
    },
    parentTools: () => childParentTools(shared),
    agentSpecResolver: async (spec) => {
      if (shared.disposed || !shared.headlessHost) return {};
      return shared.headlessHost.resolveChildSpec(spec);
    },
    ...(options.childTurnSemaphore === undefined ? {} : { turnSemaphore: options.childTurnSemaphore }),
  });
  const ephemeralForkService = sessionForkService(shared);
  Object.assign(shared, { childHookRegistry, childSessionProvider, ephemeralForkService });
  const executionContext = attachSessionLifecycle(createExecutionContext(shared, services), sessionLifecycle(shared));
  const codexBackend = createSessionCodexBackend(shared, services);

  shared.client = createHeadlessClient({
    appendCustomEntry: async (type, data) => {
      await runtime.appendCustomEntry(type, data);
    },
    emitFrame,
  });
  // notify journals the notice, so a client that attaches later still sees it once.
  if (findRetiredSessionEntries(entries))
    void shared.client.client.notify({
      body:
        shared.mcpServiceRoot
          ?.resolve(PO_LANG_CONTRACT)
          ?.t(
            shared.deviceLocale,
            'core.notifications.retiredSession',
            'This session was saved by an older Po. Its preset and modes were not restored. Choose them again with /preset and /mode.',
          ) ?? RETIRED_SESSION_NOTICE,
      level: 'warning',
    });

  const unsubscribePresentation = runtime.onPresentationFrame(emitFrame);
  shared.logicalRunActive = false;
  shared.runMessages = [];
  shared.requiredServerPackages = [];
  shared.installedServerPackages = [];
  const unsubscribeEvents = runtime.onEvent(async (event, _context) => {
    if ((event.type === 'run_start' || event.type === 'run_resume') && !shared.logicalRunActive) {
      shared.logicalRunActive = true;
      shared.runMessages = [];
    }
    if (event.type === 'message_end' && event.runId !== undefined) shared.runMessages.push(event.message);
    if (event.type === 'run_end' && !event.successorActive) {
      const messages = shared.runMessages;
      shared.runMessages = [];
      const ended = shared.logicalRunActive;
      shared.logicalRunActive = false;
      if (ended && shared.headlessHost?.status.ready) await shared.headlessHost.dispatchHook('agent_end', { messages });
    }
    if (event.type === 'config_update' && event.property === 'model') {
      const selected = (await runtime.readAgentSelection()).model;
      shared.currentModel = selected ? modelRuntime.getModel(selected.provider, selected.id) : undefined;
      if (shared.headlessHost !== undefined && shared.currentModel !== undefined && shared.headlessHost.status.ready) {
        await shared.headlessHost.dispatchHook('model_select', {
          model: shared.currentModel,
        });
        // Clients get no wire event for a model chosen inside the agent (plan mode's planning
        // model), so journal it on the entry_appended road the dashboard footer folds.
        const projection = { provider: shared.currentModel.provider, id: shared.currentModel.id };
        const serialized = JSON.stringify(projection);
        if (serialized !== shared.publishedAgentModel) {
          shared.publishedAgentModel = serialized;
          await runtime.appendCustomEntry(PO_AGENT_MODEL_ENTRY_TYPE, projection);
        }
      }
    }
    const hook = event.type === 'run_end' && event.successorActive ? undefined : eventHook(event.type);
    if (shared.headlessHost !== undefined && hook !== undefined && shared.headlessHost.status.ready)
      await shared.headlessHost.dispatchHook(
        hook,
        event.type === 'navigation_start' ? { ...event, status: 'started' } : (event as unknown as AnyRecord),
      );
  });

  // Keep the last package tools so Pi restriction changes can rebuild the surface without a reload.
  shared.appliedPackageTools = [];
  shared.admittedTools = { packages: new Map(), pi: [] };
  shared.appliedSessionTools = new Map<string, AppliedSessionTool>();
  // Package tool descriptions as last applied. A live getter (code mode's catalog) can drift from these.
  shared.appliedDescriptions = new Map();
  shared.appliedSkills = new Map<string, { descriptor: SessionSkillDescriptor; content: string }>();
  shared.surfaceRevision = 0;
  shared.toolSurfaceReady = false;
  shared.toolReapplyQueued = false;
  shared.mcpSurfaceRevision = 0;
  shared.mcpSurfaceReady = false;
  shared.appliedMcpCapabilities = [];
  shared.appliedMcpUnavailable = [];
  shared.appliedMcpTools = new Map<string, AppliedSessionTool>();
  shared.appliedMcpSkills = new Map<string, { descriptor: SessionSkillDescriptor; skill: PoMcpSkill }>();
  shared.appliedMcpUiResources = new Map<
    string,
    { descriptor: SessionUiResourceDescriptor; resource: PoMcpUiResource }
  >();
  shared.mcpRefreshQueued = false;
  const mcp = createMcpSurfaceClosures(shared, services);
  const tools = createToolSurfaceClosures(shared);
  shared.toolLine = Promise.resolve();
  shared.admittedToolSurface = undefined;
  // Replaced by reloadPackages; the first selection gates on the list the session opened with.
  shared.candidates = options.candidates;
  const packages = createPackageClosures(
    shared,
    prompt,
    executionContext,
    codexBackend,
    mcp,
    tools,
    reconcileProviders,
  );
  Object.assign(shared, { unsubscribePresentation, unsubscribeEvents });
  const surfaces = createSessionSurfaces(shared, prompt, services);
  const { toolSurface } = surfaces;
  shared.stop = surfaces.stop;

  shared.admittedToolSurface = {
    readSurface: () => toolSurface.readSurface(),
    invokeTool: (invocation) => toolSurface.invokeTool(invocation),
  };
  return createSessionHostApi(shared, services, packages, surfaces);
}
