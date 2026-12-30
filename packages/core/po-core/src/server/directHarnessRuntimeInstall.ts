import {
  GenerationTask,
  ToolTask,
  CompactionTask,
  hook,
  LiveDoc,
  type ContextView,
  type PromptInput,
  type ToolRegistration,
} from '@agimon-ai/po-agent';
import { convertToLlm } from '@agimon-ai/po-agent/sessionFormat';
import { projectDurableEntries } from '@agimon-ai/po-agent/sessionFormat';
import { awaitWithContext, type Context } from '@agimon-ai/po-contract/context';
import type { Message } from '@earendil-works/pi-ai';
import {
  getCurrentSystemMessage,
  getCurrentSystemPrompt,
  getCurrentTools,
} from '@earendil-works/pi-ai/utils/transcript';
import { Equal } from 'effect';

import { supportsPromptMetadata } from '../schemas/piExtensionSupport';
import type { JsonValue } from '../schemas/sessionProtocol';
import { isBashSequenceEnvelope } from '../services/toolContinuation';
import { contextProvider, lifecycleHookPipeline, runAtBoundary } from '../services/turnSeams';
import type { AgentMessage } from '../types/server/directHarnessAgentTypes';
import {
  CONTEXT_ENTRY_IDS_SECTION,
  buildMessageProvenance,
  collectContextEntryIndexRows,
  formatContextEntryIndex,
} from './contextEntryIndex';
import {
  compactionPreparation,
  recordCompactionPatchMeta,
  runActiveToolBeforeCompact,
} from './directHarnessRuntimeCompaction';
import {
  CLEARED_SUMMARY,
  HARNESS_TOOL_CODES,
  asHarnessError,
  withoutTailSections,
} from './directHarnessRuntimeHelpers';
import type { LaneRuntimeScope } from './directHarnessRuntimeScope';
import { restoreCustomContextWithOrigins } from './directHarnessRuntimeSession';

const UNSTABLE_SECTION = 'po-unstable-prompt';
// Match full hook messages, never just text. A cloned duplicate with no unique anchor is unsafe to splice.
export function anchoredContext(
  native: readonly Message[],
  original: AgentMessage[],
  origins: number[][],
  updated: AgentMessage[],
): Message[] | undefined {
  if (updated.some((m) => m.role === 'system')) return;
  if (updated.length >= original.length && original.every((m, i) => Equal.equals(m, updated[i])))
    return [...native, ...convertToLlm(updated.slice(original.length))];
  let cursor = 0;
  let offset = 0;
  const result: Message[] = [];
  const head = updated[0];
  if (head?.role === 'compactionSummary' && !Equal.equals(head, original[0])) {
    const markers = original.flatMap((m, i) =>
      m.role === 'custom' &&
      m.timestamp === head.timestamp &&
      typeof m.content === 'string' &&
      m.content.trim() === head.summary
        ? [i]
        : [],
    );
    if (markers.length !== 1) return;
    const index = markers[0]!;
    const marker = original[index] as Extract<AgentMessage, { role: 'custom' }>;
    const retained = (marker.details as { retainedMessages?: AgentMessage[] } | undefined)?.retainedMessages;
    if (!Array.isArray(retained) || !Equal.equals(updated.slice(1, 1 + retained.length), retained)) return;
    cursor = origins[index]!.at(-1)! + 1;
    const baseline = getCurrentSystemMessage(native.slice(0, cursor));
    if (baseline) result.push(baseline);
    offset = 1 + retained.length;
    result.push(...convertToLlm(updated.slice(0, offset)));
  }
  const byTime = new Map<number, number[]>();
  for (const [i, m] of original.entries()) {
    const group = byTime.get(m.timestamp) ?? [];
    group.push(i);
    byTime.set(m.timestamp, group);
  }
  const pending: AgentMessage[] = [];
  let anchored = offset > 0;
  for (const m of updated.slice(offset)) {
    const candidates = (byTime.get(m.timestamp) ?? []).filter((i) => Equal.equals(original[i], m));
    if (!candidates.length) {
      pending.push(m);
      continue;
    }
    if (candidates.length !== 1) return;
    const indexes = origins[candidates[0]!]!;
    if (indexes[0]! < cursor) return;
    for (; cursor < indexes[0]!; cursor++) if (native[cursor]!.role === 'system') result.push(native[cursor]!);
    result.push(...convertToLlm(pending));
    pending.length = 0;
    for (const index of indexes) {
      if (cursor !== index) return;
      result.push(native[cursor++]!);
    }
    anchored = true;
  }
  if (!anchored && original.length) return;
  result.push(...native.slice(cursor).filter((m) => m.role === 'system'), ...convertToLlm(pending));
  return result;
}

export const createInstall = <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) => {
  // Each replaceTools swaps the array, so a new array is a new catalog revision.
  let catalogTools = scope.tools;
  let catalogRevision = 0;
  const context = contextProvider(
    (request, ctx) => scope.renderPrompt(request, ctx),
    () => {
      if (scope.tools !== catalogTools) {
        catalogTools = scope.tools;
        catalogRevision += 1;
      }
      return catalogRevision;
    },
  );
  // Read at call time: a hook the host sets later still runs, in the same order as before.
  const hooks = lifecycleHookPipeline({
    transform_context: (event, ctx) => scope.options.transformContext?.(event, ctx),
    before_tool: (event, ctx) => scope.options.beforeTool?.(event, ctx),
    after_tool: (event, ctx) => scope.options.afterTool?.(event, ctx),
    before_compaction: (event, ctx) => scope.options.beforeCompaction?.(event, ctx),
  });
  return () => {
    const snapshot = scope.options.unstablePromptSnapshot;
    const listed = scope.listedSections();
    const keys = scope.inShownOrder(scope.shownOrder, snapshot ? [...listed, UNSTABLE_SECTION] : listed);
    scope.registry.install({
      name: scope.extensionName,
      tools: scope.inOfferedOrder(scope.tools),
      sections: keys.map((key, index) => ({
        key,
        tag: false,
        async render(input: PromptInput<ToolRegistration>, ctx: Context) {
          if (index === 0) {
            scope.state.preparationFailure = undefined;
            scope.rendered = undefined;
            try {
              if (scope.options.awaitContextReady) await scope.options.awaitContextReady(ctx.abortSignal);
              const ref = input.agent.model;
              const fallback =
                snapshot && ref && !supportsPromptMetadata(scope.models.getModel(ref.provider, ref.modelId));
              const text = fallback ? (await snapshot()).map((entry) => entry.text).join('\n\n') : undefined;
              const committed = text ? { [UNSTABLE_SECTION]: text } : undefined;
              scope.rendered = await runAtBoundary(context.prepare({ keys, committed }, ctx));
            } catch (error) {
              scope.state.preparationFailure = asHarnessError(error);
              throw asHarnessError(error);
            }
            // What this request commits: the sections the transcript shows keep their place, new ones follow, and
            // these tools are offered. Read from `shown`, so a request that never committed cannot skew the next.
            if (input.conversationId === scope.conversation.id) {
              const visible = keys.filter((key) => scope.rendered!.sections[key] !== undefined);
              scope.shownOrder = scope.inShownOrder(Object.keys(input.shown), visible);
              scope.offered = input.agent.tools;
            }
          }
          if (!scope.rendered) throw new Error('The system prompt was not prepared for this request.');
          if (index === 0)
            scope.options.onSystemPromptOrder?.([
              ...scope.inShownOrder(
                Object.keys(input.shown),
                keys.filter((key) => scope.rendered!.sections[key] !== undefined),
              ),
              ...Object.keys(scope.rendered.tail),
            ]);
          return scope.rendered.sections[key];
        },
      })),
      hooks: [
        hook(GenerationTask, {
          async afterTools(_assistant, _results, api, ctx) {
            const lane = scope.conversation;
            if (lane.id !== api.conversationId) return;
            await scope.flushToolBoundary();
            for (const registration of scope.checkpointBoundaries) {
              if (!registration.active || scope.state.disposed || ctx.abortSignal?.aborted || scope.external) continue;
              let open = true;
              try {
                await registration.callback({
                  signal: ctx.abortSignal,
                  appendMessage: (message, messageOptions) =>
                    scope.commitCheckpointMessage(
                      registration,
                      lane,
                      message,
                      ctx,
                      () => open,
                      api.taskId,
                      messageOptions,
                    ),
                });
              } finally {
                open = false;
              }
            }
            // All tool results are durable. Hold the generation here so its successor
            // resolves the new agent and prompt without replaying the completed calls.
            if (scope.switchBoundary && !ctx.abortSignal?.aborted && !scope.state.disposed)
              await awaitWithContext(scope.switchBoundary.park(api.taskId), ctx);
          },
          async beforeRequest(
            incoming: { readonly messages: readonly Message[]; readonly view: ContextView },
            api,
            ctx,
          ) {
            // Outside the try: a lock must not poison model dispatch for remote operations.
            scope.assertUnlocked();
            try {
              const agent = await scope.conversation.agent(ctx);
              const model = agent.model ? scope.models.getModel(agent.model.provider, agent.model.modelId) : undefined;
              // A previous provider may have committed this section. Strip its whole delta history
              // before context hooks can turn it into a plain system message.
              const bridgeApi = supportsPromptMetadata(model);
              const specialized = snapshot && bridgeApi;
              const request = specialized
                ? {
                    ...incoming,
                    messages: withoutTailSections([...incoming.messages], (key) => key === UNSTABLE_SECTION),
                  }
                : incoming;
              // A new model turn lets the bound provider bridge reuse a session kept after Stop (plan P4.4).
              if (scope.providerSessionId !== undefined)
                scope.options.providerLifecycle?.turnStart(scope.providerSessionId);
              await scope.options.beforeModelRequest?.(
                { phase: 'turn', model, prompt: [...request.messages], resources: scope.resources },
                ctx,
              );
              let messages = [...request.messages];
              let contextFallback: string | undefined;
              const provenance = restoreCustomContextWithOrigins(request.messages, request.view);
              const messageProvenance = buildMessageProvenance(request.messages, provenance);
              if (scope.options.transformContext && (scope.options.hasContextTransform?.() ?? true)) {
                const systemPrompt = getCurrentSystemPrompt(request.messages);
                const { messages: original, origins } = provenance;
                const patch = await runAtBoundary(
                  hooks.run('transform_context', { messages: structuredClone(original), systemPrompt }, ctx),
                );
                if (
                  patch &&
                  ((patch.systemPrompt !== undefined && patch.systemPrompt !== systemPrompt) ||
                    (patch.messages !== undefined && !Equal.equals(patch.messages, original)))
                ) {
                  const rewrite = patch.systemPrompt !== undefined && patch.systemPrompt !== systemPrompt;
                  const anchored =
                    !rewrite && patch.messages
                      ? anchoredContext(request.messages, original, origins, patch.messages)
                      : undefined;
                  if (!anchored) contextFallback = rewrite ? 'system_rewrite' : 'ambiguous';
                  messages = anchored ?? [
                    {
                      role: 'system',
                      content: patch.systemPrompt ?? systemPrompt,
                      timestamp: Date.now(),
                      toolsAdded: getCurrentTools(request.messages),
                    },
                    ...convertToLlm(patch.messages ?? request.messages.filter((m) => m.role !== 'system')),
                  ];
                }
              }
              if (scope.options.toProviderMessages) messages = await scope.options.toProviderMessages(messages, ctx);
              if (scope.options.isTailSection) messages = withoutTailSections(messages, scope.options.isTailSection);
              const entryIndexRows = contextFallback
                ? undefined
                : collectContextEntryIndexRows(messages, messageProvenance);
              // Tail text is never committed: each request rebuilds it and sends it last, so it never enters the
              // cached prefix and a mode that ended leaves nothing behind. A request that outlived its preparation,
              // across a restart, renders it again.
              const prepared =
                scope.rendered ?? (await runAtBoundary(context.prepare({ keys: scope.listedSections() }, ctx)));
              const tail = prepared.tail;
              const tailSections: Record<string, string> = { ...tail };
              if (!bridgeApi && entryIndexRows?.length) {
                tailSections[CONTEXT_ENTRY_IDS_SECTION] = formatContextEntryIndex(entryIndexRows);
              }
              let suffixCount = Object.keys(tailSections).length ? 1 : 0;
              if (suffixCount)
                messages = [
                  ...messages,
                  { role: 'system', content: '', sections: tailSections, timestamp: Date.now() },
                ];
              messages = await scope.fitProviderImages(messages);
              await scope.options.beforeModelRequest?.({ phase: 'request', model, resources: scope.resources }, ctx);
              const run = (await api.snapshot(LiveDoc, api.conversationId, ctx))?.run;
              const executionKeys: string[] = [];
              const authority = run?.inputs.length
                ? await scope.operationAuthority(run.inputs, api.conversationId, ctx, executionKeys)
                : undefined;
              if (scope.operationModelPrompt || authority) {
                if (run?.taskId !== api.taskId || !run.inputs.length || !authority)
                  throw new Error('Verified operation actor unavailable.');
                const resolve =
                  authority.resolve ??
                  ((context: Context, expectedVersion?: number) =>
                    expectedVersion === undefined
                      ? scope.operationModelPrompt!(authority.actors, context)
                      : scope.operationModelPrompt!(authority.actors, context, expectedVersion));
                const { content, version } = await resolve(ctx);
                ctx.abortSignal?.throwIfAborted();
                const persona: Message = { role: 'system', content, timestamp: Date.now() };
                const inputs = [...run.inputs];
                scope.preparedRequests.set(persona, async () => {
                  const currentRun = (await api.snapshot(LiveDoc, api.conversationId, ctx))?.run;
                  if (currentRun?.taskId !== api.taskId || !Equal.equals(currentRun.inputs, inputs))
                    throw new Error('Verified operation actor unavailable.');
                  // Resolve from the exact placed inputs again, including activation ownership.
                  await scope.operationAuthority(inputs, api.conversationId, ctx);
                  const current = await resolve(ctx, version);
                  if (current.version !== version || current.content !== content)
                    throw new Error('Pinned profile changed before dispatch.');
                  const checkedRun = (await api.snapshot(LiveDoc, api.conversationId, ctx))?.run;
                  if (checkedRun?.taskId !== api.taskId || !Equal.equals(checkedRun.inputs, inputs))
                    throw new Error('Verified operation actor unavailable.');
                  ctx.abortSignal?.throwIfAborted();
                });
                messages.push(persona);
                suffixCount++;
              }
              const poUnstablePrompt = specialized ? await snapshot() : undefined;
              const poEntryIndex = bridgeApi && entryIndexRows?.length ? entryIndexRows : undefined;
              const verify = executionKeys.length
                ? () => {
                    const current = scope.currentRun?.();
                    if (
                      !run ||
                      !current ||
                      current.taskId !== api.taskId ||
                      current.runId !== run.runId ||
                      !Equal.equals(current.inputs, run.inputs) ||
                      !executionKeys.every((key) => scope.executionGrants.get(key)?.())
                    )
                      throw new Error('Prompt authority changed');
                  }
                : undefined;
              const onDispatch = prepared.onDispatch;
              if (
                messages.length &&
                (suffixCount || contextFallback || poUnstablePrompt || poEntryIndex || onDispatch || verify)
              )
                scope.state.requests.set(messages.at(-1)!, {
                  suffixCount,
                  contextFallback,
                  poUnstablePrompt,
                  poEntryIndex,
                  ...(onDispatch ? { onDispatch } : {}),
                  ...(verify ? { verify } : {}),
                });
              return { messages };
            } catch (error) {
              scope.state.preparationFailure = asHarnessError(error);
              throw asHarnessError(error);
            }
          },
        }),
        hook(ToolTask, {
          async beforeTool(call, _api, ctx) {
            if (isBashSequenceEnvelope(call.name, call.arguments)) {
              if (!scope.options.beforeTool || !scope.options.afterTool)
                throw new Error('Bash sequences require retained host policy support.');
              return undefined;
            }
            const patch = await runAtBoundary(
              hooks.run(
                'before_tool',
                { toolCallId: call.id, toolName: call.name, args: call.arguments as Record<string, JsonValue> },
                ctx,
              ),
            );
            if (patch?.block?.terminate) scope.terminatingCalls.add(call.id);
            if (patch?.args) scope.hookedArgs.set(call.id, patch.args);
            return patch ? { arguments: patch.args, block: patch.block?.reason } : undefined;
          },
          async afterTool(call, executed, _api, ctx) {
            const thrown = scope.thrownFailures.get(call.id);
            scope.thrownFailures.delete(call.id);
            if (isBashSequenceEnvelope(call.name, call.arguments)) return undefined;
            // pi-durable also runs afterTool on results it writes itself (blocked, unavailable, aborted); host
            // hooks only see executed calls, as before.
            if (executed.diagnostics?.some((diagnostic) => HARNESS_TOOL_CODES.has(diagnostic.code ?? '')))
              return scope.terminatingCalls.delete(call.id)
                ? { ...executed, control: { ...executed.control, terminate: true } }
                : undefined;
            const details = executed.details;
            const detailsRecord =
              details !== null && typeof details === 'object' && !Array.isArray(details) ? details : undefined;
            const result =
              thrown && executed.isError && detailsRecord?.failure === undefined
                ? { ...executed, details: { ...detailsRecord, failure: thrown } }
                : executed;
            const patch = await runAtBoundary(
              hooks.run(
                'after_tool',
                {
                  toolCallId: call.id,
                  toolName: call.name,
                  args: call.arguments as Record<string, JsonValue>,
                  content: result.output ?? [],
                  details: result.details,
                  isError: result.isError ?? false,
                  usage: result.usage,
                },
                ctx,
              ),
            );
            const { content: patchedOutput, terminate: _terminate, ...patchFields } = patch ?? {};
            return patch
              ? {
                  ...result,
                  ...patchFields,
                  ...(patchedOutput === undefined ? {} : { output: patchedOutput }),
                  control:
                    patch.terminate || scope.terminatingCalls.delete(call.id)
                      ? { ...result.control, terminate: true }
                      : result.control,
                }
              : scope.terminatingCalls.delete(call.id)
                ? { ...result, control: { ...result.control, terminate: true } }
                : result === executed
                  ? undefined
                  : result;
          },
        }),
        hook(CompactionTask, {
          async beforeCompact(input, api, ctx) {
            const taskId = String(api.taskId);
            if (input.activeTool)
              return runActiveToolBeforeCompact(
                scope,
                { activeTool: input.activeTool, firstKept: input.firstKept, entries: input.entries },
                taskId,
                ctx.abortSignal,
              );
            // Another conversation's manual compaction keeps nothing; a threshold compaction here waits for later.
            const swapped = scope.manualCompaction.conversationId;
            if (input.reason === 'threshold' && swapped !== undefined && swapped !== String(api.conversationId))
              return { kind: 'decline' };
            // A clear keeps nothing and summarizes nothing, so no extension or model is asked for a summary.
            if (scope.manualCompaction.clear && swapped === String(api.conversationId)) {
              scope.recordCompactionMeta(taskId, { source: 'clear', fromHook: false });
              return { kind: 'summary', summary: CLEARED_SUMMARY };
            }
            const switching = input.reason === 'manual' && input.instructions?.startsWith('[po-settings-switch]');
            if (!switching && input.reason === 'manual' && !scope.hasSubstantiveManualCompactionContent(input.view)) {
              return { kind: 'decline' };
            }
            const recordFallback = async () => {
              const agent = await scope.conversation.agent(ctx);
              scope.recordCompactionMeta(taskId, {
                source: 'native_fallback',
                fromHook: false,
                ...(agent.model ? { model: `${agent.model.provider}/${agent.model.modelId}` } : {}),
              });
            };
            if (!scope.options.beforeCompaction) {
              if (switching) return { kind: 'decline' };
              await recordFallback();
              return undefined;
            }
            const entries = projectDurableEntries(input.entries);
            const messages = scope.restoreCustomContextMessages(input.messages, input.view);
            const patch = await runAtBoundary(
              hooks.run(
                'before_compaction',
                {
                  reason: input.reason,
                  taskId,
                  customInstructions: input.instructions,
                  preparation: compactionPreparation(entries, messages, input, scope.options.compaction),
                },
                ctx,
              ),
            );
            if (ctx.abortSignal?.aborted) {
              scope.compactionMetaByTaskId.delete(taskId);
              ctx.abortSignal.throwIfAborted();
            }
            if (patch?.decline || (switching && !patch?.compaction?.summary.trim())) return { kind: 'decline' };
            if (patch?.compaction) {
              const source = patch.source ?? patch.compaction.source ?? 'po_autocompact';
              recordCompactionPatchMeta(scope, taskId, source, patch.compaction);
              return { kind: 'summary', summary: patch.compaction.summary };
            }
            await recordFallback();
            return undefined;
          },
        }),
      ],
    });
  };
};
