import { Deferred, Effect, Exit, Schedule } from 'effect';
import type { TSchema } from 'typebox';
import { Value } from 'typebox/value';

import { PoBoundaryFailure } from '../../../dataTypes/effectBoundaryErrors';
import { parseLiveGrantFields, PO_APPROVAL_CONTRACT, type PoApprovedCall } from '../../../exports/approval';
import type { PoClientMetadata } from '../../../exports/clientMetadata';
import {
  isPoHeadlessPromptAdmissionError,
  type PoHeadlessActivity,
  type PoHeadlessCommand,
  type PoHeadlessHook,
  type PoHeadlessRegistration,
  type PoHeadlessResource,
  type PoHeadlessSelection,
  type PoHeadlessTool,
  type PoHeadlessToolResult,
} from '../../../exports/headless';
import type { PoHubMediaRegistration } from '../../../exports/hubChannel';
import type { PoCodemodeEffect } from '../../../schemas/codemode';
import { poBoundaryFailure, runPoBoundaryPromise } from '../../../schemas/effectBoundary';
import {
  PO_OPERATION_REVIEWERS_CONTRACT,
  type PoOperationCall,
  type PoOperationRunResult,
} from '../../../schemas/operationHook';
import { dispatchOperation, type OperationHookEntry } from '../../../services/operationDispatch';
import type { ResolvedHeadlessResource } from '../types/headlessHost';
import { approvalHookLedger } from './headlessApprovalLedger';
import { assertHookPolicy } from './headlessHookPolicy';
import { HeadlessHostSelection } from './headlessHostSelection';
import { type Owned, assertCurrentWhen, toError, toolEffectFields } from './headlessHostSupport';
import { ScopedWaitExecutionFence } from './scopedWaitExecutionFence';
// Leave the rest of the kernel slot deadline for installing the snapshot and updating tools.
const RESOURCE_APPLY_BUDGET_MS = 5_000;
const RESOURCE_APPLY_WORKERS = 4;

/** Approved calls, operations, registration, and resource resolution for the headless host. */
export abstract class HeadlessHostOperations extends HeadlessHostSelection {
  /** Runs an approved direct tool call against the tool as it is now: removed or inactive tools do not run. */
  protected async runApproved(call: PoApprovedCall, signal: AbortSignal): Promise<PoHeadlessToolResult> {
    await this.admitDispatch({ signal });
    const entry = this.tools.get(call.operation.name);
    const tool =
      entry !== undefined && this.activeSources.has(entry.source)
        ? entry.value
        : this.options.resolveApprovedTool?.(call.operation.name);
    if (tool === undefined) throw new Error(`Tool '${call.operation.name}' is no longer active. Nothing ran.`);
    signal.throwIfAborted();
    const id = `approval:${call.approvalId}`;
    const approvedCall = { approvalId: call.approvalId, strictArgs: tool.approval?.resolve !== undefined };
    const ran = await this.runOperation(
      {
        operation: { kind: 'tool', name: tool.name },
        callId: id,
        args: [call.input],
        ...toolEffectFields(tool),
        caller: 'main',
        approvedCall,
        validateArgs: (args) => {
          if (args.length !== 1 || !Value.Check(tool.parameters, args[0]))
            throw new Error('Patched tool arguments do not match its parameter schema. Nothing ran.');
        },
      },
      ([args]) => {
        // An approved replay is a direct host call: never carry a code-mode invocation stamp into it.
        const { invocation: _directCall, ...context } = this.context;
        return tool.execute(id, args, signal, undefined, { ...context, caller: 'main', approvedCall });
      },
      signal,
    );
    if (ran.status !== 'executed')
      return {
        content: [{ type: 'text', text: ran.reason }, ...ran.notes.map((text) => ({ type: 'text' as const, text }))],
        isError: ran.status === 'blocked',
        details:
          ran.status === 'pending'
            ? { approvalId: ran.approvalId }
            : {
                status: ran.status,
                operation: call.operation,
                code: ran.code,
                ran: false,
                phase: 'before',
              },
      };
    if (ran.failure !== undefined)
      return {
        content: [
          { type: 'text', text: `${ran.failure} The call ran; its effects remain.` },
          ...ran.notes.map((text) => ({ type: 'text' as const, text })),
        ],
        isError: true,
        details: { operation: call.operation, code: ran.failureCode, ran: true, phase: 'after' },
      };
    return {
      ...ran.value,
      content: [...ran.value.content, ...ran.notes.map((text) => ({ type: 'text' as const, text }))],
    };
  }

  /** Approving a `grant` request only mints the token; the agent's repeated call spends it after every hook re-runs. */
  protected async mintGrant(call: PoApprovedCall): Promise<PoHeadlessToolResult> {
    const raw = call.input as {
      formatVersion?: unknown;
      grant?: { sessionId?: unknown; owner?: unknown; operationName?: unknown; pin?: unknown };
      owner?: unknown;
      operationName?: unknown;
      pin?: unknown;
    } | null;
    const v2Grant =
      raw?.formatVersion === 2 && raw.grant !== null && typeof raw.grant === 'object' ? raw.grant : undefined;
    const grant = v2Grant ?? raw;
    if (
      typeof grant?.owner !== 'string' ||
      typeof grant.pin !== 'string' ||
      grant.operationName !== call.operation.name ||
      (v2Grant !== undefined && v2Grant.sessionId !== this.context.sessionId)
    )
      throw new Error('The approved grant is malformed. Nothing was granted.');
    const approval = this.scope.resolve(PO_APPROVAL_CONTRACT);
    const now = Date.now();
    const live = parseLiveGrantFields(raw, call.operation.name, now);
    if (live === null || (live && (!v2Grant || !approval?.mintHookGrant)))
      throw new Error('Invalid, expired or unavailable Live grant. Nothing was granted.');
    const expiresAt = Math.min(now + 15 * 60 * 1000, live?.liveExpiresAt ?? Infinity);
    if (approval?.mintHookGrant !== undefined) {
      await approval.mintHookGrant({
        approvalId: call.approvalId,
        sessionId: this.context.sessionId,
        owner: grant.owner,
        operationKind: 'grant',
        operationName: call.operation.name,
        pin: grant.pin,
        expiresAt,
      });
    } else {
      await this.grants.mint({
        sessionId: this.context.sessionId,
        owner: grant.owner,
        operationName: call.operation.name,
        pin: grant.pin,
      });
    }
    return {
      content: [
        {
          type: 'text',
          text: live
            ? 'Approved for Live settlement.'
            : `Approved. '${call.operation.name}' has not run yet: repeat the exact same call once to run it.`,
        },
      ],
    };
  }

  protected async invokeHook<T>(
    hook: Owned<PoHeadlessHook>,
    handle: () => T | Promise<T>,
    reportTiming = true,
  ): Promise<{ value: T; durationMs: number }> {
    const started = performance.now();
    const dialogBefore = this.options.dialogWaitMs?.() ?? 0;
    let failed = false;
    try {
      const value = await handle();
      const dialogDelta = Math.max(0, (this.options.dialogWaitMs?.() ?? 0) - dialogBefore);
      const durationMs = Math.max(0, performance.now() - started - dialogDelta);
      return { value, durationMs };
    } catch (error) {
      failed = true;
      throw toError(error);
    } finally {
      const dialogDelta = Math.max(0, (this.options.dialogWaitMs?.() ?? 0) - dialogBefore);
      const durationMs = Math.max(0, performance.now() - started - dialogDelta);
      const previous = this.hookStats.get(hook);
      this.hookStats.set(hook, {
        calls: (previous?.calls ?? 0) + 1,
        errors: (previous?.errors ?? 0) + Number(failed),
        totalDurationMs: (previous?.totalDurationMs ?? 0) + durationMs,
        maxDurationMs: Math.max(previous?.maxDurationMs ?? 0, durationMs),
        lastDurationMs: durationMs,
      });
      if (reportTiming) {
        void Promise.resolve(
          this.options.onHookTiming?.({
            event: hook.value.event,
            owner: hook.source,
            durationMs,
            failed,
          }),
        ).catch((error) => this.options.onError?.(error, 'hook'));
      }
    }
  }
  private readonly scopedWait = new ScopedWaitExecutionFence();
  readonly bindScopedWaitFence = this.scopedWait.bind;
  async runOperation<T>(
    call: PoOperationCall,
    perform: (args: readonly unknown[]) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<PoOperationRunResult<T>> {
    const scopedWaitFence = this.scopedWait.capture(call, this.tools.get(call.operation.name)?.source);
    await this.admitDispatch({ signal });
    const context = signal ? { ...this.context, signal } : this.context;
    const hooks: OperationHookEntry[] = [];
    for (const hook of this.hooks) {
      const { source, value } = hook;
      if (value.event === 'operation_before')
        hooks.push({
          owner: source,
          event: value.event,
          ...(value.failure === 'block' ? { failure: 'block' as const } : {}),
          handle: async (event) => (await this.invokeHook(hook, () => value.handle(event, context))).value,
        });
      else if (value.event === 'operation_after')
        hooks.push({
          owner: source,
          event: value.event,
          handle: async (event) => (await this.invokeHook(hook, () => value.handle(event, context))).value,
        });
    }
    const { review, lint } = this.scope.resolve(PO_OPERATION_REVIEWERS_CONTRACT) ?? {};
    const approval = this.scope.resolve(PO_APPROVAL_CONTRACT);
    const ledger = approvalHookLedger(approval) ?? this.grants;
    return dispatchOperation({
      call,
      perform,
      scopedWaitFence,
      ...(signal === undefined ? {} : { signal }),
      sessionId: this.context.sessionId,
      hooks,
      ledger,
      ...(review === undefined ? {} : { review }),
      ...(lint === undefined ? {} : { lint }),
      ...(approval === undefined ? {} : { approval }),
      onError: (error) => this.options.onError?.(error, 'hook'),
    }).then((result) => {
      if (result.status !== 'pending' && result.terminate) this.terminatingCalls.add(call.parentCallId ?? call.callId);
      return result;
    });
  }

  protected add<T>(slot: string, value: T): PoHeadlessRegistration {
    this.assertSelectionLive();
    const owner = this.caller?.owner;
    if (!owner) throw new Error('A headless contribution must have descriptor-owned package identity');
    assertCurrentWhen(owner.packageName, value);
    this.ready = false;
    this.contributionsChanged = true;
    this.syncDispatchReadiness();
    const registration = this.kernel.contribute(slot, {
      source: owner.packageName,
      layer: owner.packageName,
      value: { source: owner.packageName, value, generation: this.caller!.generation } satisfies Owned<T>,
    });
    let disposed = false;
    const dispose = (): void => {
      if (disposed) return;
      disposed = true;
      this.ready = false;
      this.contributionsChanged = true;
      this.syncDispatchReadiness();
      registration.dispose();
      this.requestContributionReconcile(slot);
    };
    this.caller?.own(dispose);
    this.requestContributionReconcile(slot);
    return { dispose };
  }

  registerTool<TParameters extends TSchema>(tool: PoHeadlessTool<TParameters>): PoHeadlessRegistration {
    return this.add('tools', tool);
  }
  registerResource(resource: PoHeadlessResource): PoHeadlessRegistration {
    return this.add('resources', resource);
  }
  registerCommand(command: PoHeadlessCommand): PoHeadlessRegistration {
    return this.add('commands', command);
  }
  /** True iff every active restriction that sets `effects` includes this effect. */
  allowsEffect(effect: PoCodemodeEffect): boolean {
    return this.restrictions.every((restriction) => restriction.effects?.includes(effect) ?? true);
  }
  registerHook(hook: PoHeadlessHook): PoHeadlessRegistration {
    assertHookPolicy(hook);
    return this.add('hooks', hook);
  }
  registerActivity(activity: PoHeadlessActivity): PoHeadlessRegistration {
    return this.add('activities', activity);
  }

  protected canRecoverSelection(): boolean {
    return (
      !this.disposed &&
      !this.ready &&
      !this.refreshing &&
      !this.contributionsChanged &&
      !this.restrictionsChanged &&
      this.recoveryRevision === this.requestedRevision &&
      this.appliedRevision === this.requestedRevision &&
      isPoHeadlessPromptAdmissionError(this.failure)
    );
  }

  listCommands(): Array<Pick<PoHeadlessCommand, 'name' | 'description'>> {
    const recovering = this.canRecoverSelection();
    if (!recovering) this.assertReady();
    return [...this.commands.values()]
      .filter(
        ({ source, value }) =>
          !recovering ||
          (value.selectionRecovery === true && this.activeSources.has(source) && this.availableSources.has(source)),
      )
      .map(({ value }) => ({ name: value.name, description: value.description }));
  }

  async dispatchCommand(name: string, args: string, client?: PoClientMetadata, media?: PoHubMediaRegistration) {
    const initial = this.commands.get(name);
    const recovering = this.canRecoverSelection() && initial?.value.selectionRecovery === true;
    if (!recovering) await this.admitDispatch();
    const command = this.commands.get(name);
    if (recovering && (!this.canRecoverSelection() || command?.value.selectionRecovery !== true)) this.assertReady();
    if (!command || !this.activeSources.has(command.source) || !this.availableSources.has(command.source))
      throw new Error(`Command '${name}' is inactive or unknown`);
    await command.value.execute(
      args,
      client || media ? { ...this.context, clientMetadata: client, mediaRegistration: media } : this.context,
    );
  }

  protected readonly resourceLifetime = new AbortController();
  private readonly resourceOwner = Symbol();
  get requiresContext(): boolean {
    return this.resources.some(({ value }) => value.kind === 'context' && value.required === true);
  }
  protected async resolveResources(
    selection: PoHeadlessSelection,
    phase: 'apply' | 'prompt' = 'prompt',
    requestSignal?: AbortSignal,
    onDispatch?: (callback: () => void) => void,
  ): Promise<readonly ResolvedHeadlessResource[]> {
    const base = this.options.context(selection);
    const controller = phase === 'apply' ? new AbortController() : undefined;
    const signals = [this.resourceLifetime.signal];
    if (this.startupSignal) signals.push(this.startupSignal);
    if (base.signal) signals.push(base.signal);
    if (requestSignal) signals.push(requestSignal);
    if (controller) signals.push(controller.signal);
    const context = { ...base, signal: AbortSignal.any(signals) };
    const resources = this.resources;
    const result: ResolvedHeadlessResource[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = controller ? Deferred.makeUnsafe<never, PoBoundaryFailure>() : undefined;
    if (controller && deadline) {
      timer = setTimeout(() => {
        const error = new Error(`Resource reads exceeded the ${RESOURCE_APPLY_BUDGET_MS}ms apply budget`);
        Deferred.doneUnsafe(deadline, Exit.fail(poBoundaryFailure(error)));
        controller.abort(error);
      }, RESOURCE_APPLY_BUDGET_MS);
    }
    const report = this.recordLayerStep;
    // One total per owner, not one telemetry event per skill file.
    // Measure the union of each package's read intervals, not the sum of overlapping workers.
    const times = report && new Map<string, { active: number; start: number; elapsed: number }>();
    const missing: string[] = [];
    const read = async (resource: Owned<PoHeadlessResource>, index: number) => {
      const required = resource.value.kind === 'context' && resource.value.required === true;
      // Applying a selection is not admission to the model. Never start remote required reads here.
      if (required && phase === 'apply') return;
      let value: string;
      let timing = times?.get(resource.source);
      if (times) {
        if (!timing) times.set(resource.source, (timing = { active: 0, start: 0, elapsed: 0 }));
        if (timing.active++ === 0) timing.start = performance.now();
      }
      try {
        if (required) {
          const reporting = this.options.resourceIssues;
          const load = Effect.tryPromise({
            try: async (signal) => {
              const text = await resource.value.read({ ...context, signal: AbortSignal.any([signal, context.signal]) });
              if (typeof text !== 'string' || !text.trim()) throw new Error('Missing required context');
              return text;
            },
            catch: poBoundaryFailure,
          }).pipe(
            // Keep the generation alive across transient catalog refreshes. Retry only the
            // failed read, never a tool or provider call, within the original admission budget.
            Effect.retry({
              schedule: Schedule.exponential('500 millis'),
              times: 3,
              while: () => !context.signal.aborted && !this.disposed,
            }),
            Effect.timeout('60 seconds'),
          );
          const guarded = reporting
            ? reporting.issues.track(
                this.resourceOwner,
                {
                  boundary: reporting.boundary,
                  provider: resource.source,
                  resource: resource.value.name,
                  operation: 'context',
                },
                load,
              )
            : load;
          value = await runPoBoundaryPromise(guarded, { signal: context.signal });
        } else {
          const collected: (() => void)[] | undefined =
            phase === 'prompt' && onDispatch && resource.value.kind === 'context' && resource.value.requestTail === true
              ? []
              : undefined;
          const pending = resource.value.read(
            collected ? { ...context, onRequestDispatch: (cb) => collected.push(cb) } : context,
          );
          const task = Effect.tryPromise({ try: async () => pending, catch: poBoundaryFailure });
          value = deadline
            ? await runPoBoundaryPromise(Effect.raceFirst(task, Deferred.await(deadline)))
            : await pending;
          if (collected && !this.disposed && value) for (const cb of collected) onDispatch!(cb);
        }
      } catch (error) {
        if (this.disposed) return;
        if (required) {
          // Collect every failure, but never pass a partial snapshot or remote error body to the model.
          missing.push(`${resource.source}/${resource.value.name}`);
          return;
        }
        // Optional resources remain best effort.
        this.options.onError?.(
          new Error(`Could not read headless resource '${resource.source}/${resource.value.name}'`, { cause: error }),
          'resource',
        );
        return;
      } finally {
        if (timing && --timing.active === 0) timing.elapsed += performance.now() - timing.start;
      }
      const resolved: ResolvedHeadlessResource = {
        source: resource.source,
        name: resource.value.name,
        kind: resource.value.kind,
        ...(resource.value.description === undefined ? {} : { description: resource.value.description }),
        ...(resource.value.path === undefined ? {} : { path: resource.value.path }),
        ...(resource.value.pinned === true ? { pinned: true } : {}),
        ...(resource.value.requestTail === true ? { requestTail: true } : {}),
        text: value,
      };
      this.resourceDeclarations.set(resolved, resource.value);
      result[index] = resolved;
    };
    // Parallelize only the applied snapshot. Live requests retain serial reads and never
    // inherit a partial boot snapshot. Index by declaration, not completion order.
    let next = 0;
    const worker = async () => {
      while (next < resources.length && !context.signal.aborted) {
        const index = next++;
        await read(resources[index]!, index);
      }
    };
    try {
      const count = controller ? Math.min(RESOURCE_APPLY_WORKERS, resources.length) : 1;
      await Promise.all(Array.from({ length: count }, worker));
    } finally {
      clearTimeout(timer);
    }
    if (times) for (const [owner, timing] of times) report?.('resource_reads', timing.elapsed, owner);
    if (phase === 'prompt') context.signal.throwIfAborted();
    if (missing.length) throw new Error(`Required context unavailable: ${missing.join(', ')}`);
    return result.filter(Boolean);
  }

  async close(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.resourceLifetime.abort();
    if (this.options.resourceIssues)
      await runPoBoundaryPromise(this.options.resourceIssues.issues.retire(this.resourceOwner));
    this.activeSources.clear();
    this.ready = false;
    this.applyingRevision = 0;
    this.syncDispatchReadiness();
    this.stopApproval();
    this.selectionListeners.clear();
    const failures: unknown[] = [];
    const collect = (work: () => unknown) =>
      Promise.resolve()
        .then(work)
        .catch((error: unknown) => failures.push(error));
    await collect(() => this.tail);
    await this.drainStartupMutations();
    for (const stop of [...this.activities.values()].reverse()) await collect(stop);
    this.activities.clear();
    await this.grants.clear(this.context.sessionId);
    this.terminatingCalls.clear();
    this.kernel.dispose();
    if (failures.length) throw new AggregateError(failures, 'Headless host cleanup failed');
  }
}
