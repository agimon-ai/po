import { Context, type Effect, type Exit, type Layer } from 'effect';

import type { PoTraceContext } from '../types/telemetry';
import type { PoApiScope } from './packageApi';
import type { AnyPoServiceTag, PoServiceTagMetadata } from './serviceTag';

/**
 * The Mode A plugin ABI.
 *
 * A plugin bundle keeps `effect` and `@agimon-ai/po-core/pluginAbi` external, so the host and every
 * plugin share one copy of both. A plugin imports another plugin's zero-code contract descriptor (a
 * `PoServiceTag`), never its implementation bundle. Services resolve by the descriptor's string id.
 *
 * Mode B seam (not built): a third-party bundle that carries its own `effect` copy cannot share
 * `Context` values, so it would ship a plain-JS `{ manifest, mount(hostCapabilities) }` object that a
 * thin po-build wrapper adapts to `PoEffectPlugin`. `PoPluginManifest` is already plain data, so it is
 * the part both modes keep.
 */
export const PO_PLUGIN_ABI_VERSION = 1;

/** Runs an operation in the generation that built the surface, with its borrowed host telemetry. */
export interface PoInvocationService {
  /** Background producers wait for mount outside runExit and stop at admission close, before requests drain.
   * Optional for standalone adapters and older hosts. Readiness does not itself grant a lease. */
  readonly background?: { readonly ready: Effect.Effect<void>; readonly signal: AbortSignal };
  runExit<A, E>(
    program: Effect.Effect<A, E, never>,
    options?: {
      readonly signal?: AbortSignal;
      readonly parent?: PoTraceContext;
      /** For accepted background work only. Stop inheriting sender cancellation at request release. */
      readonly detached?: boolean;
      /** Queue accepted detached work behind in-progress publications before its first lease. */
      readonly awaitPublication?: boolean;
    },
  ): Promise<Exit.Exit<A, E>>;
}

export class PoInvocation extends Context.Service<PoInvocation, PoInvocationService>()('po/invocation') {}

/** The slice of a Pi extension context a contribution handler may read. */
export interface PoExtensionContext {
  sessionManager: { getSessionId(): string };
}

/** Mount-time policy an inject may attach; the broker evaluates it before the service is visible. */
export interface PoInjectPolicy {
  readonly workspaces?: readonly string[];
  readonly sessions?: readonly string[];
  readonly decisionBoundary?: string;
}

export interface PoInjectDeclaration {
  readonly tag: AnyPoServiceTag;
  /** An optional inject may be absent; the plugin then mounts without it. */
  readonly optional?: boolean;
  readonly policy?: PoInjectPolicy;
}

/** Plain-data description of a plugin, readable without running it. */
export interface PoPluginManifest {
  readonly abi: typeof PO_PLUGIN_ABI_VERSION;
  readonly id: string;
  readonly scope: PoApiScope;
  readonly provides: readonly PoServiceTagMetadata[];
  readonly injects: readonly { readonly id: string; readonly optional: boolean }[];
}

/**
 * What a Mode A bundle exports. `layer` builds the services the plugin provides; its input is the
 * least-privilege `Context` the host assembles from `injects`.
 */
export interface PoEffectPlugin<TOut = never, TError = never, TIn = never> {
  readonly id: string;
  readonly scope: PoApiScope;
  readonly provides: readonly AnyPoServiceTag[];
  readonly injects: readonly PoInjectDeclaration[];
  readonly layer: Layer.Layer<TOut, TError, TIn>;
  /** Stop the old generation before starting the new one; for single-owner external resources. */
  readonly exclusive?: boolean;
}

export function pluginManifest(plugin: PoEffectPlugin<unknown, unknown, unknown>): PoPluginManifest {
  return {
    abi: PO_PLUGIN_ABI_VERSION,
    id: plugin.id,
    scope: plugin.scope,
    provides: plugin.provides.map((tag) => tag.po),
    injects: plugin.injects.map((inject) => ({ id: inject.tag.po.id, optional: inject.optional === true })),
  };
}

/** A host contract with the keys a file's path derives made optional. */
export type PathSupplied<TContribution, TKeys extends keyof TContribution> = TContribution extends unknown
  ? Omit<TContribution, TKeys> & Partial<Pick<TContribution, TKeys>>
  : never;

/** What a hook file names about itself, since one file may handle several events. */
export interface HookMetadata {
  readonly name: string;
  readonly description: string;
}
