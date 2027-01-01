import type { PoHeadlessPromptContribution } from '../../../exports/headless';
import { PO_CONTEXT_CONTRIBUTIONS_CONTRACT } from '../../../schemas/contextContributions';
import { PO_HUMAN_IDENTITY_CONTRACT } from '../../../schemas/humanIdentity';
import { PO_MODEL_TIERS_CONTRACT } from '../../../schemas/modelTiers';
import { PO_PROMPT_ADMISSION_CONTRACT } from '../../../schemas/promptAdmission';
import { createDirectHarnessRuntime } from '../../../server/directHarnessRuntime';
import { generationContext } from '../../../server/generationGate';
import { harnessErrorMessage } from '../../../server/harnessErrorMessage';
import { observe } from '../../../services/serverTelemetry';
import {
  PROMPT_PREPARATION_FAILED_EVENT,
  RETIRED_COMMANDS,
  normalizeError,
  isRecord,
  promptSection,
  isTailSection,
  systemPromptSectionKeys,
  isCompactResult,
} from './headlessSessionHostSupport';
import type { PromptClosures } from './headlessSessionPrompt';
import type { HeadlessSessionState } from './headlessSessionState';
import { assertWorkflowCodeMode } from './headlessSessionTools';

type Contribution = PoHeadlessPromptContribution;

/** The options composeHeadlessSessionHost creates its direct harness runtime with. */
export function createRuntimeOptions(
  shared: HeadlessSessionState,
  prompt: PromptClosures,
): Parameters<typeof createDirectHarnessRuntime>[0] {
  const { options, countTokens, platform, modelRuntime, resolved, selectionCommand } = shared;
  // A ready host is not proof that this model context was prepared against its current selection.
  let preparedContext: (() => void) | undefined;
  let preparation = 0;
  let pendingPublication = false;
  const bindDispatch = shared.preparation.bindDispatch;
  const {
    beforeTool,
    afterTool,
    composeSystemPromptParts,
    joinPromptSections,
    contribution,
    savePrompt,
    hasEffectivePrompt,
  } = prompt;
  return {
    resolveHumanIdentity: (actor) =>
      shared.mcpServiceRoot
        ? (shared.mcpServiceRoot.resolve(PO_HUMAN_IDENTITY_CONTRACT)?.resolve(actor) ?? Promise.resolve(undefined))
        : (options.resolveOpeningHumanIdentity?.(actor) ?? Promise.resolve(undefined)),
    onPersonInput: (input) => {
      const host = shared.headlessHost;
      if (!shared.headlessReady || !host?.hasHook('person_input')) return;
      // Admission never waits for an observer, and an observer can outlive the request that sent the words.
      observe(generationContext.run(undefined, () => host.dispatchHook('person_input', input)).catch(() => undefined));
    },
    unstablePromptSnapshot: async () => {
      const service = shared.mcpServiceRoot?.resolve(PO_CONTEXT_CONTRIBUTIONS_CONTRACT);
      if (!service) throw new Error('Session context contributions unavailable.');
      return service.unstablePromptSnapshot();
    },
    // Read on every tool or resource change.
    systemPromptSections: () =>
      shared.headlessHost ? systemPromptSectionKeys(shared.headlessHost.appliedResources) : [],
    // A mode's instructions are sent fresh with each request, so leaving the mode leaves nothing for a model to obey.
    isTailSection,
    onSystemPromptOrder: (keys) => {
      if (!shared.promptSnapshot || !hasEffectivePrompt()) return;
      const current = shared.promptSnapshot.sections;
      if (keys.length === current.length && current.every((section, i) => section.key === keys[i])) return;
      const sections = keys.flatMap((key) => current.filter((section) => section.key === key));
      if (sections.length === current.length && sections.every((section, i) => section === current[i])) return;
      shared.promptSnapshot = Object.freeze({
        ...shared.promptSnapshot,
        sections: Object.freeze(sections),
        totalTokens: countTokens(sections.map(({ key }) => shared.promptTexts[key]).join('\n\n')),
      });
    },
    streamOptions: { cacheRetention: shared.cacheRetention },
    cwd: options.cwd,
    sessionId: options.sessionId,
    onFullHistoryRead: (sessionId, entryCount) => {
      observe(
        Promise.resolve().then(() =>
          options.telemetry?.recordEvent?.('po_server.history_full_read', {
            session_id: sessionId,
            entry_count: entryCount,
          }),
        ),
      );
    },
    onQueueDiagnostics: (diagnostics) => {
      // Most drains are one chunk delivered at once; recording each was about half of all server logs. Keep only
      // drains that backed up, ran long or held a lot, judged by their peaks since every drain ends at depth 0.
      if (diagnostics.max_depth < 8 && diagnostics.duration_ms < 100 && diagnostics.max_estimated_bytes < 1_000_000)
        return;
      observe(Promise.resolve().then(() => options.telemetry?.recordEvent?.('po_server.streaming_queue', diagnostics)));
    },
    onStatsScan: (sessionId, entryCount, pageCount, durationMs, outcome) => {
      observe(
        Promise.resolve().then(() =>
          options.telemetry?.recordEvent?.('po_server.stats_scan', {
            session_id: sessionId,
            entry_count: entryCount,
            page_count: pageCount,
            duration_ms: durationMs,
            outcome,
          }),
        ),
      );
    },
    ...(options.initialFastMode === undefined ? {} : { initialFastMode: options.initialFastMode }),
    ...(options.initialAgentLocked === undefined ? {} : { initialAgentLocked: options.initialAgentLocked }),
    ...(options.parentSessionId === undefined ? {} : { parentSessionId: options.parentSessionId }),
    ...(options.resume ? { resume: true } : {}),
    platform,
    sessionName: options.sessionName,
    models: modelRuntime,
    ...(shared.models.bindProviderSession ? { bindProviderSession: shared.models.bindProviderSession } : {}),
    ...(shared.models.providerLifecycle ? { providerLifecycle: shared.models.providerLifecycle } : {}),
    model: resolved.model,
    ...(resolved.thinkingLevel === undefined ? {} : { thinkingLevel: resolved.thinkingLevel }),
    operationModelPrompt: options.operationModelPrompt,
    awaitContextReady: shared.preparation.awaitContextReady,
    bindDispatch,
    beforeModelRequest: async ({ phase }, ctx) => {
      await shared.preparation.awaitContextReady(ctx?.abortSignal);
      if (!shared.headlessReady || !shared.headlessHost) throw new Error('Headless capabilities are not installed.');
      // Standalone hosts have no inherited axes to refresh on each turn.
      if (phase === 'turn' && options.inheritedSelection) {
        await shared.headlessHost.inheritSelection(await options.inheritedSelection());
      }
      await shared.headlessHost.settled();
      if (
        phase === 'turn' &&
        !shared.headlessHost.hasHook('context') &&
        shared.piHost?.hasContextTransform?.() === false
      )
        await shared.piHost.syncHistory?.();
    },
    hasContextTransform: () =>
      Boolean(
        shared.headlessHost?.hasHook('context') || (shared.piHost && (shared.piHost.hasContextTransform?.() ?? true)),
      ),
    transformContext: async (event, ctx) => {
      await shared.preparation.awaitContextReady(ctx.abortSignal);
      if (!shared.headlessReady || !shared.headlessHost) throw new Error('Headless capabilities are not installed.');
      let messages = event.messages;
      let systemPrompt = event.systemPrompt;
      // dispatchHook threads both fields through the chain. Validate each patch before the next hook sees it.
      await shared.headlessHost.dispatchHook('context', event, undefined, (_hook, patch) => {
        if (!isRecord(patch)) return;
        if (patch.messages !== undefined) {
          if (!Array.isArray(patch.messages)) throw new Error('Invalid headless context messages');
          messages = patch.messages as typeof messages;
        }
        if (patch.systemPrompt !== undefined) {
          if (typeof patch.systemPrompt !== 'string') throw new Error('Invalid headless context system prompt');
          systemPrompt = patch.systemPrompt;
        }
      });
      // Pi extensions transform last, the same precedence the tool surface gives packages:
      // a package name wins over a Pi name, so a Pi contribution is the outer layer.
      return {
        messages: await (shared.piHost?.transformContext(messages) ?? messages),
        systemPrompt,
      };
    },
    beforeTool,
    afterTool,
    observePayload: async (event) => {
      if (shared.headlessReady && shared.headlessHost?.hasHook('provider_request_observed'))
        await shared.headlessHost.dispatchHook('provider_request_observed', event);
    },
    beforePayload: async (event, ctx) => {
      await shared.preparation.awaitContextReady(ctx.abortSignal);
      if (!shared.headlessReady || !shared.headlessHost) throw new Error('Headless capabilities are not installed.');
      const patches = await shared.headlessHost.dispatchHook('before_provider_request', event);
      let payload = event.payload;
      for (const patch of patches) {
        if (patch === undefined || patch === null) continue;
        if (!isRecord(patch) || !('payload' in patch)) throw new Error('Invalid headless provider payload patch');
        payload = patch.payload;
      }
      return { payload };
    },
    beforeCompaction: async (event, ctx) => {
      await shared.preparation.awaitContextReady(ctx?.abortSignal);
      if (!shared.headlessReady || !shared.headlessHost) throw new Error('Headless capabilities are not installed.');
      const signal = ctx?.abortSignal;
      signal?.throwIfAborted();
      const patches = await shared.headlessHost.dispatchHook(
        'session_before_compact',
        {
          reason: event.reason,
          ...(event.taskId === undefined ? {} : { taskId: event.taskId }),
          preparation: event.preparation,
          ...(event.customInstructions === undefined
            ? {}
            : {
                instructions: event.customInstructions,
                customInstructions: event.customInstructions,
              }),
        },
        signal,
      );
      signal?.throwIfAborted();
      try {
        for (const patch of patches) {
          if (patch === undefined || patch === null) continue;
          if (!isRecord(patch)) throw new Error('Invalid headless compaction patch');
          if (patch.cancel !== undefined && typeof patch.cancel !== 'boolean')
            throw new Error('Invalid headless compaction cancellation');
          if (patch.decline !== undefined && typeof patch.decline !== 'boolean')
            throw new Error('Invalid headless compaction decline');
          const decline = patch.cancel === true || patch.decline === true;
          if (decline && patch.compaction !== undefined) throw new Error('Conflicting headless compaction patch');
          if (decline) return { decline: true };
          if (patch.compaction !== undefined) {
            if (!isCompactResult(patch.compaction)) throw new Error('Invalid headless compaction result');
            return {
              compaction: patch.compaction,
              source: patch.compaction.source ?? 'po_autocompact',
            };
          }
        }
      } catch (error) {
        if (signal?.aborted) throw normalizeError(error);
        options.onNotice?.(
          `Headless compaction hook rejected: ${error instanceof Error ? error.message : String(error)}`,
        );
        return { decline: true };
      }
      signal?.throwIfAborted();
      const piResult = await shared.piHost?.beforeCompaction(event);
      if (piResult?.compaction) return { ...piResult, source: piResult.source ?? 'pi_extension' };
      return piResult;
    },
    systemPrompt: async (_toolContext, _ctx, committed, onDispatch) => {
      // Interruption can still render a prompt while the host stays open for session_shutdown.
      // Model admission is already closed. Do not start another round of plugin calls.
      if (shared.disposed) return '';
      await shared.preparation.awaitContextReady(_ctx?.abortSignal);
      const attempt = ++preparation;
      preparedContext = undefined;
      let stage = 'resources';
      try {
        if (!shared.headlessHost) throw new Error('Headless capabilities are not installed.');
        const entries: Contribution[] = [];
        const host = shared.headlessHost;
        let selection = host.promptCompositionRevision;
        let surface = shared.surfaceRevision;
        let dispatchCallbacks: (() => void)[] = [];
        const registerDispatch = onDispatch
          ? (callback: () => void) => {
              dispatchCallbacks.push(callback);
            }
          : undefined;
        const resources = await host.readResources(
          _ctx?.abortSignal,
          () => {
            // Pin the effective composition for each resource attempt, not the selection queue position.
            selection = host.promptCompositionRevision;
            surface = shared.surfaceRevision;
            dispatchCallbacks = [];
          },
          registerDispatch,
        );
        if (shared.disposed) return '';
        const parts = Object.entries(composeSystemPromptParts(resources, entries));
        // Request-tail context never reaches hooks: a hook that rewrites would fold it into the committed prompt.
        const base = Object.fromEntries(parts.filter(([key]) => !isTailSection(key)));
        const tail = parts.filter(([key]) => isTailSection(key));
        let prompt = joinPromptSections(base);
        // Hooks append to the prompt they receive; each mode's text gets its own section, other hooks share one.
        // A hook that rewrites instead of appending puts the whole prompt back in one section.
        // Each section keeps its hooks' text exactly as they appended it, separators included.
        const appended = new Map<string, string>([['po-hooks', '']]);
        let rewritten = false;
        stage = 'before_agent_start hooks';
        await shared.headlessHost.dispatchHook(
          'before_agent_start',
          { systemPrompt: prompt },
          _ctx?.abortSignal,
          (hook, patch, source) => {
            if (!isRecord(patch) || typeof patch.systemPrompt !== 'string') return;
            if (patch.systemPrompt.startsWith(prompt)) {
              const text = patch.systemPrompt.slice(prompt.length);
              const attribution = hook.when?.attribution;
              const key =
                attribution?.kind === 'mode' && attribution.name ? promptSection.mode(attribution.name) : 'po-hooks';
              const section = rewritten ? 'po' : key;
              const start = rewritten ? prompt.length : (appended.get(key) ?? '').length;
              contribution(
                entries,
                section,
                { kind: 'hook', sources: [source], name: hook.name ?? null },
                text,
                start,
                'append',
              );
              appended.set(key, (appended.get(key) ?? '') + text);
            } else {
              rewritten = true;
              for (let index = 0; index < entries.length; index++)
                if (!isTailSection(entries[index]!.section))
                  entries[index] = { ...entries[index]!, attribution: 'unavailable', span: null };
              contribution(
                entries,
                'po',
                { kind: 'hook', sources: [source], name: hook.name ?? null },
                patch.systemPrompt,
                0,
                'rewrite',
              );
            }
            prompt = patch.systemPrompt;
          },
        );
        // An empty resource or hook section is left out, so one with nothing to say costs nothing.
        const sections: Record<string, string> = Object.fromEntries(
          [
            ...(rewritten
              ? [['po', prompt] as const]
              : [...Object.entries(base), ...[...appended].map(([key, text]) => [key, text.trim()] as const)]),
            ...tail,
          ].filter(([, text]) => text),
        );
        if (!rewritten) {
          for (let index = 0; index < entries.length; index++) {
            const entry = entries[index]!;
            if (entry.operation !== 'append' || !entry.span) continue;
            const raw = appended.get(entry.section) ?? '';
            const leading = raw.length - raw.trimStart().length;
            const length = sections[entry.section]?.length ?? 0;
            const start = Math.min(length, Math.max(0, entry.span.start - leading));
            const end = Math.min(length, Math.max(0, entry.span.end - leading));
            // Base contributions already counted their exact text. Only trimming a hook can shorten it.
            entries[index] = {
              ...entry,
              span: { start, end },
              tokens:
                end - start === entry.span.end - entry.span.start
                  ? entry.tokens
                  : countTokens((sections[entry.section] ?? '').slice(start, end)),
            };
          }
        }
        if (options.workflowContext?.identity !== undefined) {
          stage = 'prompt admission';
          const admission = shared.mcpServiceRoot?.resolve(PO_PROMPT_ADMISSION_CONTRACT);
          if (admission === undefined)
            throw new Error(
              'This session requires a pre-model admission check that po-profile provides. Load or upgrade po-profile, then reopen this session.',
            );
          await admission.assertReady(options.workflowContext.identity);
        }
        for (const [key, text] of Object.entries(committed ?? {})) {
          sections[key] = text;
          contribution(entries, key, { kind: 'core', sources: ['@agimon-ai/po-core'], name: key }, text);
          prompt += `\n\n${text}`;
        }
        const assertCurrent = () => {
          const status = shared.headlessHost?.status;
          if (
            attempt !== preparation ||
            host !== shared.headlessHost ||
            !status?.ready ||
            selection !== host.promptCompositionRevision ||
            surface !== shared.surfaceRevision
          )
            throw new Error('Selection changed while preparing the system prompt');
        };
        assertCurrent();
        const previous = shared.promptSnapshot;
        const changed = !hasEffectivePrompt() || prompt !== shared.builtSystemPrompt?.text;
        savePrompt(sections, entries, 'effective');
        // The panel follows what was sent, so a prompt that changed mid-session
        // republishes rather than waiting for the next selection change. Awaited
        // here, on the same stage that already journals a selection inherited
        // for this turn, so the published composition and the prompt the model
        // receives cannot disagree. Its own guard: a journal that will not take
        // the entry is a panel that lags, never a turn that is refused.
        if (changed || previous !== shared.promptSnapshot || pendingPublication) {
          shared.builtSystemPrompt = { selection, surface, text: prompt };
          try {
            await shared.publishComposition();
            pendingPublication = false;
          } catch (error) {
            pendingPublication = true;
            if (options.onNotice) options.onNotice(`Composition publication failed: ${harnessErrorMessage(error)}`);
            else throw normalizeError(error);
          }
        }
        assertCurrent();
        const snapshot = shared.preparation.rendered();
        preparedContext = () => {
          assertCurrent();
          shared.preparation.assertCurrent(snapshot);
        };
        const recovered = shared.promptPreparationFailed;
        shared.promptPreparationFailed = false;
        if (recovered) shared.notifyAdmission();
        shared.promptPreparationError = undefined;
        if (onDispatch && dispatchCallbacks.length) {
          for (const callback of dispatchCallbacks) onDispatch(callback);
        }
        return sections;
      } catch (error) {
        // A throwing system-prompt callback faults the upstream harness. Deny at model admission instead.
        if (attempt !== preparation) return '';
        shared.promptPreparationFailed = true;
        shared.promptPreparationError = error;
        // Diagnostic delivery must not delay or reject prompt preparation.
        observe(
          Promise.resolve().then(() =>
            options.telemetry?.recordError(
              PROMPT_PREPARATION_FAILED_EVENT,
              error,
              { session_id: options.sessionId, stage },
              { includeException: true },
            ),
          ),
        );
        return '';
      }
    },
    listCommands: () => {
      if (!shared.headlessReady || !shared.headlessHost) throw new Error('Headless capabilities are not installed.');
      return shared.headlessHost.listCommands();
    },
    dispatchCommand: async (text, clientMetadata, mediaRegistration) => {
      const command = text.trimStart();
      if (!command.startsWith('/')) {
        // Opening prompts wait for context later. An open session refuses them while its selection is broken.
        if (shared.admissionOpen && shared.headlessHost) {
          await shared.headlessHost.settled();
          shared.headlessHost.assertActive();
        }
        return false;
      }
      if (!shared.admissionOpen || !shared.headlessHost) throw new Error('Headless capabilities are not installed.');
      // A failed prompt preparation still accepts commands: switching profile is how a person recovers.
      shared.preparation.assertReady();
      const match = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(command);
      if (!match) throw new Error('Invalid session command.');
      const name = match[1]!;
      const args = match[2] ?? '';
      // A command sent while a contribution is still being applied waits for it, as tool calls do.
      // A ready host does not wait, so a menu opens while a selection command is pending.
      if (!shared.headlessHost.status.ready) await shared.headlessHost.settled();
      if (!shared.headlessHost.listCommands().some((entry) => entry.name === name)) {
        shared.headlessHost.assertActive();
        const renamed = Object.hasOwn(RETIRED_COMMANDS, name) ? RETIRED_COMMANDS[name] : undefined;
        if (renamed !== undefined) throw new Error(`/${name} was renamed to /${renamed}`);
        // An unregistered first token like /path/to/project is prompt text.
        if (name.includes('/')) return false;
        throw new Error('Unknown session command.');
      }
      await selectionCommand.run(['preset', 'domains', 'profile', 'mode'].includes(name), () =>
        shared.headlessHost!.dispatchCommand(name, args, clientMetadata, mediaRegistration),
      );
      return true;
    },
    // A credit or auth failure in chat spares background work the same call; it never changes the chat model.
    onModelOutcome: (model, outcome) => shared.mcpServiceRoot?.resolve(PO_MODEL_TIERS_CONTRACT)?.report(model, outcome),
    guardModelRequest: (request) => {
      assertWorkflowCodeMode(shared);
      if (shared.promptPreparationFailed)
        throw new Error(
          `Headless capability preparation is not ready: ${harnessErrorMessage(shared.promptPreparationError)}`,
          { cause: shared.promptPreparationError },
        );
      if (!shared.headlessReady || !shared.headlessHost?.status.ready)
        throw new Error('Headless capability preparation is not ready.');
      shared.preparation.assertCurrent();
      const summary = request && typeof request === 'object' ? shared.summaryGuards?.get(request) : undefined;
      if (summary) return summary();
      // Fast computer use builds its own prompt. Keep shared readiness checks above.
      if (request && typeof request === 'object' && shared.fastComputerUseContexts?.has(request)) return;
      if (shared.headlessHost.requiresContext && !preparedContext)
        throw Object.assign(new Error('Required model context has not been prepared.'), {
          code: 'MODEL_CONTEXT_NOT_PREPARED',
        });
      preparedContext?.();
    },
  };
}
