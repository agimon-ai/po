import {
  LiveDoc,
  type TaskId,
  type Conversation,
  type ConversationId,
  type EntryRecord,
  type SubmissionId,
  type ToolRegistration,
} from '@agimon-ai/po-agent';
import { projectDurableEntries } from '@agimon-ai/po-agent/sessionFormat';
import { awaitWithContext, withAbortSignal, type Context } from '@agimon-ai/po-contract/context';
import { declarationsEqual } from '@earendil-works/pi-ai/utils/transcript';
import { Effect, Equal, Exit } from 'effect';

import { HarnessToolFailure, HarnessWriteFailure } from '../dataTypes/directHarnessRuntimeErrors';
import { runPoBoundaryPromise } from '../schemas/effectBoundary';
import type { HumanActor } from '../schemas/humanIdentity';
import { singleFailure } from '../services/effectBoundary';
import { runWithHostTelemetry } from '../services/hostTelemetry';
import { formatSkillsForSystemPrompt } from '../services/skillPrompt';
import { createToolContinuation, sameContinuationRegistration } from '../services/toolContinuation';
import type { ContextRequest } from '../services/turnSeams/type';
import type { DirectHarnessFrame, AgentHarnessTool } from '../types/server/directHarnessRuntime';
import {
  AGENT_LOCKED_ERROR,
  PO_ENTRY_KIND,
  UNLISTED_PROMPT_SECTION,
  asHarnessError,
  json,
  thrownToolFailure,
} from './directHarnessRuntimeHelpers';
import type {
  LaneRuntimeScope,
  ObservedCompactionMeta,
  OperationPromptResolver,
  RenderedPrompt,
} from './directHarnessRuntimeScope';

export const createRecordCompactionMeta =
  <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) =>
  (taskId: string, meta: ObservedCompactionMeta) => {
    scope.compactionMetaByTaskId.set(taskId, meta);
    if (scope.compactionMetaByTaskId.size > 64) {
      const oldest = scope.compactionMetaByTaskId.keys().next().value;
      if (oldest !== undefined) scope.compactionMetaByTaskId.delete(oldest);
    }
  };
export const isSubstantiveCompactionEntry = (raw: EntryRecord): boolean => {
  if (!raw.model?.length) return false;
  if (raw.kind === 'pi.compaction') return false;
  if (raw.kind === PO_ENTRY_KIND && raw.head === raw.id) return false;
  if (raw.kind === PO_ENTRY_KIND) {
    const projected = projectDurableEntries([raw])[0];
    if (projected?.type === 'message' && projected.message.role === 'custom' && projected.message.display === false) {
      return false;
    }
  }
  return true;
};
export const createHasSubstantiveManualCompactionContent =
  <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) =>
  (view: Awaited<ReturnType<Conversation['context']>>): boolean => {
    const start = view.head === undefined ? 0 : 1;
    const substantive = view.entries.slice(start).filter(scope.isSubstantiveCompactionEntry);
    if (substantive.length < 2) return false;
    if (
      !substantive.slice(1).some((raw) => {
        const role = raw.model?.[0]?.role;
        return role === 'user' || role === 'assistant';
      })
    ) {
      return false;
    }
    const headReason =
      view.head?.kind === 'pi.compaction' &&
      view.head.data &&
      typeof view.head.data === 'object' &&
      !Array.isArray(view.head.data)
        ? (view.head.data as { reason?: unknown }).reason
        : undefined;
    if (headReason === 'manual') {
      return substantive.some((raw) => raw.id > view.head!.id);
    }
    return true;
  };
export const createAssertUnlocked =
  <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) =>
  () => {
    if (scope.state.agentLocked) throw new Error(AGENT_LOCKED_ERROR);
  };
export const createFlushToolBoundary =
  <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) =>
  (): Promise<void> => {
    if (scope.toolBoundaryDrain) return scope.toolBoundaryDrain;
    scope.toolBoundaryDrain = (async () => {
      while (scope.toolBoundaryQueue.length && !scope.state.disposed && !scope.disposePromise) {
        await scope.toolBoundaryQueue.shift()!.run();
      }
    })().finally(() => {
      scope.toolBoundaryDrain = undefined;
    });
    return scope.toolBoundaryDrain;
  };
export const createEmit =
  <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) =>
  (frame: DirectHarnessFrame) => {
    for (const listener of scope.listeners) {
      try {
        listener(frame);
      } catch (error) {
        runWithHostTelemetry(
          scope.options.platform.telemetry,
          Effect.logWarning('Direct harness presentation listener failed.', error),
        );
      }
    }
  };

export const createWritable =
  <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) =>
  async <T>(work: () => Promise<T>): Promise<T> => {
    if (scope.state.disposed || scope.state.quarantined)
      throw new Error('Direct harness writes are unavailable', { cause: scope.state.failure });
    const exit = await runPoBoundaryPromise(
      Effect.tryPromise({
        try: async () => {
          await scope.storage.assertWritable();
          return await work();
        },
        catch: (cause) => new HarnessWriteFailure({ cause }),
      }).pipe(Effect.exit),
    );
    if (Exit.isSuccess(exit)) return exit.value;
    const failure = singleFailure(exit.cause)?.error;
    if (!(failure instanceof HarnessWriteFailure)) {
      throw new Error('Direct harness operation failed', { cause: exit.cause });
    }
    const error = failure.cause;
    const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
    if (
      typeof code === 'string' &&
      ['EACCES', 'EBUSY', 'EIO', 'EMFILE', 'ENFILE', 'ENOSPC', 'EPERM', 'EROFS'].includes(code)
    ) {
      scope.state.quarantined = true;
      scope.state.failure = error;
      scope.emit({ type: 'error', code: 'storage_quarantined', error: String(error) });
    }
    throw asHarnessError(error);
  };
export const operationGrantKey = (conversationId: ConversationId, requestId: string) =>
  JSON.stringify([conversationId, requestId]);
export const createOperationAuthority =
  <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) =>
  async (inputs: readonly SubmissionId[], conversationId: ConversationId, ctx: Context, executionKeys?: string[]) => {
    const placed = await Promise.all(
      inputs.map(async (id) => {
        const submission = await scope.storage.storage.submission(id, ctx);
        const entry =
          submission?.type === 'input' && submission.status === 'placed'
            ? (await scope.storage.storage.entry(conversationId, submission.entry, ctx))?.entry
            : undefined;
        const data =
          entry?.kind === PO_ENTRY_KIND
            ? (entry.data as { operationActor?: Partial<HumanActor>; operationModelPrompt?: boolean })
            : undefined;
        return { submission, data };
      }),
    );
    if (executionKeys && scope.executionGrants.size) {
      for (const { submission } of placed) {
        if (
          submission?.type !== 'input' ||
          submission.status !== 'placed' ||
          submission.conversationId !== conversationId
        )
          throw new Error('Verified operation actor unavailable.');
        const key = scope.operationGrantKey(conversationId, submission.requestId ?? '');
        if (scope.executionGrants.has(key)) executionKeys.push(key);
      }
    }
    const tagged = placed.filter(({ data }) => data?.operationModelPrompt === true);
    if (!scope.operationModelPrompt && !tagged.length) return undefined;
    // A generation cannot merge detached authority with ordinary inputs or another grant.
    if (tagged.length && (tagged.length !== 1 || placed.length !== 1))
      throw new Error('Operation-specific authority requires exactly one placed input.');
    const actors = placed.map(({ submission, data }): Extract<HumanActor, { kind: 'member' }> => {
      if (
        submission?.type !== 'input' ||
        submission.status !== 'placed' ||
        submission.conversationId !== conversationId
      )
        throw new Error('Verified operation actor unavailable.');
      const actor = data?.operationActor;
      if (
        actor?.kind !== 'member' ||
        typeof actor.issuer !== 'string' ||
        !actor.issuer ||
        typeof actor.subject !== 'string' ||
        !actor.subject
      )
        throw new Error('Verified operation actor unavailable.');
      return { kind: 'member', issuer: actor.issuer, subject: actor.subject };
    });
    let resolve: OperationPromptResolver | undefined;
    if (tagged.length) {
      const submission = tagged[0]!.submission!;
      const key = scope.operationGrantKey(conversationId, submission.requestId ?? '');
      const grant = scope.operationGrants.get(key);
      if (!scope.operationModelPrompt || !grant || grant.submissionId !== submission.id)
        throw new Error('Operation-specific authority unavailable.');
      resolve = async (context, expectedVersion) => {
        if (scope.state.disposed || scope.operationGrants.get(key) !== grant)
          throw new Error('Operation-specific authority unavailable.');
        const result = await grant.resolve(context, expectedVersion);
        if (scope.state.disposed || scope.operationGrants.get(key) !== grant)
          throw new Error('Operation-specific authority unavailable.');
        context.abortSignal?.throwIfAborted();
        return result;
      };
    }
    return { actors, resolve };
  };
export const createResolveToolContext =
  <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) =>
  async (ctx: Context) =>
    typeof scope.options.toolContext === 'function'
      ? scope.options.toolContext(ctx)
      : (scope.options.toolContext as TContext);
export const createNativeTool =
  <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) =>
  (tool: AgentHarnessTool<TContext>): ToolRegistration => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    constrainedSampling: tool.constrainedSampling,
    prepareArguments: tool.prepareArguments ? (args) => tool.prepareArguments!(args) : undefined,
    replay: tool.replay ?? 'unsafe',
    executionMode: tool.executionMode,
    async execute(args, api, ctx) {
      function assertAvailable(continuation = false) {
        scope.assertUnlocked();
        if (
          scope.state.disposed ||
          scope.disposePromise ||
          scope.state.quarantined ||
          !scope.state.activeNames.has(tool.name) ||
          !scope.tools.some(
            (current) =>
              current === tool ||
              (continuation &&
                current.name === tool.name &&
                current.parameters === tool.parameters &&
                sameContinuationRegistration(tool, current)),
          )
        )
          throw new Error(`Tool '${tool.name}' is no longer active`);
      }
      assertAvailable();
      // Po tools report the whole output so far; pi-durable appends, so pass on only what is new.
      let reported = '';
      // Only this invocation gets the signal key. Nested calls and non-tool callers have no grant.
      const invocationContext = scope.operationModelPrompt ? withAbortSignal(AbortSignal.any([]), ctx) : ctx;
      const signal = scope.operationModelPrompt ? invocationContext.abortSignal : undefined;
      let boundRun: { taskId: TaskId; inputs: readonly SubmissionId[] } | undefined;
      if (signal)
        scope.toolMembers.set(signal, async () => {
          const active = async () => {
            signal.throwIfAborted();
            const live = await api.snapshot(LiveDoc, api.conversationId, ctx);
            const slot = live?.tools?.find(({ taskId, callId }) => taskId === api.taskId && callId === api.callId);
            if (
              slot?.status !== 'running' ||
              slot.name !== tool.name ||
              !live?.run?.inputs.length ||
              !scope.toolMembers.has(signal)
            )
              throw new Error('Verified operation actor unavailable.');
            return live.run;
          };
          const run = await active();
          const authority = await scope.operationAuthority(run.inputs, api.conversationId, ctx);
          if (!authority) throw new Error('Verified operation actor unavailable.');
          const { actors, resolve } = authority;
          if (resolve) await resolve(ctx);
          const current = await active();
          const member = actors[0]!;
          if (
            current.taskId !== run.taskId ||
            !Equal.equals(current.inputs, run.inputs) ||
            actors.some(({ issuer, subject }) => issuer !== member.issuer || subject !== member.subject) ||
            (boundRun && (boundRun.taskId !== run.taskId || !Equal.equals(boundRun.inputs, run.inputs)))
          )
            throw new Error('Verified operation actor unavailable.');
          boundRun ??= { taskId: run.taskId, inputs: [...run.inputs] };
          return member;
        });
      const invoke = async () => {
        const toolContext = await scope.resolveToolContext(ctx);
        // Durable can resume directly into a tool task. Check detached authority before native effects,
        // not just at model preparation, and use the same check for synthetic tool member resolution.
        const run = (await api.snapshot(LiveDoc, api.conversationId, ctx))?.run;
        if (run?.inputs.length) {
          const authority = await scope.operationAuthority(run.inputs, api.conversationId, ctx);
          if (authority?.resolve) {
            if (!signal) throw new Error('Operation-specific authority unavailable.');
            await scope.toolMembers.get(signal)!();
          }
        }
        assertAvailable();
        const pending = tool.execute(
          api.callId,
          args,
          (partial) => {
            const snapshot = partial.content.map((part) => (part.type === 'text' ? part.text : '')).join('');
            // ponytail: a snapshot that does not extend the last one (a placeholder replaced, or a tail-capped
            // buffer trimmed) is appended whole after a newline. Upgrade path: tools stream deltas instead.
            const chunk = snapshot.startsWith(reported) ? snapshot.slice(reported.length) : `\n${snapshot}`;
            reported = snapshot;
            if (chunk) api.output(chunk);
            if (partial.details !== undefined)
              void api
                .details(json(partial.details), ctx)
                .catch((error) => scope.emit({ type: 'error', error: String(error) }));
          },
          toolContext,
          {
            ...(scope.options.beforeTool && scope.options.afterTool
              ? {
                  toolContinuation: createToolContinuation({
                    toolName: tool.name,
                    parameters: tool.parameters,
                    beforeTool: scope.options.beforeTool,
                    afterTool: scope.options.afterTool,
                    assertAvailable: () => assertAvailable(true),
                  }),
                }
              : {}),
            invocationId: String(api.taskId),
            operationId: String(api.taskId),
            turnId: String(api.taskId),
            getMemo: (name) => api.memo(name, ctx),
            setMemo: async (name, value) => {
              if (value === undefined) throw new Error('Durable invocation memos cannot be deleted');
              await api.memo(name, value, ctx);
            },
          },
          invocationContext,
        );
        const result = await awaitWithContext(pending, ctx);
        return {
          output: result.content,
          isError: result.isError,
          ...(result.details === undefined ? {} : { details: json(result.details) }),
        };
      };
      try {
        // The tool keeps its existing context and wait policy; do not race it against a fiber signal.
        const exit = await runPoBoundaryPromise(
          Effect.tryPromise({ try: invoke, catch: (cause) => new HarnessToolFailure({ cause }) }).pipe(Effect.exit),
        );
        if (Exit.isSuccess(exit)) return exit.value;
        const failure = singleFailure(exit.cause)?.error;
        if (!(failure instanceof HarnessToolFailure)) {
          scope.thrownFailures.set(api.callId, { kind: 'unknown', reason: 'Error' });
          throw new Error('Direct harness operation failed', { cause: exit.cause });
        }
        scope.thrownFailures.set(api.callId, thrownToolFailure(failure.cause));
        throw asHarnessError(failure.cause);
      } finally {
        if (signal) scope.toolMembers.delete(signal);
      }
    },
  });
export const inShownOrder = (previous: readonly string[], keys: readonly string[]): string[] => {
  const rank = new Map(previous.map((key, index) => [key, index]));
  const kept = keys.filter((key) => rank.has(key));
  kept.sort((left, right) => rank.get(left)! - rank.get(right)!);
  return [...kept, ...keys.filter((key) => !rank.has(key))];
};
export const createInOfferedOrder =
  <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) =>
  (candidates: readonly AgentHarnessTool<TContext>[]): ToolRegistration[] => {
    const rank = new Map(scope.offered.map((tool, index) => [tool.name, index]));
    const native = candidates.map(scope.nativeTool);
    const unchanged = (tool: ToolRegistration) => {
      const index = rank.get(tool.name);
      return index !== undefined && declarationsEqual(scope.offered[index]!, tool);
    };
    const kept = native.filter(unchanged).sort((left, right) => rank.get(left.name)! - rank.get(right.name)!);
    return [...kept, ...native.filter((tool) => !unchanged(tool))];
  };
export const createOfferedTools =
  <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) =>
  () =>
    scope.inOfferedOrder(scope.tools.filter((t) => scope.state.activeNames.has(t.name)));
export const createReadTranscriptOrder =
  <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) =>
  async (ctx: Context) => {
    const { shownOrder, offered } = await scope.conversation.transcriptOrder(ctx);
    scope.shownOrder = shownOrder;
    scope.offered = offered as ToolRegistration[];
  };
// Every section reads one render per generation: the first section builds it, the rest read it.
// A section rendering without it (the first failed) throws too, so each keeps its shown text.
// Text under a key the list missed shares the last, catch-all section rather than being dropped.
export const createListedSections =
  <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) =>
  (): readonly string[] => {
    const listed =
      typeof scope.options.systemPromptSections === 'function'
        ? scope.options.systemPromptSections()
        : scope.options.systemPromptSections;
    return listed?.length ? [...listed, UNLISTED_PROMPT_SECTION] : ['po'];
  };
export const createRenderPrompt =
  <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) =>
  async ({ keys, committed }: ContextRequest, ctx: Context): Promise<RenderedPrompt> => {
    if (scope.options.awaitContextReady) await scope.options.awaitContextReady(ctx.abortSignal);
    const dispatchCallbacks: (() => void)[] = [];
    const registerDispatch = (callback: () => void) => {
      dispatchCallbacks.push(callback);
    };
    const prompt =
      typeof scope.options.systemPrompt === 'function'
        ? await scope.options.systemPrompt(await scope.resolveToolContext(ctx), ctx, committed, registerDispatch)
        : (scope.options.systemPrompt ?? '');
    if (typeof prompt !== 'string') {
      const isTail = scope.options.isTailSection ?? (() => false);
      const parts = Object.entries({ ...prompt, ...committed });
      const sections = Object.fromEntries(parts.filter(([key]) => !isTail(key)));
      const tail = Object.fromEntries(parts.filter(([key]) => isTail(key)));
      const unlisted = Object.keys(sections).filter((key) => !keys.includes(key));
      const onDispatch =
        dispatchCallbacks.length && Object.keys(tail).length
          ? () => {
              for (const callback of dispatchCallbacks) callback();
            }
          : undefined;
      return {
        sections: unlisted.length
          ? { ...sections, [UNLISTED_PROMPT_SECTION]: unlisted.map((key) => sections[key]).join('\n\n') }
          : sections,
        tail,
        ...(onDispatch ? { onDispatch } : {}),
      };
    }
    const skills =
      scope.options.systemPrompt === undefined ? formatSkillsForSystemPrompt(scope.resources.skills ?? []) : '';
    return { sections: { [keys[0]!]: [prompt, skills].filter(Boolean).join('\n\n'), ...committed }, tail: {} };
  };
