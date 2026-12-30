import { defaultModelCandidates } from '@agimon-ai/po-provider';
import { codexFeatureAuth, registerCodexOAuth } from '@agimon-ai/po-provider/codex';
import { registerBuiltinModelAdditions } from '@agimon-ai/po-provider/piRuntime';
import type { Api, Model } from '@earendil-works/pi-ai';
import { getAgentDir, loadProjectContextFiles, ModelRuntime, resolveCliModel } from '@earendil-works/pi-coding-agent';

import { PoSessionSetupError } from '../../exports/headless';
import { BACKGROUND_CONTEXT } from '../../exports/platform';
import type { PoModelSettings } from '../../schemas/platform';
import type { ThinkingLevel } from '../../schemas/sessionProtocol';
import type {
  HeadlessModelDependencies,
  HeadlessModelSelection,
  HeadlessSessionHostOptions,
} from '../../systems/main/types/headlessSessionHost';
import { hostTelemetryContext } from '../hostTelemetry';
import { requirePath } from '../platformFiles/path';
import { PO_SESSION_ARTIFACT_DIR, PO_SESSION_TEMP_DIR } from '../sessionFiles';
import type { NodeModelDependencyOverrides } from './type';

export type { HostModelRuntime, NodeModelDependencyOverrides } from './type';

async function resolveModel(
  selection: HeadlessModelSelection,
  modelRuntime: ModelRuntime,
  modelSettings: PoModelSettings,
  overrides: NodeModelDependencyOverrides,
): Promise<{ model: Model<Api>; thinkingLevel?: ThinkingLevel }> {
  const cli = resolveCliModel({
    cliProvider: selection.provider,
    cliModel: selection.model,
    cliThinking: selection.thinking,
    modelRuntime,
  });
  if (cli.error) throw new Error(cli.error);

  // The default tier's models in order, then `models.default`: the first one signed in wins.
  const candidates = cli.model === undefined ? defaultModelCandidates(modelSettings) : [];
  let savedDefault: Model<Api> | undefined;
  let savedThinking: ThinkingLevel | undefined;
  let firstKnown: Model<Api> | undefined;
  for (const candidate of candidates) {
    const model = modelRuntime.getModel(candidate.provider, candidate.id);
    if (model === undefined) continue;
    firstKnown ??= model;
    const available = (await modelRuntime.getAvailable(model.provider)).some(
      (entry) => entry.provider === model.provider && entry.id === model.id,
    );
    if (!available) continue;
    savedDefault = model;
    savedThinking = candidate.thinking;
    break;
  }
  const savedDefaultAvailable = savedDefault !== undefined;
  const fallback = overrides.defaultModel?.();
  const fallbackModel = fallback === undefined ? undefined : modelRuntime.getModel(fallback.provider, fallback.id);
  if (cli.model === undefined && candidates.length > 0 && !savedDefaultAvailable && fallbackModel === undefined) {
    const named = modelSettings.defaultTier === undefined || candidates.every((entry) => entry.source === 'default');
    throw new PoSessionSetupError({
      message: !named
        ? `No model in the ${modelSettings.defaultTier} tier` +
          (modelSettings.default === undefined ? '' : `, nor the default model ${modelSettings.default},`) +
          ` is available. Reconnect a provider or change the default tier in Settings > Providers > Models.`
        : firstKnown === undefined
          ? `The default model ${modelSettings.default} is not offered by its provider. ` +
            `Check that the provider still lists it, or choose another default in Settings > Providers.`
          : `The default model ${modelSettings.default} is not available because its provider is disconnected. ` +
            `Reconnect that provider or choose another default in Settings > Providers.`,
    });
  }
  const configured =
    cli.model ??
    (savedDefaultAvailable ? savedDefault : undefined) ??
    fallbackModel ??
    (await modelRuntime.getAvailable())[0];
  if (configured === undefined) {
    if (overrides.modelRuntime !== undefined)
      throw new PoSessionSetupError({
        message: 'The host offers no signed-in model, so the session cannot start. Sign in to a provider on the host.',
      });
    const agentDir = getAgentDir();
    // A failed availability refresh also leaves the list empty; name it instead of blaming setup.
    const runtimeError = modelRuntime.getError();
    throw new PoSessionSetupError({
      message:
        `No model is configured, so the session cannot start. Connect a provider in Settings > Providers ` +
        `(credentials live in ${agentDir}), then choose a default model there or set models.default in ` +
        `the host config.yaml.` +
        (runtimeError ? `\n\n${runtimeError}` : ''),
    });
  }
  return {
    model: configured,
    thinkingLevel:
      cli.thinkingLevel ??
      selection.thinking ??
      modelSettings.thinking ??
      (configured === savedDefault ? savedThinking : undefined) ??
      (configured === fallbackModel ? fallback?.thinkingLevel : undefined),
  };
}

/** Models from Po's agent directory, the host's model settings, and Pi extensions, as the Node server loads them. */
export async function createNodeModelDependencies(
  options: HeadlessSessionHostOptions,
  overrides: NodeModelDependencyOverrides = {},
): Promise<HeadlessModelDependencies> {
  const path = requirePath(options.platform.path);
  const agentDir = getAgentDir();
  const extensionSupport = options.piExtensions === false ? undefined : overrides.piExtensionSupport;
  // Manifests and skill bodies are read through the session's admitted filesystem.
  const files = options.platform.env(options.cwd);
  const workspaceId = options.workspaceId;
  const resolveSupport = overrides.resolvePiExtensionSupport ?? (() => extensionSupport);
  // Stop and turn-start reach the bound provider bridge through support; an older support simply lacks them.
  const signalProvider = (kind: 'fireAbortRun' | 'fireTurnStart', sessionId: string): void => {
    const support = resolveSupport();
    void support?.[kind]?.(sessionId).catch((error: unknown) =>
      options.onNotice?.(
        `Provider ${kind === 'fireAbortRun' ? 'abort' : 'turn start'} signal failed: ${String(error)}`,
      ),
    );
  };
  const providerEnvironment =
    extensionSupport?.bindProviderSession && workspaceId !== undefined && overrides.modelRuntime === undefined
      ? { ...options.environment }
      : undefined;
  if (providerEnvironment) {
    // A provider process may outlive or serve more than one session. It does not own either session's output paths.
    delete providerEnvironment[PO_SESSION_TEMP_DIR];
    delete providerEnvironment[PO_SESSION_ARTIFACT_DIR];
    Object.freeze(providerEnvironment);
  }
  const modelSettings = options.modelSettings ?? {};
  // Pi extensions load before the model is resolved: an extension that registers a provider
  // (a local Vertex or Bedrock bridge, say) must be in the runtime before the configured default
  // is looked up, or the lookup misses and the session silently falls back to whichever model
  // happens to be first in `getAvailable()`.
  // Provider packages from the host's `providers.packages` load alongside the Po entry, so a
  // provider bridge (a Claude Code bridge, say) is selectable here.
  const piExtensionPaths = [
    ...new Set(
      (await extensionSupport?.resolveProviderPackageEntries({
        cwd: options.cwd,
        agentDir,
        packages: modelSettings.packages,
        ...(options.onNotice === undefined ? {} : { onNotice: options.onNotice }),
      })) ?? [],
    ),
  ];
  // ponytail: a session with project-local providers gets its own runtime so they never leak into the host's;
  // upgrade to an RcMap keyed by the resolved path set if many sessions share one project's providers.
  const host = overrides.hostModelRuntime;
  const shared =
    host !== undefined &&
    host.agentDir === agentDir &&
    host.extensionPaths.length === piExtensionPaths.length &&
    piExtensionPaths.every((entry) => host.extensionPaths.includes(entry))
      ? host.runtime
      : undefined;
  const authPath = path.join(agentDir, 'auth.json');
  const needsOwnRuntime = overrides.modelRuntime === undefined && shared === undefined;
  const modelRuntime =
    overrides.modelRuntime ??
    shared ??
    (await ModelRuntime.create({
      authPath,
      modelsPath: path.join(agentDir, 'models.json'),
      refreshOnCreate: false,
    }));
  if (needsOwnRuntime) {
    registerBuiltinModelAdditions(modelRuntime);
    registerCodexOAuth(modelRuntime, {
      logContext: hostTelemetryContext(options.platform.telemetry),
      ...(overrides.requestedScopes ? { requestedScopes: overrides.requestedScopes } : {}),
      ...(overrides.timingSafeEqual ? { timingSafeEqual: overrides.timingSafeEqual } : {}),
    });
  }
  const featureAuth =
    overrides.modelRuntime === undefined
      ? codexFeatureAuth({
          modelRuntime,
          authPath,
          readAuthFile: async (filePath) => {
            const read = await files.readTextFile(filePath, BACKGROUND_CONTEXT);
            if (!read.ok) return {};
            try {
              const parsed: unknown = JSON.parse(read.value);
              return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
                ? (parsed as Record<string, never>)
                : {};
            } catch {
              return {};
            }
          },
          ...(overrides.requestedScopes ? { requiredScopes: overrides.requestedScopes } : {}),
        })
      : undefined;
  // Each session keeps its own extension instances. The shared host runtime already holds the host preload's
  // providers, so a session does not re-register: that would pin its closures in the host runtime after release.
  // ponytail: host registration uses home as cwd; a provider whose config depends on cwd needs its own runtime.
  // A provider an extension registers later, outside its factory, still lands on the shared runtime and outlives
  // the session; route late registrations through a per-session overlay if a provider bridge ever does that.
  const piExtensions = await extensionSupport?.preload({
    cwd: options.cwd,
    agentDir,
    models: modelRuntime,
    extensionPaths: piExtensionPaths,
    files,
    registerProviders: modelRuntime !== shared,
    ...(options.onNotice === undefined ? {} : { onNotice: options.onNotice }),
  });
  const readProjectContextFiles = () => loadProjectContextFiles({ cwd: options.cwd, agentDir });
  const projectContextFiles = readProjectContextFiles();
  return {
    agentDir,
    modelRuntime,
    ...(featureAuth === undefined ? {} : { featureAuth }),
    projectContextFiles,
    reloadProjectContextFiles: readProjectContextFiles,
    resolveModel: (selection) => resolveModel(selection, modelRuntime, modelSettings, overrides),
    ...(piExtensions === undefined ? {} : { piExtensions }),
    ...(workspaceId !== undefined && providerEnvironment
      ? {
          bindProviderSession: (sessionId, laneFiles, requestToken) => {
            if (laneFiles.id !== 'node:local' || !path.isAbsolute(laneFiles.cwd)) return undefined;
            // A host reload can retire the preload's service while this session is still open.
            const support = resolveSupport();
            if (!support?.bindProviderSession)
              throw new PoSessionSetupError({ message: 'Pi extension support is unavailable.' });
            return support.bindProviderSession(sessionId, {
              workspaceId,
              environment: providerEnvironment,
              homeDirectory: options.configHomeDirectory ?? options.platform.homeDirectory,
              cwd: laneFiles.cwd,
              filesystemId: laneFiles.id,
              files: laneFiles,
              requestToken,
            });
          },
          providerLifecycle: {
            abortRun: (sessionId) => signalProvider('fireAbortRun', sessionId),
            turnStart: (sessionId) => signalProvider('fireTurnStart', sessionId),
          },
        }
      : {}),
  };
}
