import type { AgentProfile, InlineProfileInput } from '@agimon-ai/po-config/profiles';

/** Who reads the catalog. Absent fields mean an unscoped read, such as host-side secret resolution. */
export interface ProfileScope {
  readonly workspaceId?: string;
}

/**
 * Profiles a plugin holds in memory. `list` runs on every catalog read, so it returns cached values.
 *
 * `ready` and `defaultProfile` are optional so a source written before them keeps working: it counts as
 * immediately ready and offers no default.
 */
export interface ProfileSource {
  /** @deprecated Register a profile enrichment hook. Cached, workspace-scoped metadata only. */
  browserBinding?(name: string, scope: ProfileScope): unknown;
  /** A source may narrow its profiles to the reading workspace. */
  list(scope?: ProfileScope): readonly InlineProfileInput[];
  /**
   * Resolves once `list` reflects the source's first complete load for this scope, and rejects when that load
   * failed. The signal aborts when nobody waits any more; shared background work must keep running.
   */
  ready?(scope: ProfileScope | undefined, signal: AbortSignal): Promise<void>;
  /**
   * The name of the profile a workspace starts with when nothing asked for one, or undefined for no opinion.
   * Rejecting means the source holds a default it cannot honor, which is never a reason to pick another one.
   */
  defaultProfile?(
    scope: ProfileScope | undefined,
    signal: AbortSignal,
  ): string | undefined | Promise<string | undefined>;
  /**
   * The raw playbook the source keeps for one of its profiles, without anything it adds when building the
   * catalog. Without this hook the playbook of the source's profiles is read-only.
   */
  readPlaybook?(name: string, scope: ProfileScope | undefined, signal: AbortSignal): Promise<SourcePlaybook>;
  /**
   * Saves the raw playbook only while `expectedRevision` is still the stored one, and resolves undefined, with
   * nothing written, when it moved. The source refreshes its own catalog after a save.
   */
  writePlaybook?(
    name: string,
    input: { readonly text: string; readonly expectedRevision: string },
    scope: ProfileScope | undefined,
    signal: AbortSignal,
  ): Promise<SourcePlaybook | undefined>;
  /** Optional change notification fired when the source's cached profiles or readiness change. */
  onChange?(listener: () => void): () => void;
  /** Optional readiness probe for a reading scope. Returning false hides stale/unready scoped profiles. */
  isScopeReady?(scope?: ProfileScope): boolean;
  /** Optional failure probe for a reading scope (and optional profile reference) after a load error. */
  hasLoadFailure?(scope?: ProfileScope, reference?: string): boolean;
}

/** A source's raw playbook text and its opaque revision. */
export interface SourcePlaybook {
  readonly text: string;
  readonly revision: string;
}

/** A contributed profile. Its persona text lives in `personaPrompt` and is never read from disk. */
export type ContributedProfile = AgentProfile & { readonly personaPrompt: string };

/** A contributed profile together with the id of the source that holds it. */
export interface SourcedProfile {
  readonly sourceId: string;
  readonly profile: ContributedProfile;
}

export interface ProfileSources {
  /** Adds a source under a unique id; the returned function removes it. */
  register(id: string, source: ProfileSource): () => void;
  /**
   * Valid contributed profiles, sorted by name. An invalid definition or a failing
   * source is skipped, and a name an earlier source already holds keeps the earlier one.
   */
  list(scope?: ProfileScope): ContributedProfile[];
  /** The same profiles as `list`, each with the id of the source that holds it. */
  listSourced(scope?: ProfileScope): SourcedProfile[];
  /**
   * Waits until every source that declares readiness is ready, whether it succeeds or fails, then rejects when
   * any of them failed. A source without `ready` counts as ready.
   */
  ready(scope: ProfileScope | undefined, signal: AbortSignal, progress?: () => void): Promise<void>;
  /**
   * The first default a source offers, asking in registration order. A source that rejects ends the search
   * instead of handing the decision to the next source.
   */
  defaultProfile(scope: ProfileScope | undefined, signal: AbortSignal): Promise<string | undefined>;
  /** The source registered under `id`, for calls routed to the source that holds a profile. */
  source(id: string): ProfileSource | undefined;
  /** Observe catalog changes and readiness of current and newly registered sources for a single wait. */
  watchReady?(scope: ProfileScope | undefined, signal: AbortSignal, listener: () => void): () => void;
  /** Subscribe to change notifications from registered sources. */
  onChange?(listener: () => void): () => void;
  /** Whether every registered source is ready for the given scope. */
  isScopeReady?(scope?: ProfileScope): boolean;
  /** Whether a specific registered source is ready, unready, or missing for the given scope. */
  isSourceReady?(sourceId: string, scope?: ProfileScope): 'ready' | 'unready' | 'missing';
  /** Whether any registered source currently reports a load failure for the given scope/reference. */
  hasLoadFailure?(scope?: ProfileScope, reference?: string): boolean;
}
