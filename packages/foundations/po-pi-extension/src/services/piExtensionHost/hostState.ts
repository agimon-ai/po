import type { AsyncContextCarrier, PoAsyncContextService } from '@agimon-ai/po-contract';
import { type PoExtensionRunnerHostConnection } from '@agimon-ai/po-core/extensionRunnerHost';
import type { AgentHarnessTool, AgentMessage, Skill } from '@agimon-ai/po-core/piExtensionSupport';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { ExtensionRunner, SessionManager, type Extension, type RegisteredTool } from '@earendil-works/pi-coding-agent';
import { Cause, type Context, Effect, Exit, Option } from 'effect';

import { type BridgedSessionSync } from './bridgedSessionManager';
import { type PiExtensionHostOptions } from './hostTypes';

/** The closure state shared by every piece of one Pi extension host. */
export interface PiExtensionHostState {
  readonly options: PiExtensionHostOptions;
  readonly cwd: PiExtensionHostOptions['cwd'];
  readonly agentDir: PiExtensionHostOptions['agentDir'];
  readonly models: PiExtensionHostOptions['models'];
  readonly runtime: PiExtensionHostOptions['runtime'];
  readonly preload: PiExtensionHostOptions['preload'];
  runner: ExtensionRunner | undefined;
  sessionManager: SessionManager | undefined;
  sessionSync: BridgedSessionSync | undefined;
  backfill: { lane: string; seq: number; openingLeaf?: string } | undefined;
  backfillEpoch: number;
  windowedCompaction: string | undefined;
  tools: readonly AgentHarnessTool<object | undefined>[];
  skills: readonly Skill[];
  registered: readonly RegisteredTool[];
  // Every registered name until a restriction narrows it. Seeded at load(), because an empty set
  // before load must not read as "everything is hidden".
  activeNames: Set<string>;
  runnerConnection: PoExtensionRunnerHostConnection | undefined;
  // Pi's ExtensionContext getters are synchronous while every harness read is not, so the
  // facts they answer from are tracked off the harness event stream and primed from history.
  // Hot lifecycle events update only bounded, incremental state. No event rereads history.
  contextTokens: number | null;
  servedWindow?: import('@agimon-ai/po-core/piExtensionSupport').ServedWindow | null;
  currentOperation: 'run' | 'compaction' | 'navigation' | null;
  nativeQueuedMessages: number;
  retainedQueuedMessages: number;
  pendingRead: number;
  // Durable successors are physical runs within one Pi agent loop. Lifecycle frames can
  // change the current operation between them, so track the logical loop separately.
  logicalLoopActive: boolean;
  turnIndex: number;
  runMessages: AgentMessage[];
  readonly turnEntryIds: Set<string>;
  readonly toolArguments: Map<string, unknown>;
  /** Whether the compaction now running came from a Pi extension rather than the harness. */
  compactionFromExtension: boolean;
  /**
   * Set once shutdown begins. The session disposes its runtime before extensions see
   * session_shutdown, so tool changes made from that handler have no runtime to reach.
   */
  shuttingDown: boolean;
  readonly resetBackfill: () => void;
  readonly report: (source: string, error: unknown) => void;
  readonly activeTools: () => readonly AgentHarnessTool<object | undefined>[];
  readonly requireRunner: () => ExtensionRunner;
  readonly deliverMessage: (
    message: AgentMessage,
    sendOptions?: { triggerTurn?: boolean; deliverAs?: 'steer' | 'followUp' | 'nextTurn' },
  ) => Promise<unknown>;
  readonly wrapPiExtensionLive: (extension: Extension) => Extension;
  readonly mutationFence: AsyncContextCarrier<{ readonly revoked: () => boolean }>;
  readonly isMutationFenced: () => boolean;
}

function createInitialHostState(options: PiExtensionHostOptions) {
  const { cwd, agentDir, models, runtime, preload } = options;
  return {
    options,
    cwd,
    agentDir,
    models,
    runtime,
    preload,
    runner: undefined,
    sessionManager: undefined,
    sessionSync: undefined,
    backfill: undefined,
    backfillEpoch: 0,
    windowedCompaction: undefined,
    tools: [],
    skills: [],
    registered: [],
    activeNames: new Set<string>(),
    runnerConnection: undefined,
    contextTokens: null,
    currentOperation: null,
    nativeQueuedMessages: 0,
    retainedQueuedMessages: 0,
    pendingRead: 0,
    logicalLoopActive: false,
    turnIndex: 0,
    runMessages: [],
    turnEntryIds: new Set<string>(),
    toolArguments: new Map<string, unknown>(),
    compactionFromExtension: false,
    shuttingDown: false,
  } satisfies Omit<
    PiExtensionHostState,
    | 'resetBackfill'
    | 'report'
    | 'activeTools'
    | 'requireRunner'
    | 'deliverMessage'
    | 'wrapPiExtensionLive'
    | 'mutationFence'
    | 'isMutationFenced'
  >;
}
export function createPiExtensionHostState(
  options: PiExtensionHostOptions,
  asyncContext: PoAsyncContextService,
  runExit: Context.Service.Shape<typeof PoInvocation>['runExit'],
): PiExtensionHostState {
  const host = createInitialHostState(options) as unknown as PiExtensionHostState;
  const { runtime } = host;
  const resetBackfill = (): void => {
    host.backfill = undefined;
    host.backfillEpoch++;
  };
  const report = (source: string, error: unknown): void =>
    options.onNotice?.(`Pi extension ${source}: ${error instanceof Error ? error.message : String(error)}`);

  const activeTools = (): readonly AgentHarnessTool<object | undefined>[] =>
    host.tools.filter((tool) => host.activeNames.has(tool.name));
  const requireRunner = (): ExtensionRunner => {
    if (host.runner === undefined) throw new Error('The Pi extension host is not loaded');
    return host.runner;
  };

  /**
   * Where one custom message goes, following Pi's own order in `sendCustomMessage`.
   *
   * `nextTurn` is staged before considering triggerTurn, even when it is false.
   * Otherwise a running turn takes the message unless the caller opted out; an
   * idle agent is woken only when the caller asked for a turn.
   * Pi's remaining branch, deferring an append made mid-turn, needs no counterpart:
   * the lane already holds a write until the operation reaches a safe commit point.
   */
  const deliverMessage = (
    message: AgentMessage,
    sendOptions?: { triggerTurn?: boolean; deliverAs?: 'steer' | 'followUp' | 'nextTurn' },
  ): Promise<unknown> => {
    if (sendOptions?.deliverAs === 'nextTurn') return runtime.submitInternalMessage(message, 'nextTurn');
    if (sendOptions?.triggerTurn === false) return runtime.appendMessage(message);
    if (host.currentOperation === 'run' || sendOptions?.triggerTurn === true)
      return runtime.submitInternalMessage(
        message,
        sendOptions?.deliverAs === 'steer' || (host.currentOperation === 'run' && sendOptions?.deliverAs === undefined)
          ? 'steer'
          : 'followUp',
      );
    return runtime.appendMessage(message);
  };
  const PI_INLINE_DECISION_EVENTS = new Set([
    'tool_call',
    'tool_result',
    'context',
    'before_agent_start',
    'before_provider_request',
    'input',
    'session_before_compact',
    'session_before_fork',
    'session_before_switch',
    'session_before_tree',
  ]);
  const DEFAULT_PI_BEST_EFFORT_TIMEOUT_MS = 5_000;
  type PiEventHandler = (...args: unknown[]) => unknown;
  type BestEffortPiHandler = PiEventHandler & { bestEffort?: boolean; bestEffortTimeoutMs?: number };
  const disabledPiHandlers = new WeakSet<PiEventHandler>();
  const wrappedPiHandlers = new WeakMap<PiEventHandler, PiEventHandler>();
  const wrapPiExtensionLive = (extension: Extension): Extension => {
    const rawHandlers = extension.handlers;
    const liveHandlers = new Proxy(rawHandlers, {
      get(target, prop) {
        if (prop === 'get') {
          return (eventType: string) => {
            const list = target.get(eventType);
            if (!list || PI_INLINE_DECISION_EVENTS.has(eventType)) return list;
            return list.map((fn) => {
              const handler = fn as BestEffortPiHandler;
              if (handler.bestEffort !== true) return fn;
              let wrapped = wrappedPiHandlers.get(handler);
              if (!wrapped) {
                wrapped = async (event: unknown, ctx: unknown) => {
                  if (disabledPiHandlers.has(handler)) return undefined;
                  const budgetMs =
                    typeof handler.bestEffortTimeoutMs === 'number' &&
                    Number.isFinite(handler.bestEffortTimeoutMs) &&
                    handler.bestEffortTimeoutMs > 0
                      ? handler.bestEffortTimeoutMs
                      : DEFAULT_PI_BEST_EFFORT_TIMEOUT_MS;
                  let revoked = false;
                  const isRevoked = () => revoked;
                  const fencedCtx =
                    ctx && typeof ctx === 'object'
                      ? new Proxy(ctx as Record<string, unknown>, {
                          get(ctxObj, ctxProp, ctxRecv) {
                            const val = Reflect.get(ctxObj, ctxProp, ctxRecv);
                            if (
                              (ctxProp === 'abort' || ctxProp === 'shutdown' || ctxProp === 'compact') &&
                              typeof val === 'function'
                            ) {
                              return (...args: unknown[]) => {
                                if (isRevoked()) return undefined;
                                return (val as (...a: unknown[]) => unknown).apply(ctxObj, args);
                              };
                            }
                            return val;
                          },
                        })
                      : ctx;
                  const invocation = mutationFence.run({ revoked: isRevoked }, () =>
                    Promise.resolve().then(() => handler(event, fencedCtx)),
                  );
                  const exit = await runExit(
                    Effect.tryPromise({
                      try: () => invocation,
                      catch: (error) => error,
                    }).pipe(Effect.timeoutOption(budgetMs)),
                  );
                  if (Exit.isSuccess(exit)) {
                    if (Option.isSome(exit.value)) return exit.value.value;
                    revoked = true;
                    disabledPiHandlers.add(handler);
                    report(
                      'best_effort_hook',
                      new Error(
                        `Best-effort Pi handler timed out after ${budgetMs}ms on '${eventType}'; disabled for this session generation.`,
                      ),
                    );
                    void invocation.catch((lateError: unknown) => report('best_effort_hook', lateError));
                    return undefined;
                  }
                  if (Cause.hasInterruptsOnly(exit.cause)) return undefined;
                  throw Cause.squash(exit.cause);
                };
                wrappedPiHandlers.set(handler, wrapped);
              }
              return wrapped as typeof fn;
            });
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    return { ...extension, handlers: liveHandlers };
  };

  const mutationFence = asyncContext.create<{ readonly revoked: () => boolean }>();
  const isMutationFenced = (): boolean => mutationFence.current()?.revoked() === true;

  Object.assign(host, {
    resetBackfill,
    report,
    activeTools,
    requireRunner,
    deliverMessage,
    wrapPiExtensionLive,
    mutationFence,
    isMutationFenced,
  });
  return host;
}
