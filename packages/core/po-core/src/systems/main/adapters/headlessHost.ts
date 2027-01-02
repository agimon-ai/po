import { Value } from 'typebox/value';

import { ApprovalPendingError } from '../../../dataTypes/approvalGateErrors';
import { PO_APPROVAL_CONTRACT } from '../../../exports/approval';
import {
  isPoHeadlessPromptAdmissionError,
  type PoHeadlessActivity,
  type PoHeadlessCommand,
  type PoHeadlessEventName,
  type PoHeadlessExecutionContext,
  type PoHeadlessHook,
  type PoHeadlessHostService,
  type PoHeadlessResource,
  type PoHeadlessTool,
  type PoHeadlessToolResult,
  type PoHeadlessToolRestriction,
} from '../../../exports/headless';
import type { PoServerBundleEntry } from '../../../exports/serverPlugin';
import { PO_ASYNC_CONTEXT_CONTRACT } from '../../../schemas/hostServiceContracts';
import { type PoOperationRunResult } from '../../../schemas/operationHook';
import { generationContext, untilHandoff, withExecution } from '../../../server/generationGate';
import type { PoServerScope } from '../../../server/serverScope';
import { gateApproval } from '../../../services/approvalGate';
import type { HeadlessHostOptions } from '../types/headlessHost';
import { planHooks } from './headlessHookOrder';
import { runBestEffortHook } from './headlessHookPolicy';
import { HeadlessHostPreview } from './headlessHostPreview';
import type { HeadlessCaller } from './headlessHostSupport';
import {
  FLAT_SKILL_LIMIT,
  isBestEffortHookEligible,
  type Owned,
  reuseSkillText,
  toError,
  toolEffect,
  toolEffectFields,
} from './headlessHostSupport';
export { describeSkillTool, headlessHarnessSkill, systemPromptSkills } from './headlessHostSupport';

/** Retains packages and their state; only kernel-computed active contributions change. */
export class HeadlessHost extends HeadlessHostPreview implements PoHeadlessHostService {
  private hookBatches: ReturnType<typeof planHooks>['batches'] = new Map();
  forOwner(owner: PoServerBundleEntry, own: (cleanup: () => void) => void): PoHeadlessHostService {
    const caller: HeadlessCaller = { owner, own, generation: ++this.ownerGenerations };
    // Every call through the view runs with `caller` set, so an owned registration it makes carries the package.
    return new Proxy(this, {
      get: (target, property) => {
        const value: unknown = Reflect.get(target, property, target);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          const previous = target.caller;
          target.caller = caller;
          try {
            return (value as (...parameters: unknown[]) => unknown).apply(target, args);
          } finally {
            target.caller = previous;
          }
        };
      },
    });
  }

  private childWriter?: { entry: Owned<PoHeadlessTool>; tool: PoHeadlessTool };

  ownsCodeTool(name: string): boolean {
    return this.tools.get(name)?.source === '@agimon-ai/po-codemode';
  }

  get explicitChildWriter(): PoHeadlessTool | undefined {
    return this.childWriter?.tool;
  }

  constructor(scope: Pick<PoServerScope, 'resolve' | 'follow'>, options: HeadlessHostOptions) {
    super(scope.resolve(PO_ASYNC_CONTEXT_CONTRACT));
    this.scope = scope;
    this.options = options;
    this.selectionOverrides = new Set(options.selectionOverrides);
    this.applied = structuredClone(options.selection);
    this.requested = this.applied;
    this.applying = this.applied;
    this.stopApproval = scope.follow(PO_APPROVAL_CONTRACT, (approval) => {
      const stopTool = approval.registerExecutor('tool', (call, signal) => this.runApproved(call, signal));
      const stopGrant = approval.registerExecutor('grant', async (call) => this.mintGrant(call));
      return () => {
        stopTool();
        stopGrant();
      };
    });
    this.kernel.defineSlot<Owned<PoHeadlessToolRestriction>>('restrictions', (entries) => {
      this.restrictionsChanged = true;
      this.restrictions = entries
        .map((entry) => entry.value)
        .filter((restriction) => this.matchesApplying(restriction.when));
    });
    const applyTools = async (entries: readonly Owned<PoHeadlessTool>[]): Promise<void> => {
      const next = new Map<string, Owned<PoHeadlessTool>>();
      let writer: Owned<PoHeadlessTool> | undefined;
      for (const entry of this.selected(entries)) {
        if (!this.allowsTool(entry.value.name, 'local', toolEffect(entry.value))) {
          // Keep the selected implementation only when local presentation is the sole blocker.
          if (
            entry.value.name === 'write' &&
            this.allowsToolCapability('write') &&
            this.restrictions.every((rule) => rule.localOnly || !rule.excludedTools?.includes('write'))
          )
            writer ??= entry;
          continue;
        }
        if (!next.has(entry.value.name)) next.set(entry.value.name, entry);
      }
      const wrap = (entry: Owned<PoHeadlessTool>, childOnly = false): PoHeadlessTool =>
        withExecution(entry.value, async (id, parameters, signal, onUpdate, execution) => {
          if (signal?.aborted)
            throw Object.assign(
              new Error(`Tool '${entry.value.name}' was cancelled. Nothing ran.`, { cause: signal.reason }),
              { name: 'AbortError' },
            );
          await this.admitDispatch({ signal });
          const active = () =>
            this.activeSources.has(entry.source) &&
            (!childOnly
              ? this.tools.get(entry.value.name) === entry
              : this.childWriter?.entry === entry &&
                execution?.caller === 'child' &&
                execution.callerToolNames?.includes('write'));
          if (!active()) throw new Error(`Tool '${entry.value.name}' is no longer active`);
          const context = this.context;
          const caller =
            context.caller === 'child' || execution?.caller === 'child'
              ? 'child'
              : (execution?.caller ?? context.caller);
          // Trusted assistant approval admission is independent of the presence plugins observe.
          const trustedAssistant =
            entry.value.approval?.requirement === 'ask' && (await context.isTrustedAssistantSession?.()) === true;
          const interaction =
            trustedAssistant || context.interaction === 'unattended'
              ? 'unattended'
              : context.sessionContext?.interaction;
          const runTool = async (args: typeof parameters): Promise<PoHeadlessToolResult> => {
            const gate = await gateApproval({
              policy: entry.value.approval,
              operation: { kind: 'tool', name: entry.value.name },
              input: args,
              arguments: args,
              sessionId: context.sessionId,
              toolCallId: id,
              ...(caller === undefined ? {} : { caller }),
              ...(interaction === undefined ? {} : { interaction }),
              service: this.scope.resolve(PO_APPROVAL_CONTRACT),
              ...(signal === undefined ? {} : { signal }),
            });
            if (gate.ok === false && gate.pending === true)
              throw new ApprovalPendingError({
                approvalId: gate.approvalId,
                message: gate.reason,
                waitForDecision: gate.waitForDecision,
              });
            if (!gate.ok) throw new Error(gate.reason);
            signal?.throwIfAborted();
            return entry.value.execute(id, args, signal, onUpdate, {
              ...this.context,
              ...(execution?.callerToolNames === undefined ? {} : { callerToolNames: execution.callerToolNames }),
              ...(caller === 'child' && execution?.restrictedTools !== undefined
                ? {
                    restrictedTools: execution.restrictedTools,
                    ...(execution.forkReadonly
                      ? { forkReadonly: true as const, allowedMembers: execution.allowedMembers ?? {} }
                      : {}),
                    childAllows: execution.childAllows,
                    childCwd: execution.childCwd,
                    childEnvironment: execution.childEnvironment,
                    ...(execution.childAllowsEffect ? { childAllowsEffect: execution.childAllowsEffect } : {}),
                    ...(execution.childAllowsMember ? { childAllowsMember: execution.childAllowsMember } : {}),
                    ...(execution.verifyChildMember ? { verifyChildMember: execution.verifyChildMember } : {}),
                  }
                : {}),
              ...(execution?.toolContinuation ? { toolContinuation: execution.toolContinuation } : {}),
              ...(caller === undefined ? {} : { caller }),
            });
          };
          let ran: PoOperationRunResult<PoHeadlessToolResult>;
          try {
            ran = await this.runOperation(
              {
                operation: { kind: 'tool', name: entry.value.name },
                callId: id,
                args: [parameters],
                ...toolEffectFields(entry.value),
                validateArgs: (args) => {
                  if (args.length !== 1 || !Value.Check(entry.value.parameters, args[0]))
                    throw new Error('Patched tool arguments do not match its parameter schema. Nothing ran.');
                },
                ...(caller === undefined ? {} : { caller }),
                ...(interaction === undefined ? {} : { interaction }),
              },
              ([args]) => runTool(args as typeof parameters),
              signal,
            );
          } catch (error) {
            if (error instanceof ApprovalPendingError) {
              // The turn ends after this result; the decision resumes the session.
              // ponytail: the harness ends a round only when every call in it terminates, so a batch with an
              // ordinary call makes one more model request, which reads the receipt and stops. Ask for an
              // `afterTools` terminate task if that request ever matters.
              if (error.waitForDecision === true) this.terminatingCalls.add(id);
              return { content: [{ type: 'text', text: error.message }], details: { approvalId: error.approvalId } };
            }
            throw toError(error);
          }
          if (ran.status === 'blocked')
            throw Object.assign(
              new Error(
                [
                  `[blocked] ${entry.value.name}${ran.code ? ` (${ran.code})` : ''}: ${ran.reason} Nothing ran.`,
                  ...ran.notes,
                ].join('\n'),
              ),
              {
                operation: { kind: 'tool', name: entry.value.name },
                code: ran.code,
                reason: ran.reason,
                notes: ran.notes,
                ran: false,
                phase: 'before',
                terminate: ran.terminate,
              },
            );
          const notes = ran.notes.map((text) => ({ type: 'text' as const, text }));
          if (ran.status === 'pending')
            return {
              content: [{ type: 'text', text: ran.reason }, ...notes],
              details: { approvalId: ran.approvalId },
            };
          if (ran.failure !== undefined)
            throw Object.assign(
              new Error(
                [
                  `[failed review] ${entry.value.name}${ran.failureCode ? ` (${ran.failureCode})` : ''}: ${ran.failure} The call ran; its effects remain.`,
                  ...ran.notes,
                ].join('\n'),
              ),
              {
                operation: { kind: 'tool', name: entry.value.name },
                code: ran.failureCode,
                reason: ran.failure,
                notes: ran.notes,
                ran: true,
                phase: 'after',
                terminate: ran.terminate,
              },
            );
          return notes.length === 0 ? ran.value : { ...ran.value, content: [...ran.value.content, ...notes] };
        });
      const tools = [...next.values()].map((entry) => wrap(entry));
      this.childWriter = writer && { entry: writer, tool: wrap(writer, true) };
      await this.options.applyTools(tools);
      if (!this.startupSignal?.aborted && !this.disposed) this.tools = next;
    };
    this.defineAsyncSlot<Owned<PoHeadlessTool>>('tools', (entries) =>
      this.runInSelectionCallback(() => applyTools(entries)),
    );
    this.defineAsyncSlot<Owned<PoHeadlessResource>>('resources', (entries) =>
      this.runInSelectionCallback(async () => {
        if (this.disposed) return;
        const searchable = this.listSkills().length > FLAT_SKILL_LIMIT;
        this.resources = this.selected(entries);
        const resolved = await this.resolveResources(this.applying, 'apply');
        if (this.disposed || this.startupSignal?.aborted) return;
        const workspace = this.options.contextWorkspace;
        if (workspace)
          for (const resource of resolved) if (resource.kind === 'skill') reuseSkillText(workspace, resource);
        this.resolvedResources = resolved;
        await this.options.applyResources(this.resolvedResources);
        if (this.disposed || this.startupSignal?.aborted) return;
        // Resources can cross the cutoff even when the tool declarations are unchanged.
        if (searchable !== this.listSkills().length > FLAT_SKILL_LIMIT)
          await applyTools(this.kernel.activeValues<Owned<PoHeadlessTool>>('tools'));
      }),
    );
    this.kernel.defineSlot<Owned<PoHeadlessCommand>>('commands', (entries) => {
      const next = new Map<string, Owned<PoHeadlessCommand>>();
      for (const entry of this.selected(entries)) if (!next.has(entry.value.name)) next.set(entry.value.name, entry);
      this.commands = next;
    });
    this.kernel.defineSlot<Owned<PoHeadlessHook>>('hooks', (entries) => {
      const plan = planHooks(this.selected(entries), (error) => this.options.onError?.(error, 'hook'));
      this.hooks = plan.ordered;
      this.hookBatches = plan.batches;
      this.hookPlan = plan.ordering;
    });
    this.defineAsyncSlot<Owned<PoHeadlessActivity>>('activities', (entries) =>
      this.runInSelectionCallback(async () => {
        const desired = new Set(this.selected(entries));
        for (const [entry, stop] of [...this.activities].reverse()) {
          if (desired.has(entry)) continue;
          this.activities.delete(entry);
          try {
            await stop();
          } catch (error) {
            // A package's activity that fails to stop is reported; the others still stop and start.
            this.options.onError?.(error, 'activity');
          }
        }
        for (const entry of desired) {
          if (this.disposed || this.startupSignal?.aborted) return;
          if (this.activities.has(entry)) continue;
          const report = this.recordLayerStep;
          const started = report ? performance.now() : 0;
          try {
            const stop = await entry.value.start(this.options.context(this.applying));
            this.activities.set(entry, stop);
          } catch (error) {
            if (!this.optionalSource(entry.source)) throw toError(error);
            this.options.onError?.(error, 'activity');
          } finally {
            report?.('activity_start', performance.now() - started, entry.source);
          }
        }
      }),
    );
  }

  hasHook(event: PoHeadlessEventName): boolean {
    return this.hooks.some((hook) => hook.value.event === event && !this.disabledBestEffortHooks.has(hook));
  }

  async dispatchHook(
    event: PoHeadlessEventName,
    payload: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
    /** Sees each hook with its result, in dispatch order. */
    observe?: (hook: PoHeadlessHook, result: unknown, source: string) => void,
  ): Promise<unknown[]> {
    // Tool notifications can outlive their publisher while earlier observers settle.
    // Give each observer its own admission without detaching decision hooks or reviving stale callers.
    if (event === 'tool_execution_start' || event === 'tool_execution_update' || event === 'tool_execution_end') {
      const caller = generationContext.current();
      if (caller?.kind === 'request' && caller.scope.active) {
        caller.scope.signal.throwIfAborted();
        const handoff = untilHandoff(caller.scope);
        const delivery = signal ? AbortSignal.any([signal, handoff]) : handoff;
        return generationContext.run(undefined, () => this.dispatchHook(event, payload, delivery, observe));
      }
    }
    await this.admitDispatch({ signal });
    const results: unknown[] = [];
    const revision = this.appliedRevision;
    const promptRevision = this.promptCompositionRevision;
    let current = payload;
    const run = async (hook: Owned<PoHeadlessHook>) => {
      this.assertReady();
      signal?.throwIfAborted();
      if (!this.hooks.includes(hook) || this.disabledBestEffortHooks.has(hook)) return;
      let result: unknown;
      let hookDurationMs = 0;
      const deferReport = event === 'session_start';
      const isOptInBestEffort = hook.value.bestEffort === true && isBestEffortHookEligible(event);
      const SETTLEMENT_HOOK_LABEL_SAFETY_CHARS = 100;
      const releaseNotice =
        event === 'agent_end' || event === 'agent_settled'
          ? this.options.showSettlementHook?.(
              (hook.value.name?.trim() || hook.source).slice(0, SETTLEMENT_HOOK_LABEL_SAFETY_CHARS),
            )
          : undefined;
      let failed = false;
      try {
        const invoke = (context: PoHeadlessExecutionContext) =>
          this.invokeHook(hook, () => hook.value.handle(current as never, context), !deferReport);
        const invoked = isOptInBestEffort
          ? await runBestEffortHook(
              hook,
              this.context,
              signal,
              this.options,
              () => this.disabledBestEffortHooks.add(hook),
              invoke,
            )
          : await invoke(signal ? { ...this.context, signal } : this.context);
        result = invoked.value;
        hookDurationMs = invoked.durationMs;
        signal?.throwIfAborted();
      } catch (error) {
        if (isPoHeadlessPromptAdmissionError(error) || signal?.aborted) {
          if (deferReport) {
            void Promise.resolve(
              this.options.onHookTiming?.({ event, owner: hook.source, durationMs: hookDurationMs, failed: true }),
            ).catch((error) => this.options.onError?.(error, 'hook'));
          }
          if (isPoHeadlessPromptAdmissionError(error)) throw error;
          signal?.throwIfAborted();
        }
        failed = true;
        this.options.onError?.(error, 'hook');
      } finally {
        releaseNotice?.();
      }
      if (event === 'session_start') {
        // Startup hooks may register retained contributions. Finish their queued reconciliation
        // before the next hook, without relaxing dispatch guards during the transition.
        const tailStarted = performance.now();
        await this.tail;
        const tailDrainMs = performance.now() - tailStarted;
        void Promise.resolve(
          this.options.onHookTiming?.({
            event,
            owner: hook.source,
            durationMs: hookDurationMs,
            tailDrainMs,
            failed,
          }),
        ).catch((error) => this.options.onError?.(error, 'hook'));
        this.assertReady();
      }
      if (failed) return;
      return { hook, result };
    };
    dispatch: for (const batch of this.hookBatches.get(event) ?? []) {
      const completed =
        batch.length === 1
          ? [await run(batch[0]!)]
          : (await Promise.allSettled(batch.map(run))).map((item) => {
              if (item.status === 'rejected') throw item.reason;
              return item.value;
            });
      for (const invocation of completed) {
        if (!invocation) continue;
        const { hook, result } = invocation;
        results.push(result);
        observe?.(hook.value, result, hook.source);
        if (result && typeof result === 'object' && !Array.isArray(result)) {
          const patch = result as Record<string, unknown>;
          // Execution hooks compose in resolved order.
          const fields =
            event === 'context'
              ? ['messages', 'systemPrompt']
              : event === 'tool_call'
                ? ['args']
                : event === 'tool_result'
                  ? ['content', 'details', 'isError', 'usage']
                  : event === 'before_agent_start'
                    ? ['systemPrompt']
                    : event === 'before_provider_request'
                      ? ['payload']
                      : [];
          for (const field of fields) {
            if (event === 'before_agent_start' && typeof patch[field] !== 'string') continue;
            if (patch[field] !== undefined) current = { ...current, [field]: patch[field] };
          }
          // Denials and structural decisions use upstream first-result semantics.
          if (event === 'tool_call' && patch.block !== undefined) break dispatch;
          if (
            event === 'session_before_compact' &&
            ((patch.cancel !== undefined && patch.cancel !== false) ||
              (patch.decline !== undefined && patch.decline !== false) ||
              patch.compaction !== undefined)
          )
            break dispatch;
        }
      }
    }
    if (event === 'before_agent_start' || event === 'context' || event === 'tool_call') {
      this.assertReady();
      const changed =
        event === 'before_agent_start'
          ? promptRevision !== this.promptCompositionRevision
          : revision !== this.appliedRevision;
      if (changed) {
        throw new Error(
          event === 'before_agent_start'
            ? 'Selection changed while preparing the system prompt'
            : `Selection changed while dispatching ${event}`,
        );
      }
    }
    if (
      event === 'tool_result' &&
      typeof payload.toolCallId === 'string' &&
      this.terminatingCalls.delete(payload.toolCallId)
    )
      results.push({ terminate: true });
    return results;
  }
}

/** Overlay only the host-owned fields. Enumeration must not materialize execution accessors. */
export function projectTool<T extends object>(tool: T, fields: Partial<T>): T {
  return Object.create(Object.getPrototypeOf(tool), {
    ...Object.getOwnPropertyDescriptors(tool),
    ...Object.getOwnPropertyDescriptors(fields),
  }) as T;
}
