import type { Context as IoContext } from '@agimon-ai/po-contract/context';
import { Context, Deferred, Effect, Exit, Layer } from 'effect';

import type { PoBoundaryFailure } from '../../dataTypes/effectBoundaryErrors';
import { CatalogError, ContextError, LifecycleHookError, ToolExecutionError } from '../../dataTypes/turnSeamErrors';
import { poBoundaryCause, poBoundaryFailure, runPoBoundaryPromise } from '../../schemas/effectBoundary';
import type { HookMap } from '../../types/server/directHarnessRuntime';
import { singleFailure } from '../effectBoundary';
import type {
  CatalogRevision,
  ContextRequest,
  LifecycleHookHandlers,
  LifecycleHookName,
  PreparedContext,
  ToolCall,
  ToolDeclaration,
  ToolInvocationMeta,
  ToolOutcome,
  ToolProgress,
  ToolSurfaceSource,
} from './type';
/**
 * The seams between a durable turn and what it calls: which tools it may offer, how a call runs, what each request
 * renders, and the hooks between. Internal ports over the existing callbacks, not a new wire protocol: only the
 * detached data below crosses a process, never a callback, `Scope`, `Context` or credential.
 */

export interface ToolCatalogShape {
  read(selection?: readonly string[]): Effect.Effect<CatalogRevision, CatalogError>;
}

export interface ToolExecutorShape {
  execute(call: ToolCall, progress?: ToolProgress): Effect.Effect<ToolOutcome, ToolExecutionError>;
}

export interface ContextProviderShape {
  prepare(request: ContextRequest, context: IoContext): Effect.Effect<PreparedContext, ContextError>;
}

export interface LifecycleHookPipelineShape {
  run<K extends LifecycleHookName>(
    hook: K,
    event: HookMap[K]['event'],
    context: IoContext,
  ): Effect.Effect<HookMap[K]['result'] | undefined, LifecycleHookError>;
}

export class ToolCatalog extends Context.Service<ToolCatalog, ToolCatalogShape>()('po/turn/tool-catalog') {}
export class ToolExecutor extends Context.Service<ToolExecutor, ToolExecutorShape>()('po/turn/tool-executor') {}
export class ContextProvider extends Context.Service<ContextProvider, ContextProviderShape>()(
  'po/turn/context-provider',
) {}
export class LifecycleHookPipeline extends Context.Service<LifecycleHookPipeline, LifecycleHookPipelineShape>()(
  'po/turn/lifecycle-hooks',
) {}

/** Correlation for the call in flight. Absent unless a caller sets it, and never consulted for authority. */
export const ToolInvocation = Context.Reference<ToolInvocationMeta | undefined>('po/turn/tool-invocation', {
  defaultValue: () => undefined,
});

// ponytail: receipts live in memory and past this cap the oldest settled ones go, so a resend after a restart or
// past the cap runs again. Running receipts are never dropped, so the map holds at most the cap plus the calls in
// flight. Upgrade: a durable receipt doc (needs schema review).
const MAX_RECEIPTS = 256;

/** A JSON round trip: the value crosses a wire with no callback in it, and no longer aliases its source. */
const detach = <T>(value: unknown): T => JSON.parse(JSON.stringify(value)) as T;

function canonical(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonical);
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
  );
}

/** Reads the live surface as detached declarations, at the surface's own revision. */
export function toolCatalog(source: Pick<ToolSurfaceSource, 'readSurface'>): ToolCatalogShape {
  return {
    read: (selection) =>
      Effect.try({
        try: () => {
          const surface = source.readSurface();
          const wanted = selection === undefined ? undefined : new Set(selection);
          return {
            revision: surface.revision,
            tools: surface.tools
              .filter((tool) => wanted === undefined || wanted.has(tool.name))
              .map((tool) =>
                detach<ToolDeclaration>({
                  name: tool.name,
                  label: tool.label ?? tool.name,
                  description: tool.description,
                  parameters: tool.parameters,
                }),
              ),
          };
        },
        catch: (cause) => new CatalogError({ message: 'The tool catalog is unavailable.', cause }),
      }),
  };
}

/**
 * Runs calls against the live surface. Checks the call against the surface now, not the declaration the model saw:
 * the source rechecks admission and restrictions again when the tool starts. Keeps one receipt per conversation and
 * call ID, so a duplicate returns the first run's outcome and a conflicting payload on the same ID never runs.
 * Interrupting the first caller aborts the run; a duplicate only stops waiting.
 */
export function toolExecutor(source: ToolSurfaceSource, maxReceipts = MAX_RECEIPTS): ToolExecutorShape {
  const receipts = new Map<
    string,
    { fingerprint: string; outcome: Deferred.Deferred<ToolOutcome, PoBoundaryFailure>; settled: boolean }
  >();
  const refuse = (call: ToolCall, reason: ToolExecutionError['reason'], message: string, cause?: unknown) =>
    Effect.fail(
      new ToolExecutionError({
        reason,
        callId: call.callId,
        tool: call.name,
        message,
        ...(cause === undefined ? {} : { cause }),
      }),
    );
  const settle = (
    call: ToolCall,
    outcome: Deferred.Deferred<ToolOutcome, PoBoundaryFailure>,
    controller?: AbortController,
  ) => {
    const toError = (wrapped: unknown) => {
      const cause = poBoundaryCause(wrapped);
      return new ToolExecutionError({
        reason: call.signal?.aborted || controller?.signal.aborted ? 'cancelled' : 'failed',
        callId: call.callId,
        tool: call.name,
        message: cause instanceof Error ? cause.message : String(cause),
        cause,
      });
    };
    const awaitOutcome = Deferred.await(outcome).pipe(Effect.mapError(toError));
    const signal = call.signal;
    const race =
      signal === undefined
        ? awaitOutcome
        : Effect.raceFirst(
            awaitOutcome,
            Effect.callback<never, ToolExecutionError>((resume) => {
              const stop = () => resume(Effect.fail(toError(signal.reason)));
              if (signal.aborted) {
                stop();
                return;
              }
              signal.addEventListener('abort', stop, { once: true });
              return Effect.sync(() => signal.removeEventListener('abort', stop));
            }),
          );
    return race.pipe(Effect.onInterrupt(() => Effect.sync(() => controller?.abort())));
  };
  const evict = () => {
    for (const [key, receipt] of receipts) {
      if (receipts.size <= maxReceipts) return;
      if (receipt.settled) receipts.delete(key);
    }
  };
  return {
    execute: (call, progress) =>
      Effect.suspend(() => {
        const key = JSON.stringify([call.conversationId, call.callId]);
        const fingerprint = JSON.stringify(canonical([call.name, call.arguments]));
        const prior = receipts.get(key);
        if (prior !== undefined)
          return prior.fingerprint === fingerprint
            ? settle(call, prior.outcome)
            : refuse(
                call,
                'conflicting_call',
                `Tool call '${call.callId}' was already issued with different input. Nothing ran.`,
              );
        if (call.signal?.aborted) return refuse(call, 'cancelled', `Tool '${call.name}' was cancelled. Nothing ran.`);
        let surface: ReturnType<ToolSurfaceSource['readSurface']>;
        try {
          surface = source.readSurface();
        } catch (cause) {
          return refuse(call, 'inactive', `Tool '${call.name}' is not available. Nothing ran.`, cause);
        }
        if (!surface.tools.some((tool) => tool.name === call.name))
          return refuse(call, 'inactive', `Tool '${call.name}' is not active. Nothing ran.`);
        if (surface.revision !== call.revision)
          return refuse(call, 'stale_declaration', `Tool '${call.name}' changed since it was offered. Nothing ran.`);
        const controller = new AbortController();
        const forward = () => controller.abort(call.signal?.reason);
        call.signal?.addEventListener('abort', forward, { once: true });
        const outcome = Deferred.makeUnsafe<ToolOutcome, PoBoundaryFailure>();
        const finish = () => {
          call.signal?.removeEventListener('abort', forward);
          receipt.settled = true;
          evict();
        };
        const receipt = { fingerprint, outcome, settled: false };
        // Recorded before the tool starts, so a reentrant resend finds it; started in this tick, so nothing checked
        // above can change first.
        receipts.set(key, receipt);
        evict();
        try {
          source
            .invokeTool({
              revision: call.revision,
              callId: call.callId,
              name: call.name,
              arguments: call.arguments,
              signal: controller.signal,
              ...(progress === undefined ? {} : { onUpdate: progress }),
            })
            .then(
              (value) => {
                Deferred.doneUnsafe(outcome, Effect.succeed(value));
                finish();
              },
              (cause) => {
                Deferred.doneUnsafe(outcome, Effect.fail(poBoundaryFailure(cause)));
                finish();
              },
            );
        } catch (cause) {
          Deferred.doneUnsafe(outcome, Effect.fail(poBoundaryFailure(cause)));
          finish();
        }
        return settle(call, outcome, controller);
      }),
  };
}

/** A catalog and an executor over one surface. Each build keeps its own receipts. */
export const toolSurfaceLayer = (source: ToolSurfaceSource): Layer.Layer<ToolCatalog | ToolExecutor> =>
  Layer.mergeAll(
    Layer.succeed(ToolCatalog, toolCatalog(source)),
    Layer.effect(
      ToolExecutor,
      Effect.sync(() => toolExecutor(source)),
    ),
  );

/** Prepares each request through an existing render, numbering requests and tagging the catalog they saw. */
export function contextProvider(
  render: (
    request: ContextRequest,
    context: IoContext,
  ) => Promise<Pick<PreparedContext, 'sections' | 'tail' | 'onDispatch'>>,
  catalogRevision: () => number,
): ContextProviderShape {
  let contextRevision = 0;
  return {
    prepare: (request, context) =>
      Effect.tryPromise({
        try: async () => {
          const rendered = await render(request, context);
          contextRevision += 1;
          return { ...rendered, contextRevision, catalogRevision: catalogRevision() };
        },
        catch: (cause) => new ContextError({ message: 'The request context could not be prepared.', cause }),
      }),
  };
}

/** Runs each hook through the host's existing handler; a hook the host does not set leaves the turn unchanged. */
export function lifecycleHookPipeline(handlers: LifecycleHookHandlers): LifecycleHookPipelineShape {
  return {
    run: <K extends LifecycleHookName>(hook: K, event: HookMap[K]['event'], context: IoContext) =>
      Effect.tryPromise({
        try: async (): Promise<HookMap[K]['result'] | undefined> => {
          const handler = handlers[hook] as
            | ((event: HookMap[K]['event'], context: IoContext) => HookMap[K]['result'] | Promise<HookMap[K]['result']>)
            | undefined;
          return handler === undefined ? undefined : await handler(event, context);
        },
        catch: (cause) => new LifecycleHookError({ hook, message: `The ${hook} hook failed.`, cause }),
      }),
  };
}

/**
 * Runs a seam at an existing promise boundary, rethrowing the Error the adapted callback threw so callers see no
 * change. A non-Error rejection arrives wrapped in an Error, as the repository's throw rule requires.
 */
export const runAtBoundary = async <A, E extends { readonly cause?: unknown }>(
  effect: Effect.Effect<A, E>,
): Promise<A> => {
  const exit = await runPoBoundaryPromise(Effect.exit(effect));
  if (Exit.isSuccess(exit)) return exit.value;
  const failure = singleFailure(exit.cause);
  if (failure !== undefined) {
    const error = failure.error;
    if (error.cause instanceof Error) throw error.cause;
    throw error instanceof Error ? error : new Error('The turn operation failed.', { cause: error });
  }
  // This Promise seam has no caller abort signal; even an interrupt-only exit is not proof of caller cancellation.
  throw new Error('The turn operation failed.', { cause: exit.cause });
};
