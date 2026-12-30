import { createAssistantMessageEventStream, isContextOverflow, type Model, type Api } from '@earendil-works/pi-ai';
import { clampMaxTokensToContext } from '@earendil-works/pi-ai/api/simple-options';

import { PO_CODEMODE_CATALOG_CONTRACT, PO_CODEMODE_SERVICE } from '../../../exports/codemode';
import type { PoHeadlessExecutionContext, PoHeadlessSelection } from '../../../exports/headless';
import { PO_ISOLATE_CONTRACT } from '../../../schemas/hostServiceContracts';
import { trustedAssistantReaders } from '../../../schemas/hubChannelSelection';
import { PO_MODEL_TIERS_CONTRACT } from '../../../schemas/modelTiers';
import { SESSION_ASSISTANT_CHANGED_FRAME } from '../../../schemas/sessionProtocol';
import { summarize } from '../../../services/piSummary';
import type { AgentMessage } from '../../../types/server/directHarnessRuntime';
import { createModeSwitchView } from './headlessHostSupport';
import { sessionAdmission } from './headlessSessionAdmission';
import {
  checkpointMessageOptions,
  appendInformational,
  customEntryWrites,
  historyReads,
} from './headlessSessionHistory';
import {
  type AnyRecord,
  normalizeError,
  isRecord,
  assertJsonMessageData,
  MAX_MESSAGE_CHARACTERS,
  MAX_CANONICAL_MESSAGE_CHARACTERS,
  boundedJsonCopy,
  isSummaryMessage,
  modelMetadata,
  summaryError,
  summaryProviderError,
} from './headlessSessionHostSupport';
import type { SessionServices } from './headlessSessionServices';
import type { HeadlessSessionState } from './headlessSessionState';
import { sessionModelControls, switchSummaryInput } from './headlessSessionSwitch';
import { childExecutionBinding } from './headlessSessionTools';

export { createSessionCodexBackend } from './headlessSessionAdmission';

/** The execution context packages see for a selection. */
export function createExecutionContext(shared: HeadlessSessionState, services: SessionServices) {
  const { options, runtime, sessionContext, modelRuntime } = shared;
  const modeSwitch = createModeSwitchView(shared.platform.asyncContext);
  const { readAppliedContext, settleHost, completeAuxiliaryModel, entriesNewestFirst, informationalMessage } = services;
  const assertReady = () => {
    if (!shared.canAdmit()) throw new Error('Headless capability preparation is not ready.');
  };
  // All selection snapshots share one session outbox and recovery listener.
  const admission = sessionAdmission(shared, services, assertReady);
  const executionContext = (selection: PoHeadlessSelection): PoHeadlessExecutionContext => ({
    cwd: options.cwd,
    ...childExecutionBinding(shared),
    currentChildRun: () => {
      const lane = shared.childRun.current();
      if (lane) return lane.parentSessionId === runtime.sessionId ? lane : undefined;
      return options.childRun?.runId === runtime.sessionId ? options.childRun : undefined;
    },
    readRuntimeSetup: () => {
      const snapshot = readAppliedContext(shared.mcpLifecycle.signal);
      const loaded = shared.mcpServiceRoot?.loadedPackages();
      if (!loaded) throw new Error('Loaded session package identities are unavailable.');
      const isolate = shared.mcpServiceRoot?.resolve(PO_ISOLATE_CONTRACT);
      const namespaces =
        shared.mcpServiceRoot && isolate
          ? (shared.mcpServiceRoot.resolve(PO_CODEMODE_CATALOG_CONTRACT)?.list() ?? []).filter(
              (namespace) => isolate.liveObjects || namespace.portable === true,
            )
          : [];
      return {
        revision: snapshot.session.revision,
        selection: { ...snapshot.selection, modes: snapshot.selection.modes ?? [] },
        persona: snapshot.persona,
        packages: loaded.filter((entry) => shared.headlessHost!.isSourceActive(entry.packageName)),
        capabilities: [
          ...shared
            .headlessHost!.inspectCapabilities()
            .capabilities.filter((entry) => entry.active)
            .map(({ source, name, kind }) => ({ source, name, kind })),
          ...namespaces.map(({ name, declarations }) => ({
            source: PO_CODEMODE_SERVICE,
            name,
            kind: 'namespace' as const,
            declarations,
          })),
        ],
      };
    },
    repoRoot: options.repoRoot,
    ...(options.configRoot === undefined ? {} : { configRoot: options.configRoot }),
    ...(options.configHomeDirectory === undefined ? {} : { configHomeDirectory: options.configHomeDirectory }),
    ...(options.configEnvironment === undefined ? {} : { configEnvironment: options.configEnvironment }),
    sessionId: runtime.sessionId,
    ...trustedAssistantReaders(() => runtime.readSessionMetadata()),
    onTrustedAssistantChanged: (listener) =>
      runtime.onPresentationFrame((frame) => {
        if (frame.type === SESSION_ASSISTANT_CHANGED_FRAME) listener();
      }),
    ...(sessionContext === undefined ? {} : { sessionContext }),
    ...(options.interaction === undefined ? {} : { interaction: options.interaction }),
    environment: options.environment,
    client: shared.client!.client,
    model: shared.currentModel === undefined ? undefined : modelMetadata(shared.currentModel),
    getModel(provider, id) {
      const model = modelRuntime.getModel(provider, id);
      return model ? modelMetadata(model) : undefined;
    },
    async getAvailableModels() {
      if (shared.disposed) throw new Error('The session is closed.');
      // The runtime is created without refreshing, so its snapshot can miss signed-in providers.
      // getAvailable() refreshes first, as the model picker does; a stale list made spawns fall back.
      return (await modelRuntime.getAvailable())
        .filter((model) => modelRuntime.hasConfiguredAuth(model.provider))
        .map(({ provider, id, input, maxTokens }) => ({ provider, id, maxTokens, input: [...input] }));
    },
    selection,
    textCompletion: {
      economicalSummaryModel(provider, id) {
        const outgoing = modelRuntime.getModel(provider, id);
        if (!outgoing || !outgoing.cost?.input || !outgoing.cost.output || !modelRuntime.hasConfiguredAuth(provider))
          return;
        let best = outgoing;
        for (const entry of modelRuntime.getAvailableSnapshot?.() ?? []) {
          if (entry.provider !== provider) continue;
          const candidate = modelRuntime.getModel(provider, entry.id);
          if (
            !candidate ||
            candidate.api !== outgoing.api ||
            candidate.baseUrl !== outgoing.baseUrl ||
            !candidate.input.includes('text')
          )
            continue;
          // Zero prices often indicate missing billing metadata, not free inference.
          if (
            candidate.cost.input > 0 &&
            candidate.cost.output > 0 &&
            candidate.cost.input < best.cost.input &&
            candidate.cost.output <= outgoing.cost.output
          )
            best = candidate;
        }
        return best === outgoing ? undefined : provider + '/' + best.id;
      },
      available(reference) {
        const separator = reference.indexOf('/');
        return (
          separator > 0 &&
          !!modelRuntime.getModel(reference.slice(0, separator), reference.slice(separator + 1)) &&
          modelRuntime.hasConfiguredAuth(reference.slice(0, separator))
        );
      },
      async summarize(reference, request) {
        const switching = request.steering?.startsWith('[po-settings-switch]');
        // Only read-only preparation can restart if another publication overlaps the context read.
        // Never replay a provider request or mark the main conversation prepared.
        const prepare = async (checkPublication?: () => void) => {
          await settleHost();
          checkPublication?.();
          const host = shared.headlessHost;
          if (shared.disposed || !shared.headlessReady || shared.promptPreparationFailed || !host?.status.ready)
            throw new Error('Headless capability preparation is not ready.');
          request.signal?.throwIfAborted();
          // A checkpoint builds its own prompt, so it never waits for the chat turn's context.
          if (!switching) return () => request.signal?.throwIfAborted();
          let selection = host.status.appliedRevision;
          let surface = shared.surfaceRevision;
          if (host.requiresContext) {
            try {
              await host.readResources(request.signal, (revision) => {
                selection = revision;
                surface = shared.surfaceRevision;
              });
            } finally {
              checkPublication?.();
            }
          }
          return () => {
            checkPublication?.();
            request.signal?.throwIfAborted();
            if (
              host !== shared.headlessHost ||
              !host.status.ready ||
              selection !== host.status.appliedRevision ||
              surface !== shared.surfaceRevision
            )
              throw new Error('Selection changed while preparing the switch summary.');
          };
        };
        const guard =
          switching && options.switchPublication
            ? await options.switchPublication.prepare(request.signal ?? shared.mcpLifecycle.signal, prepare)
            : await prepare();
        guard?.();
        const separator = reference.indexOf('/');
        const model =
          separator > 0
            ? modelRuntime.getModel(reference.slice(0, separator), reference.slice(separator + 1))
            : undefined;
        if (!model || !modelRuntime.hasConfiguredAuth(model.provider))
          throw summaryError(`Model is not configured: ${reference}`, 'SUMMARY_CONFIGURATION_ERROR');
        if (!runtime.completeModel)
          throw summaryError('The runtime does not support auxiliary model requests.', 'SUMMARY_CONFIGURATION_ERROR');
        assertJsonMessageData(request.messages);
        if (!Array.isArray(request.messages) || !request.messages.every(isSummaryMessage))
          throw new TypeError('Summary requests require supported native messages.');
        // Detach the snapshot under the canonical ceiling. Pi truncates tool output and ignores metadata before
        // constructing the summary prompt, so its smaller budget belongs at the completion boundary below.
        const messages = boundedJsonCopy(
          request.messages.map((message) =>
            'content' in message && Array.isArray(message.content)
              ? {
                  ...message,
                  content: message.content.filter(
                    (part: unknown) => !isRecord(part) || (part.type !== 'image' && part.type !== 'thinking'),
                  ),
                }
              : message,
          ),
          MAX_CANONICAL_MESSAGE_CHARACTERS,
        ) as AgentMessage[];
        for (const field of ['protocol', 'steering', 'userFocus', 'previousSummary'] as const) {
          if (request[field] !== undefined && typeof request[field] !== 'string')
            throw new TypeError('Summary ' + field + ' must be a string.');
        }
        if (
          request.thinkingLevel !== undefined &&
          !['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(request.thinkingLevel)
        )
          throw new TypeError('Unsupported summary thinking level.');
        let summaryFailure: Error | undefined;
        let overflowed = false;
        let providerFailed = false;
        // Summary failures feed the host health cache, so background work skips a provider with no credit.
        const reportSummaryHealth = (target: Model<Api>, outcome: { error: string } | { stopReason: string }) => {
          try {
            const service = shared.mcpServiceRoot?.resolve(PO_MODEL_TIERS_CONTRACT);
            const reference = `${target.provider}/${target.id}`;
            if ('error' in outcome) service?.report(reference, { error: outcome.error });
            else if (outcome.stopReason === 'stop' || outcome.stopReason === 'toolUse')
              service?.report(reference, { ok: true });
          } catch (error) {
            // Health is advisory; a summary never fails because of it.
            options.onNotice?.(
              `Summary health report failed: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        };
        const attempt = (target: Model<Api>) =>
          summarize(
            messages,
            target,
            request.signal,
            switching ? switchSummaryInput(request) : request,
            request.thinkingLevel,
            (_model, context, options) => {
              const size = JSON.stringify(context).length;
              if (size > MAX_MESSAGE_CHARACTERS) {
                summaryFailure = Object.assign(new RangeError('Summary input exceeds the serialization limit.'), {
                  code: 'SUMMARY_INPUT_TOO_LARGE',
                  phase: 'summary_input',
                  size,
                  limit: MAX_MESSAGE_CHARACTERS,
                });
                throw summaryFailure;
              }
              const stream = createAssistantMessageEventStream();
              // Give summaries what the model can write in the room the prompt leaves.
              const maxTokens =
                target.maxTokens > 0 ? clampMaxTokensToContext(target, context, target.maxTokens) : options?.maxTokens;
              if (guard) (shared.summaryGuards ??= new WeakMap()).set(context, guard);
              void runtime.completeModel!(target, context, {
                signal: options?.signal,
                maxTokens,
                cacheRetention: 'none',
                reasoningEffort: !target.reasoning || request.thinkingLevel === 'off' ? 'none' : request.thinkingLevel,
                maxRetries: 0,
              }).then(
                (response) => {
                  if (response.stopReason === 'aborted')
                    summaryFailure = new Error(response.errorMessage ?? 'Summary was aborted.');
                  // A summary cut short because the prompt filled the window is an overflow too.
                  overflowed =
                    isContextOverflow(response, target.contextWindow) ||
                    (response.stopReason === 'length' && maxTokens !== undefined && maxTokens < target.maxTokens);
                  providerFailed = response.stopReason === 'error' && !overflowed;
                  reportSummaryHealth(target, providerFailed ? { error: response.errorMessage ?? 'error' } : response);
                  stream.end(response);
                },
                (error: unknown) => {
                  summaryFailure = error instanceof Error ? error : new Error(String(error));
                  providerFailed = summaryFailure.name !== 'AbortError';
                  if (providerFailed) reportSummaryHealth(target, { error: summaryFailure.message });
                  stream.end({
                    role: 'assistant',
                    api: target.api,
                    provider: target.provider,
                    model: target.id,
                    content: [],
                    stopReason: request.signal?.aborted ? 'aborted' : 'error',
                    errorMessage: error instanceof Error ? error.message : String(error),
                    timestamp: Date.now(),
                    usage: {
                      input: 0,
                      output: 0,
                      cacheRead: 0,
                      cacheWrite: 0,
                      totalTokens: 0,
                      cost: {
                        input: 0,
                        output: 0,
                        cacheRead: 0,
                        cacheWrite: 0,
                        total: 0,
                      },
                    },
                  });
                },
              );
              return stream;
            },
          );
        let summary: string;
        try {
          summary = await attempt(model);
        } catch (error) {
          if (providerFailed && !request.signal?.aborted) throw summaryProviderError(summaryFailure, error);
          // A prompt past the chosen model's window retries once on the widest window that is signed in.
          const widest =
            overflowed && !request.signal?.aborted && !switching
              ? (await modelRuntime.getAvailable()).reduce(
                  (best, item) =>
                    item.contextWindow > best.contextWindow &&
                    !(shared.currentModel?.api === 'antigravity-bridge' && item.api === 'antigravity-bridge')
                      ? item
                      : best,
                  model,
                )
              : model;
          if (widest === model) throw summaryFailure ?? normalizeError(error);
          summaryFailure = undefined;
          summary = await attempt(widest);
        }
        request.signal?.throwIfAborted();
        if (summaryFailure) throw summaryFailure;
        if (!summary.trim()) throw summaryError('Summarization returned an empty checkpoint.', 'SUMMARY_EMPTY');
        return summary;
      },
      async complete(reference, request) {
        const { response } = await completeAuxiliaryModel(reference, {
          ...request,
          tools: undefined,
        });
        return response.content
          .filter((part) => part.type === 'text')
          .map((part) => part.text)
          .join('')
          .trim();
      },
    },
    toolCompletion: {
      async complete(reference, request) {
        const { response, settleGoalUsage } = await completeAuxiliaryModel(reference, request);
        if (response.stopReason === 'length') throw new Error('Auxiliary tool request exceeded its output limit.');
        return {
          ...(settleGoalUsage ? { settleGoalUsage } : {}),
          toolCalls: response.content.filter((part) => part.type === 'toolCall'),
          usage: response.usage,
        };
      },
    },
    session: {
      get settingsSwitch() {
        return modeSwitch(runtime.settingsSwitch);
      },
      bindSwitchCompaction: () => shared.switchBinding.bind(),
      get admissionReady() {
        return shared.admissionOpen && shared.canAdmit();
      },
      admissionSignal: shared.admissionLifecycle.signal,
      onAdmissionReady(listener: () => void) {
        if (shared.disposed) return () => {};
        let queued = false;
        const notify = () => {
          if (queued) return;
          queued = true;
          void Promise.resolve()
            .then(() => {
              queued = false;
              if (shared.admissionListeners.has(notify) && shared.admissionOpen && shared.canAdmit()) return listener();
            })
            .catch((error: unknown) => shared.reportFailure('Admission listener failed', error));
        };
        shared.admissionListeners.add(notify);
        if (shared.admissionOpen && shared.canAdmit()) notify();
        return () => {
          shared.admissionListeners.delete(notify);
        };
      },
      get started() {
        return shared.sessionStarted && !shared.disposed;
      },
      get closeReason() {
        return shared.closeReason;
      },
      ...sessionModelControls(shared, assertReady),
      async forkSource() {
        for await (const entry of entriesNewestFirst({ limit: 1 }))
          return { kind: 'fork' as const, entryId: String(entry.id) };
        return { kind: 'fork' as const };
      },
      entriesNewestFirst: services.headlessEntriesNewestFirst,
      customSnapshot: (customType, validator) => runtime.customSnapshot(customType, validator),
      tokenSnapshot: (customTypes) => runtime.tokenSnapshot(customTypes),
      entries: async (query) => {
        const entries: AnyRecord[] = [];
        for await (const entry of entriesNewestFirst(query)) entries.push(entry);
        return query?.limit === undefined ? entries.reverse() : entries;
      },
      appendMessage: async (message) => appendInformational(runtime, informationalMessage(message), message?.metadata),
      async appendMessageOnce(message, requestId) {
        // Session packages can mount before the model and the tool surface are ready.
        if (shared.disposed) throw new Error('The session is closed.');
        if (typeof requestId !== 'string' || !requestId.trim())
          throw new TypeError('Custom message requestId must be a non-empty string.');
        return appendInformational(runtime, informationalMessage(message), message?.metadata, requestId);
      },
      registerInputAuthority(owner, check) {
        if (!runtime.registerInputAuthority) throw new Error('Input authorization is unavailable.');
        return runtime.registerInputAuthority(owner, check);
      },
      ...admission,
      registerCheckpointBoundary(callback) {
        if (!runtime.registerCheckpointBoundary) throw new Error('Native checkpoint boundaries are unavailable.');
        const registration = runtime.registerCheckpointBoundary(async (boundary) => {
          if (shared.disposed || !shared.headlessReady || !shared.headlessHost?.status.ready) return;
          await callback({
            signal: boundary.signal,
            appendMessage: (message, options) =>
              boundary.appendMessage(informationalMessage(message), checkpointMessageOptions(options, message)),
          });
        });
        return {
          appendMessage: (message, options) =>
            shared.disposed || !shared.headlessReady || !shared.headlessHost?.status.ready
              ? Promise.resolve(undefined)
              : registration.appendMessage(informationalMessage(message), checkpointMessageOptions(options, message)),
          dispose: () => registration.dispose(),
        };
      },
      async contextMessages() {
        assertReady();
        // ponytail: raw history includes images; marker-based reads can replace this 256 MiB ceiling later.
        const messages = boundedJsonCopy(
          await runtime.getContextMessages(),
          MAX_CANONICAL_MESSAGE_CHARACTERS,
        ) as AnyRecord[];
        assertReady();
        return messages;
      },
      async contextUsage() {
        const usage = await runtime.getContextUsage();
        return usage && { ...usage, contextWindowSource: usage.contextWindowSource ?? 'registered' };
      },
      setLabel: (entryId, label) => runtime.setLabel(entryId, label),
      get conversationId() {
        return runtime.conversationId;
      },
      ...customEntryWrites(runtime, () => shared.disposed),
      ...historyReads(runtime),
      async prompt(text, delivery) {
        const mode = delivery === 'steer' || delivery === 'followUp' ? delivery : undefined;
        await (
          await runtime.submitPrompt(text, undefined, mode)
        ).settled;
      },
      abort: (expectedOperationId) => runtime.abort(expectedOperationId),
      compact: (instructions) => runtime.compact(instructions),
      compactActiveTool: (request) =>
        runtime.compactActiveTool
          ? runtime.compactActiveTool(request)
          : Promise.reject(new Error('Active-tool compaction is unavailable.')),
      async activity() {
        const state = await runtime.readState();
        // Settlement fences external operations but is not an active model run.
        const isIdle = (!state.isStreaming || state.isSettling === true) && !state.isCompacting;
        return {
          hasPendingMessages: Number(state.pendingMessageCount) > 0,
          isIdle,
          ...(isIdle || typeof state.operationId !== 'string' ? {} : { operationId: state.operationId }),
        };
      },
      setName: (name) => runtime.setName(name),
    },
    shutdown: () => (options.requestShutdown ? options.requestShutdown() : shared.stop()),
  });

  return executionContext;
}
