/**
 * Mounts one level of an Effect server plugin in a Node server scope: one plugin generation.
 *
 * DESIGN PATTERNS:
 * - One `DiLayerEngine` owner per layered mount. Its base is what the level injects (resolved by the scope)
 *   plus the roots an outer level of the same build already built; it adds the roots no outer level holds.
 * - A host or workspace level publishes its built `Context` for the levels inside it and leases it, so
 *   reloading the outer level never closes roots under a running session: the last lease closes them.
 * - A level registers its own surfaces and cascades the outer levels' ones, except the scope-wide
 *   registrations (channels, root-bound APIs and methods) an outer level running the build already serves.
 * - Every registration is owned by the generation and withdrawn, newest first, when it ends.
 * - Staged publication: every surface is built before anything is published, and a refused registration
 *   withdraws its siblings in the same tick, before the host's coalesced flush, so a failed candidate
 *   never exposes a partial surface.
 *
 * AVOID:
 * - Building a surface outside the level's runtime: its `Context` is the plugin's whole grant.
 */

import { type DiLayerOwner, DiReloadingError } from '@agimon-ai/po-di/lifecycle';
import { Cause, Context, Effect, Exit, Latch, Layer, Path, Supervisor } from 'effect';
import { Digest } from 'effect/crypto';

import type { PoBoundaryFailure } from '../dataTypes/effectBoundaryErrors';
import { PluginMountError } from '../dataTypes/effectErrors';
import { buildContribution } from '../extensions/effectExtensionFile';
import type { PoEffectServerPlugin } from '../extensions/effectServerPlugin';
import type { LayerRecovery } from '../extensions/layerRecovery';
import { PoLazyServiceExecutionHost } from '../extensions/lazyService';
import { runPoBoundaryPromise } from '../schemas/effectBoundary';
import type { PoHeadlessHostService } from '../schemas/headless';
import { PO_DB_SOURCES_CONTRACT } from '../schemas/hostServiceContracts';
import type { PoApiScope } from '../schemas/packageApi';
import { PoInvocation } from '../schemas/pluginAbi';
import type { PoServerHostService, PoServerSurfaces } from '../schemas/serverPlugin';
import { PO_SERVER_SCOPE_LEVELS, type PoServerPluginShare } from '../schemas/serverScope';
import { PO_TRANSACTION_FACTORY_CONTRACT } from '../schemas/serverTransaction';
import type { AnyPoServiceTag } from '../schemas/serviceTag';
import { runCleanups } from '../services/pluginLifecycle';
import type { PoGenerationGate } from './generationGate';
import { createMountInvocation } from './pluginMountInvocation';
import {
  createMountLazyExecutionHost,
  identityOf,
  mountFailure,
  registerStaged,
  runMountedEffect,
  stageMountedLayer,
} from './pluginMountPublish';
import { readyActivity } from './pluginMountReadiness';
import { canonical, withoutScopeGrants } from './serverScopeAccess';
import { buildOf, type AncestorBuildOwner, type AncestorOwnership } from './serverScopeShare';
import { compileMount, type SessionMounts } from './sessionMounts';
/** What a level running this build holds for the levels inside it. */
export interface HeldLevel {
  readonly context: Context.Context<never>;
  /** Levels whose roots `context` carries. */
  readonly levels: ReadonlySet<PoApiScope>;
  acquire(): () => Promise<void>;
}

/** @internal */
export interface MountLevelInput {
  readonly directSessionContext?: boolean;
  readonly joinFactory?: boolean;
  readonly mounts?: SessionMounts;
  readonly plugin: PoEffectServerPlugin;
  readonly level: PoApiScope;
  /** What the level injects, resolved by the scope, with this generation's own scope and host services. */
  readonly base: Context.Context<never>;
  readonly recovery?: LayerRecovery;
  /** A fresh mount can register backups on its layers without restoring a prior generation. */
  readonly backupCollector?: LayerRecovery;
  readonly share: PoServerPluginShare<HeldLevel>;
  /** Ancestor ownership snapshot for this build, distinguishing missing ancestors from another build. */
  readonly ownership?: AncestorOwnership<HeldLevel>;
  /** Binds a provided tag in the scope for this generation. */
  readonly provideFallback?: (tag: AnyPoServiceTag, value: unknown) => Promise<void>;
  readonly provide: (tag: AnyPoServiceTag, value: unknown) => Promise<unknown>;
  /** This generation's host; its registrations are already owned. */
  readonly host: PoServerHostService;
  readonly agent: PoHeadlessHostService | undefined;
  /** Owns one cleanup for this generation. */
  readonly own: (cleanup: () => void | Promise<void>) => void;
  /** Aborted when the scope abandons a mount that overran its time limit. */
  readonly signal: AbortSignal;
  /**
   * The generation's admission and drain. Every Effect invocation, tool call, API request and protocol method holds
   * a lease; retirement closes admission, drains leases within a bound, then aborts \`gate.signal\`.
   */
  readonly gate: PoGenerationGate;
  readonly onActivity?: () => void;
  /** Reports a cleanup failure of a build the scope abandoned, which nothing else awaits. */
  readonly onAbandonFailure: (error: unknown) => void;
  /** Defers surface activation and background Latch opening until after atomic commit. */
  readonly registerActivation?: (activate: () => void) => void;
  readonly pendingPublications?: () => Effect.Effect<void>;
}
type AnyLayer = Layer.Layer<never, PoBoundaryFailure>;

type MountedContextOwner = Pick<DiLayerOwner<never>, 'context' | 'commit' | 'retire'>;

// Only these stateless layers may outlive their build scope. Never cache grants or supervisors.
const buildDefaults = () =>
  runPoBoundaryPromise(Effect.scoped(Layer.build(Layer.merge(Path.layer, Digest.layerWebCrypto))));
type DefaultContext = Awaited<ReturnType<typeof buildDefaults>>;
let defaults: DefaultContext | undefined;
let preparing: Promise<DefaultContext> | undefined;
const prepareDefaults = () =>
  (preparing ??= buildDefaults().then(
    (context) => (defaults = context),
    (error: unknown) => {
      preparing = undefined;
      throw error;
    },
  ));

function directOwner(
  shared: DefaultContext,
  grants: Context.Context<never>,
  supervisor: Supervisor.Supervisor,
): MountedContextOwner {
  // Supervisor.layer in a fresh runtime starts with no parent supervisor.
  return {
    context: Context.merge(Context.add(shared, Supervisor.Supervisor, supervisor), grants),
    commit: () => undefined,
    retire: async () => {},
  };
}

const SCOPE_WIDE = new Set(['channels', 'api', 'methods']);

const depth = (level: PoApiScope): number => PO_SERVER_SCOPE_LEVELS.indexOf(level);

const rootBoundAt = (plugin: PoEffectServerPlugin, from: PoApiScope): boolean =>
  PO_SERVER_SCOPE_LEVELS.slice(0, depth(from) + 1).some((at) => (plugin[at]?.roots.length ?? 0) > 0);

/** Ancestor levels strictly above `level` whose roots, contracts, or scope-wide surfaces `plugin` defines. */
export function neededAncestorLevels(plugin: PoEffectServerPlugin, level: PoApiScope): readonly PoApiScope[] {
  const ancestors = PO_SERVER_SCOPE_LEVELS.slice(0, depth(level));
  const needed: PoApiScope[] = [];
  for (const at of ancestors) {
    const definition = plugin[at];
    const hasRoots = (definition?.roots.length ?? 0) > 0;
    const hasProvides = (plugin.provides?.[at]?.length ?? 0) > 0;
    const contributions = definition?.contributions;
    const hasChannels = (contributions?.channels?.length ?? 0) > 0;
    const hasRootBoundWide =
      rootBoundAt(plugin, at) && ((contributions?.api?.length ?? 0) > 0 || (contributions?.methods?.length ?? 0) > 0);
    if (hasRoots || hasProvides || hasChannels || hasRootBoundWide) needed.push(at);
  }
  return needed;
}

/** Returns the nearest ancestor running a different build that conflicts with `plugin` at `level`, if any. */
export function findAncestorBuildConflict(
  plugin: PoEffectServerPlugin,
  level: PoApiScope,
  ownership: AncestorOwnership<HeldLevel>,
): AncestorBuildOwner<HeldLevel> | undefined {
  const needed = neededAncestorLevels(plugin, level);
  if (needed.length === 0 || ownership.otherBuilds.length === 0) return undefined;
  const covered = new Set(ownership.sameBuild.flatMap((entry) => [...entry.roots.levels]));
  for (const at of needed) {
    if (covered.has(at)) continue;
    const conflict = ownership.otherBuilds.find(
      (entry) => entry.roots.levels.has(at) || depth(entry.ancestor.level) >= depth(at),
    );
    if (conflict !== undefined) return conflict;
  }
  return undefined;
}

const runContribution = <T = unknown>(contribution: unknown, context: Context.Context<never>) =>
  (buildContribution as unknown as (s: unknown, c: Context.Context<never>) => Effect.Effect<T, PoBoundaryFailure>)(
    contribution,
    context,
  );

/** @internal Mounts `plugin` at `level`; everything it holds is owned through `input.own`. */
export function mountLevel(input: MountLevelInput): Promise<void> {
  // Disposal interrupts an in-progress runtime build, then joins any remaining publication work.
  const mounted = Latch.makeUnsafe();
  return buildLevel(input, mounted).finally(() => mounted.openUnsafe());
}

async function buildLevel(input: MountLevelInput, mountSettled: Latch.Latch): Promise<void> {
  const { plugin, level, share } = input;
  input.signal.throwIfAborted();
  if (input.ownership !== undefined) {
    const conflict = findAncestorBuildConflict(plugin, level, input.ownership);
    if (conflict !== undefined) {
      throw new PluginMountError({
        pluginId: plugin.name,
        scope: level,
        phase: 'preflight',
        cause: new Error(
          `cannot mount ${buildOf(plugin)} of '${plugin.name}' at ${level} while ${conflict.ancestor.label} runs ${conflict.build}`,
        ),
      });
    }
  }

  const releases: (() => Promise<void>)[] = [];
  const stageController = new AbortController();
  const abortStage = (): void => stageController.abort(input.signal.reason);
  if (input.signal.aborted) abortStage();
  else input.signal.addEventListener('abort', abortStage, { once: true });
  // Exclusive disposal joins the whole mount, so only other builds are interrupted.
  const buildSignal = input.joinFactory ? undefined : stageController.signal;
  let owner: MountedContextOwner | undefined;
  let leases = 0;
  let owed = false;
  let closingPromise: Promise<void> | undefined;
  const lazyBindings: { readonly retire: Effect.Effect<void> }[] = [];
  const activeInvocations = new Set<Promise<unknown>>();
  const dispose = async (): Promise<void> => {
    stageController.abort();
    // Interrupting an exclusive build does not cancel non-interruptible factory work.
    if (input.joinFactory) await runPoBoundaryPromise(mountSettled.await);
    const cleanups: (() => void | Promise<void>)[] = [];
    if (activeInvocations.size > 0) {
      cleanups.push(() => Promise.allSettled(activeInvocations).then(() => undefined));
    }
    for (const binding of lazyBindings.splice(0).reverse()) {
      cleanups.push(() => runPoBoundaryPromise(binding.retire));
    }
    if (owner !== undefined) {
      const target = owner;
      cleanups.push(() => target.retire());
    }
    cleanups.push(() => runPoBoundaryPromise(mountSettled.await));
    cleanups.push(...releases.splice(0).reverse());
    try {
      if (cleanups.length) await runCleanups(cleanups, `Effect plugin '${plugin.name}' cleanup failed.`);
    } finally {
      input.signal.removeEventListener('abort', abortStage);
      share.disposed?.();
    }
  };
  const close = (): Promise<void> => (closingPromise ??= Promise.resolve().then(dispose));
  const checkMount = (): void => {
    input.signal.throwIfAborted();
    if (closingPromise) throw new DiReloadingError();
  };
  // Register cleanup immediately before acquiring any outer leases so synchronous setup failures never leak leases.
  let joined = false;
  const abandon = (): void =>
    void close().catch((error: unknown) => {
      // The generation's own cleanup reports the same rejection once it joins this disposal.
      if (!joined) input.onAbandonFailure(error);
    });
  input.signal.addEventListener('abort', abandon, { once: true });
  input.own(() => {
    input.signal.removeEventListener('abort', abandon);
    owed = true;
    if (leases > 0) return undefined;
    joined = true;
    return close();
  });

  // Innermost first; merged outermost first so a nearer level's roots win.
  const outer = share.outer('host');
  for (const held of outer) {
    checkMount();
    releases.push(held.acquire());
  }
  const covered = new Set(outer.flatMap((held) => [...held.levels]));
  const base = Context.merge(
    Context.mergeAll(
      ...[...outer]
        .reverse()
        .map((held) =>
          Context.omit(
            PO_DB_SOURCES_CONTRACT,
            PO_TRANSACTION_FACTORY_CONTRACT,
            PoLazyServiceExecutionHost,
          )(withoutScopeGrants(held.context)),
        ),
    ) as Context.Context<never>,
    input.base,
  );

  let run: Context.Service.Shape<typeof PoInvocation>['runExit'] | undefined;
  let committed = input.registerActivation === undefined;
  const ready = Latch.makeUnsafe();
  const activate = (): void => {
    if (committed) return;
    committed = true;
    ready.openUnsafe();
  };
  const invocation = {
    background: { ready: ready.await, signal: input.gate.backgroundSignal },
    runExit: (program, options) => run?.(program, options) ?? Promise.resolve(Exit.interrupt()),
  } satisfies Context.Service.Shape<typeof PoInvocation>;
  const built = new Set<PoApiScope>();
  // A fiber the plugin forks (a daemon, a background loop) may have no caller to hear its defect: the generation's
  // supervisor reports every fiber that ends with one to the gate, attributed to this generation, which counts each
  // defect once even when it also reaches the invocation that forked it.
  const supervisor: Supervisor.Supervisor = {
    onStart: () => undefined,
    onEnd: (_fiber, exit) => {
      if (Exit.isFailure(exit) && Cause.hasDies(exit.cause)) input.gate.fault(exit.cause, 'defect');
    },
    onBlock: () => undefined,
    onUnblock: () => undefined,
  };
  const lazyExecutionHost = createMountLazyExecutionHost({
    gate: input.gate,
    signal: input.signal,
    isClosing: () => closingPromise !== undefined,
    lazyBindings,
  });
  const grants = Context.add(
    Context.add(base, PoInvocation, invocation),
    PoLazyServiceExecutionHost,
    lazyExecutionHost,
  );
  let uncoveredLayerCount = 0;
  const plan = level === 'session' && input.mounts ? input.mounts.plan(plugin) : compileMount(plugin, level);
  const { enclosing } = plan;
  for (const { at, layers } of plan.levels) {
    if (covered.has(at)) continue;
    built.add(at);
    uncoveredLayerCount += layers.length;
  }

  if (level !== 'session') share.prepare?.(enclosing);
  checkMount();
  // Only actual workspace layer outputs qualify, never grants, inherited services or session overrides.
  const local = level === 'session' && built.has('workspace') ? (plugin.provides?.workspace ?? []).map(canonical) : [];
  const outputs = local.length ? new Map<string, unknown>() : undefined;
  let context: Context.Context<never>;
  try {
    if (
      input.directSessionContext !== false &&
      level === 'session' &&
      input.recovery === undefined &&
      uncoveredLayerCount === 0
    ) {
      owner = directOwner(defaults ?? (await prepareDefaults()), grants, supervisor);
    } else {
      // Keep defaults underneath the generation base so the served host path dialect wins.
      const fallback = Layer.mergeAll(Path.layer, Digest.layerWebCrypto, Supervisor.layer(supervisor)) as AnyLayer;
      let layer = Layer.provideMerge(Layer.succeedContext(grants) as AnyLayer, fallback);
      for (const { at, layers } of plan.levels) {
        if (!built.has(at)) continue;
        for (const own of layers) {
          const source =
            at === 'workspace' && outputs
              ? Layer.tap(own, (services) =>
                  Effect.sync(() => {
                    for (const tag of local)
                      if (Context.getOption(services, tag)._tag === 'Some')
                        outputs.set(tag.name, Context.getUnsafe(services, tag));
                  }),
                )
              : own;
          layer = Layer.provideMerge(source, layer);
        }
      }
      owner = await stageMountedLayer({
        pluginName: plugin.name,
        level,
        generationId: input.gate.generationId,
        buildIdentity: buildOf(plugin),
        coveredLevels: enclosing,
        layer: (input.recovery ?? input.backupCollector)?.mount(layer) ?? layer,
        signal: buildSignal,
        // An interrupted stage has no owner and can lose its cleanup failure. Once staged, `retire()` rejects with it.
        onUnresolved: (error) => {
          if (owner === undefined) input.onAbandonFailure(error);
        },
      });
    }
    context = owner.context;
    checkMount();
    input.recovery?.ready();
  } catch (error) {
    throw mountFailure(plugin.name, level, 'layer', error);
  }

  const hosted = (from: PoApiScope): boolean => share.outer(from).length > 0;
  const surfaces: Record<string, unknown[]> = {};
  const seen = new Set<string>();
  try {
    // Nearest level first, so a cascaded surface the level declares again is dropped.
    for (const { at, fields, readiness } of plan.nearestFirst) {
      for (const [field, members] of fields) {
        // Only scope-wide fields mean anything without a session agent.
        if (input.agent === undefined && !SCOPE_WIDE.has(field)) continue;
        if (
          at !== level &&
          (field === 'channels' || ((field === 'api' || field === 'methods') && rootBoundAt(plugin, at)))
        )
          if (hosted(at)) continue;
        const values = await runMountedEffect(
          Effect.forEach(members, (surface) =>
            Effect.map(runContribution(surface, context), (built) => {
              if (field !== 'activities' || built === undefined) return built;
              const wrap = (value: unknown) =>
                readyActivity(
                  value as Parameters<typeof readyActivity>[0],
                  [...readiness, ...(surface.readiness ?? [])],
                  context,
                );
              return Array.isArray(built) ? built.map(wrap) : wrap(built);
            }),
          ),
          context,
          buildSignal,
        );
        // An optional file may declare nothing and a `many` file declares a list; both join the field flat.
        const batch: unknown[] = [];
        for (const value of values.flatMap((built) =>
          built === undefined ? [] : Array.isArray(built) ? built : [built],
        )) {
          const identity = identityOf(field, value);
          if (identity !== undefined && seen.has(identity)) continue;
          if (identity !== undefined) seen.add(identity);
          batch.push(value);
        }
        // Outer levels go first; each level keeps its declaration order.
        surfaces[field] = [...batch, ...(surfaces[field] ?? [])];
      }
    }
    if (input.agent !== undefined) {
      for (const { activities: roots } of plan.levels) {
        for (const root of roots) {
          const activities = await runMountedEffect(
            Effect.forEach(root.activities, (activity) =>
              Effect.map(runContribution<Parameters<typeof readyActivity>[0]>(activity, context), (built) =>
                readyActivity(built, [...(root.readiness ?? []), ...(activity.readiness ?? [])], context),
              ),
            ),
            context,
            buildSignal,
          );
          (surfaces.activities ??= []).push(...activities);
        }
      }
    }
  } catch (error) {
    throw mountFailure(plugin.name, level, 'surfaces', error);
  }

  // An abandoned build publishes nothing: recheck right before each publication.
  checkMount();
  try {
    for (const tag of local) {
      checkMount();
      if (!input.provideFallback || !outputs?.has(tag.name))
        throw new Error('Missing workspace implementation: ' + tag.name);
      await input.provideFallback(tag, outputs.get(tag.name));
    }
    for (const tag of (plugin.provides?.[level] ?? []).map(canonical)) {
      checkMount();
      await input.provide(tag, Context.getUnsafe(context, tag));
      checkMount();
    }
  } catch (error) {
    throw mountFailure(plugin.name, level, 'provide', error);
  }
  checkMount();
  await registerStaged(surfaces as PoServerSurfaces, input, () => committed);
  checkMount();
  if (level !== 'session') {
    input.own(
      share.run({
        context,
        levels: new Set([...covered, ...built]),
        acquire() {
          if (owed || closingPromise) throw new DiReloadingError();
          leases += 1;
          let released = false;
          return async () => {
            if (released) return;
            released = true;
            leases -= 1;
            if (leases === 0 && owed) await close();
          };
        },
      }),
    );
  }
  // Mount already materialized the layer context. Its layer error cannot occur in an admitted invocation.
  owner.commit();
  run = createMountInvocation({
    pluginName: plugin.name,
    context,
    gate: input.gate,
    signal: input.signal,
    stageSignal: stageController.signal,
    isClosing: () => closingPromise !== undefined,
    activeInvocations,
    pendingPublications: input.pendingPublications,
  });
  if (input.registerActivation) input.registerActivation(activate);
  else ready.openUnsafe();
}
