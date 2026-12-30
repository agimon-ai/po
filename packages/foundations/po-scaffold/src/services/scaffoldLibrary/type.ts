import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import type { Path } from 'effect';
import type { Context } from 'effect';

import type {
  ScaffoldAuthority,
  ScaffoldDirectories,
  ScaffoldIdentity,
  ScaffoldPreparedRemove,
  ScaffoldPreparedSave,
  ScaffoldSetBaseline,
  ScaffoldSetDraft,
  ScaffoldSetOrigin,
  ScaffoldSetSaveResult,
  ScaffoldSetScope,
  ScaffoldSetSource,
  ScaffoldSetView,
  ScaffoldTemplate,
  ScaffoldTemplateReplacesRef,
} from '../../types/scaffold';

/** A set that ships with a package rather than living in a folder the person owns. */
export interface PackagedScaffoldSet {
  readonly source: ScaffoldSetSource;
  readonly origin: Extract<ScaffoldSetOrigin, 'builtin' | 'plugin'>;
  readonly owner: string;
}

export interface ScaffoldLibraryOptions {
  readonly path: Path.Path;
  /** Mounted libraries run bounded reads on the host. Standalone callers retain serial reads. */
  readonly invocation?: Context.Service.Shape<typeof PoInvocation>;
  /** Reads and writes host, personal and workspace sets. */
  readonly fs: FileSystem;
  /** Bundled and registered sets, read on every call so late registrations appear. */
  readonly packaged: () => readonly PackagedScaffoldSet[];
  /**
   * The host and personal folders, asked once per call so a hosted level can follow membership.
   * Absent, or a level missing from the answer, hides that level.
   */
  readonly directories?: (signal: AbortSignal) => Promise<ScaffoldDirectories>;
  /** The repository whose `.po/scaffolds` holds workspace sets; absent above workspace scope. */
  readonly workspaceRoot?: string;
  /** Verified tenancy identity for tenantKey derivation. When supplied, missing identity for a scope fails closed. */
  readonly identity?: (signal: AbortSignal) => Promise<ScaffoldIdentity | undefined>;
  /** Host-scoped authority for trusted admission, settings, atomic pointers, and cross-scope leases. */
  readonly authority?: ScaffoldAuthority;
  /** Registry generation counter for detecting register/dispose churn across prepare -> commit. */
  readonly registryGeneration?: () => number;
  /** Stale lease takeover timeout in ms (defaults to 5 minutes). */
  readonly staleLockMs?: number;
  /** Optional logger for non-fatal cleanup and lease release warnings. */
  readonly logger?: { warn(message: string): void };
}

export interface ScaffoldSetRef {
  readonly scope: ScaffoldSetScope;
  readonly id: string;
}

/**
 * Every template set visible from one place: bundled, then registered, then
 * host, then personal, then workspace. A later set replaces an earlier one with
 * the same id, so a workspace set wins.
 */
export interface ScaffoldLibrary {
  /** Every set, enabled or not. */
  list(signal: AbortSignal): Promise<ScaffoldSetView[]>;
  /** The set agents may use under this id; throws when it is unknown, turned off, or unreadable. */
  open(
    id: string,
    signal: AbortSignal,
  ): Promise<{ readonly view: ScaffoldSetView; readonly source: ScaffoldSetSource }>;
  /**
   * Opens one resolved template from its winning layer's source.
   * For admitted stored sets/overlays, returns an immutable in-memory snapshot verified against the admission digest.
   */
  openTemplate(
    ref: { readonly set: string; readonly kind: 'boilerplate' | 'feature'; readonly name: string },
    signal: AbortSignal,
  ): Promise<{
    readonly view: ScaffoldSetView;
    readonly template: ScaffoldTemplate;
    readonly source: ScaffoldSetSource;
  }>;
  /**
   * Extracts one template into a minimal extending draft targeting the winning layer via `replaces`.
   * Refuses binary/NUL templates (`scaffold_binary_unsupported`) and ambiguous names (`scaffold_ambiguous_template`).
   */
  readTemplateDraft(
    ref: { readonly set: string; readonly template: string; readonly kind?: 'boilerplate' | 'feature' },
    signal: AbortSignal,
  ): Promise<{
    readonly set: string;
    readonly kind: 'boilerplate' | 'feature';
    readonly template: string;
    readonly replaces: ScaffoldTemplateReplacesRef;
    readonly draft: ScaffoldSetDraft;
  }>;
  /** Validates and normalizes the exact files save writes, and snapshots what saving them changes, without writing. */
  prepareSave(draft: ScaffoldSetDraft, signal: AbortSignal): Promise<ScaffoldPreparedSave>;
  /** Snapshots what removing a user set changes; throws when there is none. */
  prepareRemove(ref: ScaffoldSetRef, signal: AbortSignal): Promise<ScaffoldPreparedRemove>;
  /**
   * Replaces a user set holding its lock. Refuses, changing nothing, when the lock is held or the snapshot differs
   * from `baseline` (the approved one; absent, the one taken when the call began).
   */
  save(
    draft: ScaffoldSetDraft & { readonly baseline?: ScaffoldSetBaseline },
    signal: AbortSignal,
  ): Promise<ScaffoldSetSaveResult>;
  /** The text of every file of a user set, keyed by set-relative path. */
  readFiles(ref: ScaffoldSetRef, signal: AbortSignal): Promise<Record<string, string>>;
  /** Deletes a user set holding its lock, with the same refusals as `save`. */
  remove(ref: ScaffoldSetRef & { readonly baseline?: ScaffoldSetBaseline }, signal: AbortSignal): Promise<void>;
  /** The levels with a folder here, lowest first: the ones sets can be saved to and toggled at. */
  scopes(signal: AbortSignal): Promise<ScaffoldSetScope[]>;
  /** Turns a set on or off for agents, recorded at the scope's settings.json. */
  setEnabled(ref: ScaffoldSetRef & { readonly enabled: boolean }, signal: AbortSignal): Promise<void>;
}
