import {
  createLiveValue,
  poForbidden,
  PoProtocolError,
  type PoCall,
  type PoMutableLive,
  type PoImplementation,
} from '@agimon-ai/po-contract';
import { BACKGROUND_CONTEXT, withAbortSignal, type Context } from '@agimon-ai/po-contract/context';
import type { PoProtocolServer } from '@agimon-ai/po-transport';

import { PoSessionContract, PoSessionTranscriptContract, type SessionServiceState } from '../exports/sessionProtocol';
import type { HumanActor } from '../schemas/humanIdentity';
import { SessionMethodSchemas } from '../schemas/sessionApiContracts';
import { observe } from '../services/serverTelemetry';
import type { AgentSessionForward } from '../types/server/agentSessionForward';
import { legacyOperationControls, promptReceipt, requireManager } from './agentSessionAccess';
import { serveSessionSidecars } from './agentSessionHistoryServe';
import { createAgentSessionRuntime } from './agentSessionRuntime';
import {
  isSelectionCommand,
  type AliveBox,
  bindAliveExit,
  type AgentSessionRuntimeOptions,
  type AgentSessionRuntime,
} from './agentSessionRuntimeSupport';

export interface AgentSessionBinding {
  /** Distinguishes a restarted session runtime from the one it replaced. */
  readonly generation: number;
  /** How to build this host's runtime. Absent for a mirror, which forwards instead. */
  readonly options?: AgentSessionRuntimeOptions;
  /** Set for a mirror of a session another host runs: every member forwards to it. */
  readonly forward?: AgentSessionForward;
  readonly internalContainerBridge?: true;
  /** Settles when the runtime behind this generation exits. */
  readonly exited?: Promise<unknown>;
  /** The connected client's self-reported device, for commands that act on that device. Never authorization. */
  readonly client?: import('../schemas/clientMetadata').PoClientMetadata;
  readonly mediaRegistration?: () => import('../schemas/hubChannel').PoHubMediaRegistration | undefined;
  readonly humanActor?: HumanActor;
  /** Host attestation for a local, single-owner delivery binding only. */
  readonly receiptOwnerHostId?: string;
  /** Revalidate this exact membership incarnation and session access against the host. */
  isActorCurrent?(actor: HumanActor): boolean | Promise<boolean>;
  readonly allowProfileHandoff?: boolean;
  authorizeSessionOwner?(): boolean | Promise<boolean>;
  authorizeHostOwner?(): boolean | Promise<boolean>;
  personalSession?(): Promise<boolean>;
  /** Evaluated for every call, so a later Desktop claim also blocks existing handles. */
  permitted(): boolean;
  /** False for someone who may only watch: they read, and every other call is refused. Absent means they may act. */
  interactive?(): boolean;
  /** Per-connection prompt, steer and follow-up observer, not shared with the session runtime. */
  readonly onPersonMessage?: (text: string) => void;
  /** Fixed at accept. Only these calls and state/alive remain available. */
  readonly methods?: ReadonlySet<string>;
  /** Called when the protocol hold using this binding is released. */
  readonly onRelease?: () => void;
}

/** The text of a prompt, steer or follow-up argument, before the runtime validates it. */
export function personText(args: unknown): string | undefined {
  if (typeof args === 'string') return args;
  const text = (args as { text?: unknown } | null | undefined)?.text;
  return typeof text === 'string' ? text : undefined;
}

/** Replaces every method outside `allowed` with a refusal. Without a set, the members are returned as they are. */
export function restrictMethods<T extends object>(members: T, allowed: ReadonlySet<string> | undefined): T {
  if (allowed === undefined) return members;
  const refused = (): never => {
    throw poForbidden('This connection may not make that call.');
  };
  return Object.fromEntries(
    Object.entries(members).map(([name, member]) => [
      name,
      name === 'state' || name === 'alive' || allowed.has(name) ? member : refused,
    ]),
  ) as T;
}

/** The calls that only read a session. A viewer may make these and no others. */
export const SESSION_READS: ReadonlySet<string> = new Set([
  'readTranscriptPage',
  'getState',
  'getSessionStats',
  'getCommands',
  'getAvailableModels',
  'getAvailableThinkingLevels',
]);
export const VIEW_ONLY = 'You can view this session, but not act in it.';

/** A mirror whose session closed, was replaced, or that this connection may no longer reach. */
export const MIRROR_GONE = 'This session has closed, or this connection can no longer reach it.';
export const MIRROR_UNREACHABLE =
  'The sandbox that runs this session is not reachable right now. Try again once it reconnects.';

/** Linger keeps a quickly reattaching browser on the same projection. */
export const SESSION_CORE_LINGER_MS = 30_000;

export function contextOf(call: { readonly signal: AbortSignal | undefined }): Context {
  return call.signal === undefined ? BACKGROUND_CONTEXT : withAbortSignal(call.signal, BACKGROUND_CONTEXT);
}

/** One projected runtime per live session generation, shared by every connection that holds the session. */
export interface SessionCore {
  readonly runtime: Promise<AgentSessionRuntime>;
  readonly alive: PoMutableLive<boolean>;
  readonly exitBox: AliveBox;
  readonly holders: Set<symbol>;
  linger?: ReturnType<typeof setTimeout>;
}

export async function openRuntime(options: AgentSessionRuntimeOptions): Promise<AgentSessionRuntime> {
  const started = performance.now();
  const opened = (outcome: 'success' | 'error'): void => {
    if (options.telemetry)
      observe(
        options.telemetry.recordEvent('po_server.session_runtime_open', {
          session_id: options.sessionId,
          outcome,
          duration_ms: performance.now() - started,
        }),
      );
  };
  const created = createAgentSessionRuntime(options);
  try {
    await created.initialize();
  } catch (error) {
    opened('error');
    await created.dispose();
    throw error instanceof Error ? error : new Error(String(error), { cause: error });
  }
  opened('success');
  return created;
}

export async function disposeCore(core: SessionCore): Promise<void> {
  core.exitBox.alive = undefined;
  let runtime: AgentSessionRuntime;
  try {
    runtime = await core.runtime;
  } catch {
    // A runtime that failed to start disposed itself; its holders heard why.
    return;
  }
  await runtime.dispose();
}

/** Resolve the session a principal may reach, or refuse it with undefined. */
export function serveAgentSessions<P extends Record<string, unknown>>(
  server: PoProtocolServer<P>,
  options: { resolve(sessionId: string, principal: P): AgentSessionBinding | undefined },
): () => void {
  const cores = new Map<string, SessionCore>();
  const keyOf = (sessionId: string, generation: number) => `${generation}\0${sessionId}`;
  const acquire = (
    key: string,
    holder: symbol,
    binding: AgentSessionBinding,
    runtimeOptions: AgentSessionRuntimeOptions,
  ) => {
    const existing = cores.get(key);
    if (existing !== undefined) {
      clearTimeout(existing.linger);
      existing.linger = undefined;
      existing.holders.add(holder);
      return existing;
    }
    const alive = createLiveValue(true);
    const exitBox: AliveBox = { alive };
    const runtime = openRuntime(runtimeOptions);
    const core: SessionCore = { runtime, alive, exitBox, holders: new Set([holder]) };
    void runtime.catch(() => {
      exitBox.alive = undefined;
    });
    bindAliveExit(binding.exited, exitBox);
    cores.set(key, core);
    return core;
  };
  const release = (key: string, holder: symbol, core: SessionCore): void => {
    if (!core.holders.delete(holder)) return;
    if (core.holders.size > 0) return;
    core.linger = setTimeout(() => {
      if (cores.get(key) !== core || core.holders.size > 0) return;
      cores.delete(key);
      void disposeCore(core);
    }, SESSION_CORE_LINGER_MS);
    core.linger.unref?.();
  };

  server.serve(PoSessionContract, ({ sessionId }, principal, self) => {
    const binding = options.resolve(sessionId, principal);
    if (binding === undefined) throw poForbidden(`No session ${sessionId}`);
    const forward = binding.forward;
    if (forward !== undefined) {
      // Never republish cached state across a lost source grant.
      const remote = forward.session;
      const state = createLiveValue<SessionServiceState | null>(null);
      const alive = createLiveValue(true);
      const exited = binding.exited;
      self.subscribe(() => {
        const mirrorExitBox: AliveBox = { alive };
        const refresh = () => {
          const permitted = binding.permitted() && remote.status !== 'gone';
          const live = permitted && remote.status === 'live';
          state.replace(live ? remote.state.value : null);
          if (!permitted || live) alive.replace(live && remote.alive.value);
        };
        const stopState = remote.state.subscribe(refresh);
        const stopAlive = remote.alive.subscribe(refresh);
        const stopStatus = remote.onStatus(refresh);
        refresh();
        bindAliveExit(exited, mirrorExitBox);
        return () => {
          mirrorExitBox.alive = undefined;
          stopState();
          stopAlive();
          stopStatus();
          binding.onRelease?.();
        };
      });
      const call = (name: string, args: readonly unknown[], { signal }: PoCall<P>): Promise<unknown> => {
        if (!binding.permitted()) throw poForbidden(MIRROR_GONE);
        if (!SESSION_READS.has(name)) {
          if (!binding.internalContainerBridge)
            throw poForbidden('unsupported_on_mirrored_route: connect to the authoritative host.');
          if (binding.interactive?.() !== true) throw poForbidden(VIEW_ONLY);
        }
        // A call made while the link is down would wait for the reconnect; it fails now instead.
        if (!forward.connected() || remote.status !== 'live')
          throw new PoProtocolError({ code: 'unavailable', message: MIRROR_UNREACHABLE });
        const method = (remote as unknown as Record<string, (...input: unknown[]) => Promise<unknown>>)[name]!;
        return method(...args, { signal });
      };
      const members: Record<string, unknown> = { state, alive };
      for (const [name, schemas] of Object.entries(SessionMethodSchemas as Record<string, { args?: unknown }>))
        members[name] =
          schemas.args === undefined
            ? (ctx: PoCall<P>) => call(name, [], ctx)
            : (args: unknown, ctx: PoCall<P>) => call(name, [args], ctx);
      return restrictMethods(members, binding.methods) as never;
    }
    const runtimeOptions = binding.options;
    if (runtimeOptions === undefined) throw poForbidden(`No session ${sessionId}`);
    const key = keyOf(sessionId, binding.generation);
    const state = createLiveValue<SessionServiceState | null>(null);
    const alive = createLiveValue(true);
    const opened = self.open(
      async () => {
        const holder = Symbol(sessionId);
        const core = acquire(key, holder, binding, runtimeOptions);
        let runtime: AgentSessionRuntime;
        try {
          runtime = await core.runtime;
        } catch (error) {
          release(key, holder, core);
          binding.onRelease?.();
          throw error instanceof Error ? error : new Error(String(error), { cause: error });
        }
        const stopState = runtime.state.subscribe((value) => {
          if (binding.permitted()) state.replace(value);
        });
        const stopAlive = core.alive.subscribe((value) => {
          // A held handle must learn that its own generation ended, even after the hub withdrew it.
          if (!value || binding.permitted()) alive.replace(value);
        });
        return {
          runtime,
          stop: () => {
            stopState();
            stopAlive();
            release(key, holder, core);
            binding.onRelease?.();
          },
        };
      },
      (handle) => handle.stop(),
    );
    const read = (ctx: PoCall<P>): [AgentSessionRuntime, Context] => {
      if (!binding.permitted()) throw poForbidden('This session belongs to Desktop.');
      return [opened.value.runtime, contextOf(ctx)];
    };
    const live = (ctx: PoCall<P>): [AgentSessionRuntime, Context] => {
      if (binding.interactive?.() === false) throw poForbidden(VIEW_ONLY);
      return read(ctx);
    };
    return restrictMethods<PoImplementation<typeof PoSessionContract, P>>(
      {
        state,
        alive,
        readTranscriptPage: async (args, ctx) => {
          const [runtime, context] = read(ctx);
          const page = await runtime.readTranscriptPage(args, context);
          if (!binding.permitted()) throw poForbidden('Session unavailable.');
          return page;
        },
        prompt: async (args, ctx) => {
          const text = personText(args);
          const command = text?.trimStart() ?? '';
          if (isSelectionCommand(command)) await requireManager(binding, command);
          const receipt = await promptReceipt(binding, args);
          const [runtime, context] = live(ctx);
          if (text !== undefined) binding.onPersonMessage?.(text);
          return runtime.prompt(
            args,
            context,
            binding.client,
            binding.humanActor,
            binding.mediaRegistration?.(),
            receipt,
          );
        },
        steer: (args, ctx) => {
          const [runtime, context] = live(ctx);
          const text = personText(args);
          if (text !== undefined) binding.onPersonMessage?.(text);
          return runtime.steer(args as never, context, binding.humanActor);
        },
        ...legacyOperationControls(binding, runtimeOptions.runtime, live),
        setModel: async (args, ctx) => {
          await requireManager(binding);
          const [runtime, context] = live(ctx);
          return runtime.setModel(args, context);
        },
        setThinking: async (args, ctx) => {
          await requireManager(binding);
          const [runtime, context] = live(ctx);
          return runtime.setThinking(args, context);
        },
        setFastMode: async (args, ctx) => {
          await requireManager(binding);
          const [runtime, context] = live(ctx);
          return runtime.setFastMode(args, context);
        },
        setAgentLock: async (args, ctx) => {
          await requireManager(binding);
          const [runtime, context] = live(ctx);
          return runtime.setAgentLock(args, context);
        },
        followUp: (args, ctx) => {
          const [runtime, context] = live(ctx);
          const text = personText(args);
          if (text !== undefined) binding.onPersonMessage?.(text);
          return runtime.followUp(args, context, binding.humanActor);
        },
        enqueueAutomatic: (args, ctx) => {
          const [runtime, context] = live(ctx);
          return runtime.enqueueAutomatic(args, context, binding.humanActor);
        },
        rewind: async (args, ctx) => {
          await requireManager(binding);
          const [runtime, context] = live(ctx);
          return runtime.rewind(args, context);
        },
        extensionUiResponse: async (args, ctx) => {
          if (args.id.startsWith('settings-switch:')) await requireManager(binding);
          const [runtime, context] = live(ctx);
          return runtime.extensionUiResponse(args, context);
        },
        getState: (ctx) => {
          const [runtime, context] = read(ctx);
          return runtime.getState(context);
        },
        getSessionStats: (ctx) => {
          const [runtime, context] = read(ctx);
          return runtime.getSessionStats(context);
        },
        getCommands: (ctx) => {
          const [runtime, context] = read(ctx);
          return runtime.getCommands(context);
        },
        getAvailableModels: (ctx) => {
          const [runtime, context] = read(ctx);
          return runtime.getAvailableModels(context);
        },
        getAvailableThinkingLevels: (ctx) => {
          const [runtime, context] = read(ctx);
          return runtime.getAvailableThinkingLevels(context);
        },
        compact: async (args, ctx) => {
          await requireManager(binding);
          const [runtime, context] = live(ctx);
          return runtime.compact(args, context);
        },
        setName: (args, ctx) => {
          const [runtime, context] = live(ctx);
          return runtime.setName(args, context);
        },
        setGroups: (args, ctx) => {
          const [runtime, context] = live(ctx);
          return runtime.setGroups(args, context);
        },
      },
      binding.methods,
    ) as never;
  });

  const openSidecarCore = (
    self: { open: <T>(init: () => Promise<T>, close: (handle: T) => void) => { readonly value: T } },
    sessionId: string,
    role: string,
    binding: AgentSessionBinding,
    runtimeOptions: AgentSessionRuntimeOptions,
  ) => {
    const key = keyOf(sessionId, binding.generation);
    return self.open(
      async () => {
        const holder = Symbol(`${sessionId}:${role}`);
        const core = acquire(key, holder, binding, runtimeOptions);
        try {
          const runtime = await core.runtime;
          return { runtime, stop: () => release(key, holder, core) };
        } catch (error) {
          release(key, holder, core);
          throw error instanceof Error ? error : new Error(String(error), { cause: error });
        }
      },
      (handle) => handle.stop(),
    );
  };

  server.serve(PoSessionTranscriptContract, ({ sessionId }, principal, self) => {
    const binding = options.resolve(sessionId, principal);
    if (binding === undefined) throw poForbidden(`No session ${sessionId}`);
    const canReadTranscript = binding.methods === undefined || binding.methods.has('readTranscriptPage');
    const forward = binding.forward;
    if (forward !== undefined) {
      self.subscribe(() => () => binding.onRelease?.());
      return {
        readGroupedTranscriptPage: (args, ctx) => {
          if (!canReadTranscript) throw poForbidden('This connection may not make that call.');
          if (!binding.permitted()) throw poForbidden(MIRROR_GONE);
          if (!forward.connected() || forward.session.status !== 'live')
            throw new PoProtocolError({ code: 'unavailable', message: MIRROR_UNREACHABLE });
          if (!forward.readGroupedTranscriptPage)
            throw new PoProtocolError({
              code: 'not_found',
              message: `${PoSessionTranscriptContract.name} is not served.`,
            });
          return forward.readGroupedTranscriptPage(args, { signal: ctx.signal });
        },
      };
    }
    const runtimeOptions = binding.options;
    if (runtimeOptions === undefined) throw poForbidden(`No session ${sessionId}`);
    const opened = openSidecarCore(self, sessionId, 'transcript', binding, runtimeOptions);
    self.subscribe(() => () => binding.onRelease?.());
    return {
      readGroupedTranscriptPage: (args, ctx) => {
        if (!canReadTranscript) throw poForbidden('This connection may not make that call.');
        if (!binding.permitted()) throw poForbidden('This session belongs to Desktop.');
        return opened.value.runtime.readGroupedTranscriptPage(args, contextOf(ctx));
      },
    };
  });

  serveSessionSidecars(server, (...args) => options.resolve(...args), openSidecarCore, contextOf);

  return () => {
    const disposals: Promise<void>[] = [];
    for (const core of cores.values()) {
      clearTimeout(core.linger);
      disposals.push(disposeCore(core));
    }
    cores.clear();
    return Promise.allSettled(disposals).then((results) => {
      const failures = results
        .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
        .map((result) => result.reason);
      if (failures.length > 0) {
        throw new AggregateError(failures, 'Session binding disposal failed.');
      }
    });
  };
}
