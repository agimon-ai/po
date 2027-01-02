/**
 * Staged surface registration helpers for `pluginMount`.
 *
 * Every surface is registered into a temporary cleanup list before anything is owned by the
 * generation; if any registration is refused or the mount aborts, the staged siblings are
 * withdrawn immediately in reverse order.
 */

import { DiServiceBindingRetired, makeFencedDiServiceBinding } from '@agimon-ai/po-di/graph';
import { DiLayerEngine, type DiLayerOwner, DiReloadingError, DiSharedPool } from '@agimon-ai/po-di/lifecycle';
import { type Context, Effect, Exit, Latch, type Layer } from 'effect';

import type { PoBoundaryFailure } from '../dataTypes/effectBoundaryErrors';
import { PluginMountError, type PluginMountPhase } from '../dataTypes/effectErrors';
import type { PoLazyServiceExecutionHost } from '../extensions/lazyService';
import { runPoBoundaryPromise } from '../schemas/effectBoundary';
import type { PoHeadlessHook, PoHeadlessHostService } from '../schemas/headless';
import type { PoApiScope } from '../schemas/packageApi';
import type { PoServerHostService, PoServerRegistration, PoServerSurfaces } from '../schemas/serverPlugin';
import { mediaIngress, tracksIngress } from '../services/hostServices/fence';
import { generationContext, leasedHost, leasedTool, withExecution, type PoGenerationGate } from './generationGate';
import { reloadingError } from './reloadErrors';
/** Subset of `MountLevelInput` needed for staged surface registration. */
export interface RegisterLevelInput {
  readonly plugin: { readonly name: string };
  readonly level: PoApiScope;
  readonly host: PoServerHostService;
  readonly agent: PoHeadlessHostService | undefined;
  readonly own: (cleanup: () => void | Promise<void>) => void;
  readonly signal: AbortSignal;
  readonly gate: PoGenerationGate;
  readonly onActivity?: () => void;
  readonly onAbandonFailure: (error: unknown) => void;
}

/** @internal */
export function mountFailure(
  pluginId: string,
  scope: PoApiScope,
  phase: PluginMountPhase,
  error: unknown,
): PluginMountError {
  if (error instanceof PluginMountError) return error;
  return new PluginMountError({ pluginId, scope, phase, cause: error });
}

/** Throws for a registration the host refused, after owning it so a partial mount still unwinds. */
function owned(own: RegisterLevelInput['own'], registration: PoServerRegistration, what: string): void {
  own(() => registration.dispose());
  if (registration.mounted === false) throw new Error(`${what} was refused.`);
}

/** @internal Registers built surfaces all or nothing; on success each is owned by the generation. */
export async function registerStaged(
  surfaces: PoServerSurfaces,
  input: RegisterLevelInput,
  isCommitted: () => boolean,
): Promise<void> {
  const staged: (() => void | Promise<void>)[] = [];
  try {
    input.signal.throwIfAborted();
    publish(surfaces, input, isCommitted, (cleanup) => void staged.push(cleanup));
    input.signal.throwIfAborted();
  } catch (error) {
    for (const cleanup of staged.reverse()) {
      try {
        const result = cleanup();
        if (result instanceof Promise) await result;
      } catch (cleanupError) {
        input.onAbandonFailure(cleanupError);
      }
    }
    throw mountFailure(input.plugin.name, input.level, 'register', error);
  }
  for (const cleanup of staged) input.own(cleanup);
}

// Only host registrations and tools need the leased host. Other handlers live as long as the generation.
function publicationHost(
  baseHost: PoServerHostService,
  isCommitted: () => boolean,
  assertCommitted: () => void,
  onActivity: RegisterLevelInput['onActivity'],
): PoServerHostService {
  return {
    scope: baseHost.scope,
    get context() {
      return baseHost.context;
    },
    registerApi: (api) =>
      baseHost.registerApi({
        ...api,
        ...(onActivity ? { [tracksIngress]: true } : {}),
        start: (context) => {
          const handler = api.start(context);
          return {
            ...handler,
            ...(handler.retire ? { retire: handler.retire.bind(handler) } : {}),
            ...(handler.upgrade ? { upgrade: handler.upgrade.bind(handler) } : {}),
            close: () => handler.close(),
            fetch: (...args) => {
              assertCommitted();
              if (onActivity && mediaIngress(api, args[0])) onActivity();
              return handler.fetch(...args);
            },
          };
        },
      }),
    registerChannel: (channel) =>
      baseHost.registerChannel({
        ...channel,
        ...(channel.receive
          ? {
              receive: (...args) => {
                assertCommitted();
                return channel.receive!(...args);
              },
            }
          : {}),
        ...(channel.disconnected
          ? {
              disconnected: (...args) => {
                if (!isCommitted()) return;
                return channel.disconnected!(...args);
              },
            }
          : {}),
      }),
    registerMethod: (definition, handler) =>
      baseHost.registerMethod(definition, (...args) => {
        assertCommitted();
        return handler(...args);
      }),
    mounted: () => baseHost.mounted(),
    mountedChannels: () => baseHost.mountedChannels(),
  };
}

function publish(
  surfaces: PoServerSurfaces,
  input: RegisterLevelInput,
  isCommitted: () => boolean,
  own: RegisterLevelInput['own'],
): void {
  const { agent, signal, gate, plugin, onActivity } = input;
  const assertCommitted = (): void => {
    if (!isCommitted() || signal.aborted) throw new DiReloadingError();
  };
  // Keep synchronous hooks synchronous. Only a failed admission can defer; never replay a handler.
  const request = <T>(fn: (signal: AbortSignal) => T, caller?: AbortSignal): T | Promise<Awaited<T>> => {
    caller?.throwIfAborted();
    if (signal.aborted) throw reloadingError(plugin.name);
    const combined = caller ? AbortSignal.any([signal, caller]) : signal;
    const enter = (lease: ReturnType<PoGenerationGate['admitRequest']>): T => {
      if (!lease) {
        caller?.throwIfAborted();
        throw reloadingError(plugin.name);
      }
      return gate.invokeWithLease(lease, (invocation) => {
        assertCommitted();
        return fn(invocation);
      });
    };
    const immediate = gate.admitRequest(combined);
    // A retired registration cannot become live again. Keep its rejection synchronous.
    if (immediate || !gate.open) return enter(immediate);
    return gate.admitRequestDeferred(combined).then<Awaited<T>>((lease) => Promise.resolve(enter(lease)));
  };
  const host = publicationHost(leasedHost(input.host, gate), isCommitted, assertCommitted, onActivity);
  const guard = (): void => {
    if (signal.aborted) throw signal.reason ?? new Error('Mount aborted.');
  };
  for (const channel of surfaces.channels ?? []) {
    guard();
    owned(own, host.registerChannel(channel), `hub channel '${channel.frameType}'`);
  }
  for (const api of surfaces.api ?? []) {
    guard();
    owned(own, host.registerApi(api), `package API '${api.basePath}'`);
  }
  for (const method of surfaces.methods ?? []) {
    guard();
    owned(own, method.register(host), 'plugin method');
  }
  if (agent === undefined) return;
  for (const restriction of surfaces.toolRestrictions ?? []) {
    if (!('restrict' in restriction)) {
      owned(own, agent.registerToolRestriction(restriction), 'tool restriction');
      continue;
    }
    let registration: PoServerRegistration | undefined;
    const refresh = (initial = false): void => {
      if (signal.aborted || (!initial && !isCommitted())) return;
      registration?.dispose();
      registration = agent.registerToolRestriction(restriction.restrict());
      if (registration.mounted === false) throw new Error(`Server tool restriction ${restriction.source} was refused.`);
    };
    own(() => registration?.dispose());
    refresh(true);
    const unsubscribe = restriction.subscribe?.(() => refresh(false));
    if (unsubscribe) own(unsubscribe);
  }
  // A runtime with no resource for this host leaves an undefined member.
  for (const resource of surfaces.resources ?? [])
    if (resource !== undefined)
      owned(
        own,
        agent.registerResource({
          ...resource,
          get description() {
            return resource.description;
          },
          read: (context) => request(() => resource.read(context), context.signal),
          ...(resource.preview
            ? { preview: (context) => request(() => resource.preview!(context), context.signal) }
            : {}),
        }),
        'resource',
      );
  for (const tool of surfaces.tools ?? []) {
    const leased = leasedTool(tool, gate, host, signal);
    owned(
      own,
      // Keep live prompt getters when wrapping execution: namespaces can register after mount.
      agent.registerTool(
        withExecution(leased, (...args) => {
          assertCommitted();
          return leased.execute(...args);
        }),
      ),
      `tool '${tool.name}'`,
    );
  }
  for (const command of surfaces.commands ?? []) {
    if (!('kind' in command)) {
      owned(
        own,
        agent.registerCommand({
          ...command,
          // Locale services can bind or change after the command is registered.
          get description() {
            return command.description;
          },
          execute: (args, execution) => request(() => command.execute(args, execution), execution.signal),
        }),
        `command '${command.name}'`,
      );
      continue;
    }
    owned(
      own,
      agent.registerCommand({
        ...command,
        execute: (args, execution) => {
          return request(
            (invocation) =>
              command.execute(args, {
                cwd: execution.cwd,
                signal: invocation,
                notify: (request) => execution.client.notify(request),
              }),
            execution.signal,
          );
        },
      }),
      `command '${command.name}'`,
    );
  }
  for (const hook of surfaces.hooks ?? [])
    owned(
      own,
      agent.registerHook({
        ...hook,
        handle: (...args: Parameters<PoHeadlessHook['handle']>) =>
          request((invocation) => hook.handle(args[0] as never, { ...args[1], signal: invocation }), args[1].signal),
      } as PoHeadlessHook),
      'hook',
    );
  for (const activity of surfaces.activities ?? [])
    owned(
      own,
      agent.registerActivity({
        ...activity,
        // Pin providers until startup settles, but let detached callbacks inherit only
        // background admission, never the completed startup request's borrow scope.
        start: (context) =>
          generationContext.run({ kind: 'background' }, () =>
            request(() => generationContext.run({ kind: 'background' }, () => activity.start(context)), context.signal),
          ),
      }),
      'activity',
    );
}

/**
 * The scope bounds each caller's wait, not disposal itself: a bound here would release outer leases under a running
 * finalizer and leave the package's exclusion in place after it settles. The engine needs a finite value, so use the
 * longest single timer.
 */
const DISPOSAL_SETTLEMENT_TIMEOUT_MS = 2 ** 31 - 1;

/** @internal Stages one mount's isolated layer graph via `DiLayerEngine`. */
export function stageMountedLayer(options: {
  readonly pluginName: string;
  readonly level: PoApiScope;
  readonly generationId: number;
  readonly buildIdentity: string;
  readonly coveredLevels: readonly PoApiScope[];
  readonly layer: Layer.Layer<never, PoBoundaryFailure>;
  /** Interrupts the build; omit it when disposal must wait for the build to settle. */
  readonly signal: AbortSignal | undefined;
  readonly onUnresolved: (error: unknown) => void;
}): Promise<DiLayerOwner<never>> {
  const { pluginName, level, generationId, buildIdentity, coveredLevels, layer, signal, onUnresolved } = options;
  const metadata = {
    ownerScopeId: level,
    nodeKey: pluginName,
    ownerGenerationId: generationId,
    effectiveBuildIdentity: buildIdentity,
    moduleInstanceToken: Symbol(`${pluginName}@${level}#${generationId}`),
    dependencyFingerprint: '',
    authorityKey: level,
    coveredLevels,
    stopFirst: false as const,
  };
  const report = (issue: { readonly reason: string }) =>
    onUnresolved(new Error(`${issue.reason} unresolved for ${pluginName}@${level}`));
  // Session layers have no consumers of their own index. The enclosing generation still stages all surfaces.
  if (level === 'session') {
    return DiLayerEngine.stageIsolated(metadata, layer, { signal, report, timeoutMs: DISPOSAL_SETTLEMENT_TIMEOUT_MS });
  }
  const engine = new DiLayerEngine(new DiSharedPool(), level, DISPOSAL_SETTLEMENT_TIMEOUT_MS, report);
  return engine.stage(metadata, layer, { signal });
}

/** @internal Runs a mount-time Effect against the materialized layer context. */
export function runMountedEffect<A, E>(
  effect: Effect.Effect<A, E>,
  context: Context.Context<never>,
  signal: AbortSignal | undefined,
): Promise<A> {
  return runPoBoundaryPromise(Effect.provideContext(effect, context), { signal });
}

/** @internal Runs an admitted invocation Effect and returns its Exit. */
export async function runMountedExit<A, E>(
  effect: Effect.Effect<A, E>,
  context: Context.Context<never>,
  signal: AbortSignal,
): Promise<Exit.Exit<A, E>> {
  if (signal.aborted) return Exit.interrupt();
  try {
    return await runPoBoundaryPromise(Effect.exit(Effect.provideContext(effect, context)), { signal });
  } catch {
    // Effect.exit captures failures and defects, so only interruption of this fiber lands here, by the signal or by
    // the invocation itself (exec_cancel). Callers get an interrupted Exit, never a rejection.
    return Exit.interrupt();
  }
}

/** @internal Builds the generation-fenced lazy service execution host for one mount. */
export function createMountLazyExecutionHost(options: {
  readonly gate: PoGenerationGate;
  readonly signal: AbortSignal;
  readonly isClosing: () => boolean;
  readonly lazyBindings: { readonly retire: Effect.Effect<void> }[];
}): PoLazyServiceExecutionHost {
  const { gate, signal, isClosing, lazyBindings } = options;
  return {
    createRuntime: (runtimeOptions) =>
      Effect.gen(function* () {
        const isCurrent = (): boolean => !isClosing() && !signal.aborted && !gate.signal.aborted;
        const binding = yield* makeFencedDiServiceBinding({
          loader: Effect.void,
          acquire: () => runtimeOptions.acquire,
          ...(runtimeOptions.idleTimeToLive !== undefined && { idleTimeToLive: runtimeOptions.idleTimeToLive }),
          generationId: gate.generationId,
          isCurrent,
        });
        let retired = false;
        const retire = Effect.suspend(() => {
          retired = true;
          return binding.retire;
        });
        if (!isCurrent()) {
          yield* retire;
          return yield* Effect.die(new DiReloadingError());
        }
        lazyBindings.push({ retire });
        yield* Effect.addFinalizer(() => retire);
        const retiredError = (reason: 'retired' | 'superseded') =>
          new DiServiceBindingRetired({ generationId: gate.generationId, reason });
        const acquire = Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            if (retired || !isCurrent()) return yield* retiredError(retired || isClosing() ? 'retired' : 'superseded');
            const lease = gate.admitRequest();
            if (!lease) return yield* retiredError('retired');
            const exit = yield* Effect.exit(restore(binding.proxy.resource));
            if (Exit.isFailure(exit)) {
              lease.release();
              return yield* exit;
            }
            yield* Effect.addFinalizer(() => Effect.sync(() => lease.release()));
            return exit.value;
          }),
        );
        return {
          id: runtimeOptions.id,
          scope: runtimeOptions.scope,
          acquire: acquire as typeof runtimeOptions.acquire,
          invalidate: binding.invalidate,
          retire,
          isRetired: () => retired || !isCurrent(),
        };
      }),
  };
}

/** The identity two cascaded surfaces of one field share, so the nearer level's wins; hooks have none. */
export function identityOf(field: string, surface: unknown): string | undefined {
  if (field === 'hooks' || typeof surface !== 'object' || surface === null) return undefined;
  const { name, basePath, frameType, source } = surface as Record<string, unknown>;
  const identity = name ?? basePath ?? frameType ?? source;
  return typeof identity === 'string' ? `${field}|${identity}` : undefined;
}

/** The background barrier is needed only if a mount reads readiness before activation. */
export function mountActivation(staged: boolean, signal: AbortSignal) {
  let active = false;
  let latch: Latch.Latch | undefined;
  return {
    committed: () => !staged || active,
    activate: () => {
      active = true;
      latch?.openUnsafe();
    },
    background: {
      signal,
      get ready() {
        return active ? Effect.void : (latch ??= Latch.makeUnsafe()).await;
      },
    },
  };
}
