/**
 * Admission and drain for one plugin generation's in-flight work: Effect invocations, tool calls, API requests
 * and protocol methods all hold a lease while they run.
 *
 * DESIGN PATTERNS:
 * - Retiring a generation first closes admission (new calls get a typed RELOADING), then waits for leases to
 *   drain within a bound, and only then aborts what is still running. A healthy long call finishes on the
 *   generation it started on instead of being interrupted by a swap.
 * - The force signal is what invocations listen to; admission closing alone never interrupts anything.
 * - A defect seen while serving a call is reported to `onFault` so the generation's health (and its probation)
 *   hears it; only that caller sees the typed failure.
 *
 * AVOID:
 * - Waiting without a bound: a call that never ends must not hold the scope's queue forever.
 */

import { type AsyncContextCarrier, type PoAsyncContextService, RELOADING } from '@agimon-ai/po-contract';
import {
  awaitDiPreEntry,
  DiGenerationGate,
  type DiGenerationIdentity,
  type DiInvocationContext,
} from '@agimon-ai/po-di/lifecycle';
import type { DiPublicationOwner } from '@agimon-ai/po-di/transaction';
import { Cause, Effect, Exit, Scope } from 'effect';

import { ApprovalPendingError } from '../dataTypes/approvalGateErrors';
import { PluginGenerationFaultError } from '../dataTypes/effectErrors';
import type { PoHeadlessTool } from '../schemas/headless';
import type { PoApi, PoApiContext, PoApiHandler } from '../schemas/packageApi';
import type { PoPluginTool } from '../schemas/pluginContributions';
import type { PoServerHostService } from '../schemas/serverPlugin';
import { protocolErrorOf, reloadingError } from './reloadErrors';

/** Bound for a two-phase retirement's lease drain; past it the remaining calls are interrupted as RELOADING. */
export const GENERATION_LEASE_DRAIN_TIMEOUT_MS = 30_000;

let boundGenerationContext: AsyncContextCarrier<DiInvocationContext | undefined> | undefined;

/**
 * Bind generationContext to the host PoAsyncContextService once per isolate.
 * Never replaces an existing carrier, so concurrent hosts sharing an isolate cannot
 * clobber in-flight invocation contexts.
 */
export function bindGenerationContext(
  asyncContext: PoAsyncContextService,
): AsyncContextCarrier<DiInvocationContext | undefined> {
  return (boundGenerationContext ??= asyncContext.create<DiInvocationContext | undefined>());
}

export const generationContext: AsyncContextCarrier<DiInvocationContext | undefined> = {
  run: (value, fn) => {
    if (!boundGenerationContext) {
      // Standalone roots without a bound host AsyncContext cannot hold an active invocation context.
      if (value === undefined) return fn();
      throw new Error('This operation requires generationContext to be bound to the host AsyncContext service.');
    }
    return boundGenerationContext.run(value, fn);
  },
  current: () => boundGenerationContext?.current(),
};
export type PoGenerationFaultKind = 'defect' | 'failure' | 'success';

/** A detached operation inherits cancellation until the submitting request releases its lease. */
export function untilHandoff(sender: Extract<DiInvocationContext, { kind: 'request' }>['scope']): AbortSignal {
  const handoff = new AbortController();
  const cancel = () => handoff.abort(sender.signal.reason);
  sender.signal.addEventListener('abort', cancel, { once: true });
  sender.onRelease(() => sender.signal.removeEventListener('abort', cancel));
  return handoff.signal;
}
interface GenerationOptions {
  readonly generationId?: number;
  readonly scopeId?: string;
  readonly nodeKey?: string;
  readonly incarnation?: number;
  readonly identity?: DiGenerationIdentity;
  readonly providers?: readonly { admitBorrow(): boolean }[];
  readonly hasPendingPublications?: () => boolean;
  readonly pendingPublications?: () => Effect.Effect<void>;
  readonly watching?: () => boolean;
  readonly record?: (kind: PoGenerationFaultKind) => void;
  readonly onFault?: (cause: unknown, kind: PoGenerationFaultKind) => void;
}

// Anonymous gates must not collide with positive host generation IDs.
let anonymousId = 0;

export type PoGenerationGate = InvocationFaultAdapter;
export class InvocationFaultAdapter extends DiGenerationGate {
  readonly #reported = new WeakSet<object>();
  readonly #onFault: GenerationOptions['onFault'];
  readonly #providers: GenerationOptions['providers'];
  readonly #watching: GenerationOptions['watching'];
  readonly #record: GenerationOptions['record'];
  #upstream?: InvocationFaultAdapter;
  readonly #hasPendingPublications: GenerationOptions['hasPendingPublications'];
  readonly #pendingPublications: GenerationOptions['pendingPublications'];

  constructor(options: GenerationOptions) {
    super({
      generationId: options.generationId ?? --anonymousId,
      scopeId: options.scopeId,
      nodeKey: options.nodeKey,
      incarnation: options.incarnation,
      identity: options.identity,
      carrier: generationContext,
      leaseDrainMs: GENERATION_LEASE_DRAIN_TIMEOUT_MS,
    });
    this.#onFault = options.onFault;
    this.#watching = options.watching;
    this.#record = options.record;
    this.#providers = options.providers;
    this.#hasPendingPublications = options.hasPendingPublications;
    this.#pendingPublications = options.pendingPublications;
  }

  #publication?: ReturnType<DiPublicationOwner['stage']>;

  stagePublication(owner: DiPublicationOwner, metadata?: unknown) {
    const providers = this.#providers?.filter(
      (provider): provider is DiGenerationGate => provider instanceof DiGenerationGate,
    );
    return (this.#publication = owner.stage(this, providers, metadata));
  }

  get active() {
    return this.classACount;
  }

  override admitRequest(signal?: AbortSignal) {
    const publication = this.#publication;
    if (publication && generationContext.current()?.kind !== 'request') {
      const scope = Scope.makeUnsafe();
      const result = Effect.runSyncExit(Effect.provideService(publication.lease(signal), Scope.Scope, scope));
      const release = () => Effect.runSync(Scope.close(scope, Exit.void));
      if (Exit.isFailure(result)) {
        release();
        return undefined;
      }
      const ready = result.value;
      return { signal: ready.signal, run: <T>(fn: () => T) => ready.run(fn), release };
    }
    const lease = super.admitRequest(signal);
    const providers = this.#providers;
    if (!lease || !providers?.length) return lease;
    // Injected services are captured at mount, so calls need not pass through resolve().
    try {
      if (lease.run(() => providers.every((provider) => provider.admitBorrow()))) return lease;
    } catch (error) {
      lease.release();
      throw error;
    }
    lease.release();
    return undefined;
  }

  /** Pre-entry bounded, cancellable deferral on pending publications before a single admission retry. */
  async admitRequestDeferred(signal?: AbortSignal, timeoutMs = GENERATION_LEASE_DRAIN_TIMEOUT_MS) {
    const immediate = this.admitRequest(signal);
    if (immediate) return immediate;
    if (signal?.aborted) return undefined;
    const caller = generationContext.current();
    if (caller?.kind === 'request' && !caller.scope.active) return undefined;
    if (!this.#pendingPublications || (this.#hasPendingPublications && !this.#hasPendingPublications())) {
      return undefined;
    }
    const outcome = await Effect.runPromiseExit(awaitDiPreEntry(this.#pendingPublications(), { timeoutMs, signal }));
    if (Exit.isFailure(outcome) || outcome.value._tag !== 'ready') return undefined;
    return this.admitRequest(signal);
  }

  /** Synchronous hooks must stay synchronous. Asynchronous handlers retain the lease until settlement. */
  request<T>(name: string, fn: (signal: AbortSignal) => T, caller?: AbortSignal): T {
    const lease = this.admitRequest(caller);
    if (!lease) {
      caller?.throwIfAborted();
      throw reloadingError(name);
    }
    return this.invokeWithLease(lease, fn);
  }

  /** One settlement path for synchronous and deferred admission. */
  invokeWithLease<T>(
    lease: NonNullable<ReturnType<PoGenerationGate['admitRequest']>>,
    fn: (signal: AbortSignal) => T,
  ): T {
    try {
      lease.signal.throwIfAborted();
      const result = lease.run(() => fn(lease.signal));
      if (result && typeof result === 'object' && 'then' in result && typeof result.then === 'function') {
        return Promise.resolve(result).finally(lease.release) as T;
      }
      lease.release();
      return result;
    } catch (error) {
      lease.release();
      throw error;
    }
  }

  /** Pin the only probationary provider at publication. Never resolve a late fault against a newer graph. */
  inheritProbation(): void {
    if (!this.#providers?.length) return;
    // Visit each captured gate once, including both sides of diamonds and ambiguous subtrees.
    const pending = new Set(this.#providers);
    let owner: InvocationFaultAdapter | undefined;
    for (const provider of pending) {
      if (!(provider instanceof InvocationFaultAdapter) || !provider.open) continue;
      if (provider.#watching?.()) {
        if (owner) return;
        owner = provider;
      }
      for (const parent of provider.#providers ?? []) pending.add(parent);
    }
    if (!owner) return;
    // An unchanged, independent branch can also throw. Require every injected path to agree.
    for (const provider of this.#providers) {
      if (!(provider instanceof InvocationFaultAdapter) || (provider !== owner && provider.#upstream !== owner)) return;
    }
    this.#upstream = owner;
  }

  fault(cause: unknown, kind: PoGenerationFaultKind): void {
    if (kind === 'defect') {
      // The same defect may surface on both the fiber and its invocation.
      const value = Cause.isCause(cause) ? Cause.squash(cause) : cause;
      if (typeof value === 'object' && value !== null) {
        if (this.#reported.has(value)) return;
        this.#reported.add(value);
      }
    }
    this.#onFault?.(cause, kind);
    if (!this.open) return;
    // A nested invocation already reported its own defect. Do not charge it again along the call chain.
    if (
      kind === 'defect' &&
      Cause.isCause(cause) &&
      cause.reasons.some((reason) => Cause.isDieReason(reason) && reason.defect instanceof PluginGenerationFaultError)
    )
      return;
    if (this.#watching?.()) this.#record?.(kind);
    // Typed failures (for example, payment timeouts) belong to the caller, not an inferred dependency.
    else if (kind !== 'failure' && this.#upstream?.open) this.#upstream.#record?.(kind);
  }
}

export function makeGenerationGate(options: GenerationOptions = {}): PoGenerationGate {
  return new InvocationFaultAdapter(options);
}

/** Keep provider borrows alive through response consumption, error or cancellation. */
export function leasedApi(api: PoApi, gate: PoGenerationGate): PoApi {
  return {
    ...api,
    start: (context: PoApiContext) => {
      const handler = api.start(context);
      return {
        ...handler,
        ...(handler.retire ? { retire: handler.retire.bind(handler) } : {}),
        ...(handler.upgrade ? { upgrade: handler.upgrade.bind(handler) } : {}),
        fetch: async (...args: Parameters<PoApiHandler['fetch']>) => {
          const lease = await gate.admitRequestDeferred(args[0].signal);
          if (args[0].signal.aborted) {
            lease?.release();
            return new Response(null, { status: 499 });
          }
          if (!lease)
            return Response.json(
              { error: reloadingError(api.basePath).message, code: RELOADING },
              { status: 503, headers: { 'Retry-After': '1' } },
            );
          try {
            const response = await lease.run(() => handler.fetch(...args));
            if (!response.body) {
              lease.release();
              return response;
            }
            const reader = response.body.getReader();
            let cancelling = false;
            const finish = () => {
              lease.signal.removeEventListener('abort', abort);
              lease.release();
            };
            const cancel = async (reason: unknown) => {
              cancelling = true;
              lease.signal.removeEventListener('abort', abort);
              try {
                await lease.run(() => reader.cancel(reason));
              } finally {
                lease.release();
              }
            };
            let abort: () => void;
            const body = new ReadableStream<Uint8Array>({
              start(controller) {
                abort = () => {
                  controller.error(lease.signal.reason);
                  void cancel(lease.signal.reason).catch((error) => gate.fault(error, 'failure'));
                };
                if (lease.signal.aborted) abort();
                else lease.signal.addEventListener('abort', abort, { once: true });
              },
              async pull(controller) {
                try {
                  const result = await lease.run(() => reader.read());
                  if (cancelling) return;
                  if (result.done) {
                    finish();
                    controller.close();
                  } else controller.enqueue(result.value);
                } catch (error) {
                  if (cancelling) return;
                  finish();
                  controller.error(error);
                }
              },
              cancel,
            });
            return new Response(body, response);
          } catch (error) {
            lease.release();
            throw error;
          }
        },
        close: () => handler.close(),
      };
    },
  };
}

/**
 * The generation's host with every request-serving registration leased on \`gate\`: an API request or a protocol method
 * holds a lease while it runs, so retirement drains it instead of cutting it off, and a call arriving after admission
 * closed gets a typed RELOADING answer.
 */
export function leasedHost(host: PoServerHostService, gate: PoGenerationGate): PoServerHostService {
  const leased = Object.create(host) as PoServerHostService;
  return Object.assign(leased, {
    registerApi: (api: PoApi) => host.registerApi(leasedApi(api, gate)),
    registerChannel: (channel: Parameters<PoServerHostService['registerChannel']>[0]) =>
      host.registerChannel({
        ...channel,
        start(context) {
          const source = channel.start(context);
          return Object.assign(Object.create(source) as typeof source, {
            payloadFor: (...args: Parameters<typeof source.payloadFor>) =>
              gate.request(channel.frameType, () => source.payloadFor(...args)),
            close: () => source.close(),
          });
        },
        ...(channel.receive
          ? {
              receive: (...args: Parameters<NonNullable<typeof channel.receive>>) =>
                gate.request(channel.frameType, () => channel.receive!(...args)),
            }
          : {}),
      }),
    registerMethod: ((definition, handler) =>
      host.registerMethod(definition, (value, caller) =>
        gate.request(definition.service, () => handler(value, caller)),
      )) as PoServerHostService['registerMethod'],
  });
}

export function withExecution(tool: PoHeadlessTool | PoPluginTool, execute: PoHeadlessTool['execute']): PoHeadlessTool {
  const descriptors = Object.getOwnPropertyDescriptors(tool);
  return Object.create(Object.getPrototypeOf(tool), {
    ...descriptors,
    execute: {
      value: execute,
      enumerable: descriptors.execute?.enumerable ?? true,
      configurable: true,
      writable: true,
    },
  }) as PoHeadlessTool;
}

// Only the exact native invocation inherits its caller's operation key, never a nested or detached call.
const toolCallers = new WeakMap<AbortSignal, AbortSignal>();

export function toolOperationKey(signal: AbortSignal): AbortSignal {
  return toolCallers.get(signal) ?? signal;
}
/** Native and portable tools both enter the request carrier before executing. */
export function leasedTool(
  tool: PoHeadlessTool | PoPluginTool,
  gate: PoGenerationGate,
  host: PoServerHostService,
  signal: AbortSignal,
): PoHeadlessTool {
  if (!('kind' in tool))
    return withExecution(tool, async (id, params, caller, update, context) => {
      const combined = caller ? AbortSignal.any([signal, caller]) : signal;
      const lease = await gate.admitRequestDeferred(combined);
      if (!lease) {
        caller?.throwIfAborted();
        throw reloadingError(tool.name);
      }
      try {
        lease.signal.throwIfAborted();
        if (caller) toolCallers.set(lease.signal, caller);
        return await lease.run(() => tool.execute(id, params, lease.signal, update, context));
      } finally {
        toolCallers.delete(lease.signal);
        lease.release();
      }
    });
  return withExecution(tool, async (toolCallId, parameters, toolSignal, update, execution) => {
    const invocation = AbortSignal.any(toolSignal ? [toolSignal, signal, gate.signal] : [signal, gate.signal]);
    // The generation retired before this call started: a swap gap, not a tool failure.
    toolSignal?.throwIfAborted();
    const lease = await gate.admitRequestDeferred(invocation);
    if (toolSignal?.aborted) {
      lease?.release();
      toolSignal.throwIfAborted();
    }
    if (!lease || ((signal.aborted || gate.signal.aborted) && toolSignal?.aborted !== true)) {
      lease?.release();
      return { content: [{ type: 'text', text: reloadingError(tool.name).message }], isError: true };
    }

    try {
      lease.signal.throwIfAborted();
      return await lease.run(() =>
        tool.execute(parameters, {
          toolCallId,
          signal: lease.signal,
          cwd: execution.cwd,
          update: (result) => update?.(result),
          notify: (request) => execution.client.notify(request),
        }),
      );
    } catch (error) {
      if (toolSignal?.aborted && error === toolSignal.reason) throw error;
      // A genuine pending approval goes to the host, which records it and ends the turn; a forged one fails
      // `instanceof` and is masked below.
      if (error instanceof ApprovalPendingError) throw error;
      // A PoProtocolError's text is written for its reader; any other failure keeps its cause private (D1).
      // Generation lifecycle failures translate to typed RELOADING or unavailable text first.
      const retired = (signal.aborted || gate.signal.aborted) && toolSignal?.aborted !== true;
      const translated = retired ? reloadingError(tool.name) : protocolErrorOf(error);
      if (translated !== undefined) return { content: [{ type: 'text', text: translated.message }], isError: true };
      gate.fault(error, 'failure');
      host.context.onNotice(
        `tool '${tool.name}' failed (${error instanceof Error ? `${error.name}: ${error.message}` : String(error)})`,
      );
      return { content: [{ type: 'text', text: `The tool '${tool.name}' failed.` }], isError: true };
    } finally {
      lease.release();
    }
  });
}
