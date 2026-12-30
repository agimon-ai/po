import type { SCAFFOLD_ERROR_CODES } from '../constants/scaffold';

export type ScaffoldErrorCode = (typeof SCAFFOLD_ERROR_CODES)[number];

export type ScaffoldVariables = Record<string, unknown>;

/** `artifact` writes into this session's artifact folder, outside the checkout and outside lint review. */
export type ScaffoldDestination = 'workspace' | 'artifact';

/** Where a template may be used; `space` lists it in the Space page's "From template" picker. */
export type ScaffoldTemplateDestination = ScaffoldDestination | 'space';

export interface ScaffoldTemplate {
  readonly name: string;
  readonly kind: 'boilerplate' | 'feature';
  readonly description: string;
  /** Default parent folder of a new project; boilerplates only. */
  readonly targetFolder?: string;
  /** JSON Schema for `variables`. */
  readonly variablesSchema: Record<string, unknown>;
  /** Project-relative globs of the files a feature creates. */
  readonly patterns?: readonly string[];
  /** Where the template may be used; absent means workspace and artifact. */
  readonly destinations?: readonly ScaffoldTemplateDestination[];
  /** How many files it declares; conditions on its includes can leave fewer. */
  readonly fileCount: number;
  /** Physical source set ID that supplied this template. */
  readonly sourceId?: string;
  /** Origin of the layer that supplied this template. */
  readonly origin?: ScaffoldSetOrigin;
  /** Registering package name when supplied by a plugin or built-in. */
  readonly owner?: string;
  /** Explicit replacement target when declared by an admitted stored overlay. */
  readonly replaces?: ScaffoldTemplateReplacesRef;
}

/** True when a template may appear in the Space page's "From template" picker. */
export function isSpaceEligibleTemplate(template: ScaffoldTemplate): boolean {
  return (
    template.kind === 'boilerplate' && template.destinations?.includes('space') === true && template.fileCount === 1
  );
}

/** A feature whose patterns match a path, with the project folder the match implies. */
export interface ScaffoldFeatureMatch {
  readonly kind: 'feature';
  readonly set: string;
  readonly feature: string;
  readonly name: string;
  readonly description: string;
  readonly variablesSchema: Record<string, unknown>;
  /** Workspace-relative folder to pass to `add`; `.` is the workspace root. */
  readonly projectPath: string;
  readonly matchType: 'exact' | 'candidate';
  readonly owner?: string;
  readonly sourceId?: string;
}

/** A boilerplate whose workspace-relative patterns match a path. */
export interface ScaffoldBoilerplateMatch {
  readonly kind: 'boilerplate';
  readonly set: string;
  readonly boilerplate: string;
  readonly name: string;
  readonly description: string;
  readonly variablesSchema: Record<string, unknown>;
  /** Target parent folder when declared or safely inferred from the path. */
  readonly targetFolder?: string;
  readonly matchType: 'exact' | 'candidate';
  readonly owner?: string;
  readonly sourceId?: string;
}

export type ScaffoldTemplateMatch = ScaffoldFeatureMatch | ScaffoldBoilerplateMatch;

export interface ScaffoldCreateInput {
  /** The template set; defaults to the bundled `po-extension`. */
  readonly set?: string;
  readonly boilerplate: string;
  readonly variables: ScaffoldVariables;
  /** Parent folder relative to the destination; defaults to the boilerplate's `targetFolder`. */
  readonly targetFolder?: string;
  /** Defaults to `workspace`. */
  readonly destination?: ScaffoldDestination;
}

export interface ScaffoldAddInput {
  /** The template set; defaults to the bundled `po-extension`. */
  readonly set?: string;
  readonly feature: string;
  /** Folder relative to the destination that the feature is added to; it must exist. */
  readonly projectPath: string;
  readonly variables: ScaffoldVariables;
  /** Defaults to `workspace`. */
  readonly destination?: ScaffoldDestination;
}

/** Artifact paths read `artifact:<path>`; workspace paths are workspace-relative. */
export interface ScaffoldPreview {
  readonly operation: 'create' | 'add';
  readonly destination: ScaffoldDestination;
  readonly projectPath: string;
  /** Files the call would write. */
  readonly files: readonly string[];
  /** Files that already exist: `create` refuses, `add` skips them. */
  readonly existingFiles: readonly string[];
  readonly instruction: string;
}

/** Artifact paths read `artifact:<path>`; workspace paths are workspace-relative. */
export interface ScaffoldResult {
  readonly destination: ScaffoldDestination;
  readonly projectPath: string;
  readonly createdFiles: readonly string[];
  readonly skippedFiles: readonly string[];
  readonly incomplete: boolean;
  readonly instruction: string;
}

/** One rendered file, workspace-relative. Bytes are a binary template file, copied as it is. */
export interface ScaffoldFile {
  readonly path: string;
  readonly content: string | Uint8Array;
}

/** What `plan` asks for: a boilerplate, and where its file is going. */
export interface ScaffoldPlanInput {
  readonly boilerplate: string;
  readonly variables: ScaffoldVariables;
  readonly targetFolder?: string;
  /** Defaults to `workspace`. */
  readonly destination?: ScaffoldTemplateDestination;
}

/** A boilerplate rendered without writing: paths relative to the destination, and their contents. */
export interface ScaffoldPlan {
  readonly destination: ScaffoldTemplateDestination;
  readonly files: readonly ScaffoldFile[];
  readonly instruction: string;
}

/** What a set's writer receives: only files that do not exist yet. */
export interface ScaffoldOutput {
  readonly operation: 'create' | 'add';
  readonly workspaceRoot: string;
  readonly projectPath: string;
  readonly files: readonly ScaffoldFile[];
}

/**
 * Replaces the default text-file writer, for a set whose output is not the
 * rendered text itself, such as a presentation built from rendered Markdown.
 * Returns the workspace-relative paths it created.
 */
export type ScaffoldWriter = (output: ScaffoldOutput, signal: AbortSignal) => Promise<readonly string[]>;

/** A template set: a scaffold.yaml and the Liquid files it names, from any source. */
export interface ScaffoldSetSource {
  /** kebab-case, unique; a workspace or host set with the same id replaces it. */
  readonly id: string;
  readonly label: string;
  readonly description: string;
  /** A file relative to the set root, or `''` when absent. Bytes are copied as they are; scaffold.yaml must be text. */
  readonly readTemplate: (file: string) => Promise<string | Uint8Array>;
  readonly write?: ScaffoldWriter;
}

/**
 * Where a set comes from: bundled with po-scaffold, registered by a plugin, or saved by a person or agent.
 * `host` is this computer locally and the org on a hosted service; `personal` is one signed-in person's own.
 */
export type ScaffoldSetOrigin = 'builtin' | 'plugin' | 'host' | 'personal' | 'workspace';

/** A user set's storage level. */
export type ScaffoldSetScope = 'host' | 'personal' | 'workspace';

/** The folders that hold host and personal sets for one caller; a level without a folder is absent. */
export interface ScaffoldDirectories {
  readonly host?: string;
  readonly personal?: string;
}

/** The person a hosted level is resolved for: a verified caller, or the person who started the session. */
export interface ScaffoldPerson {
  readonly issuer: string;
  readonly subject: string;
  readonly org?: string;
}

export interface ScaffoldIdentity {
  /** Personal sets have an account authority independent of the current org. */
  readonly accountScoped?: boolean;
  /** Verified org/host tenant id (`host:<orgId>`). */
  readonly orgId?: string;
  /** Verified person/profile id (`personal:<profileId>`). */
  readonly profileId?: string;
  /** Verified workspace id (`workspace:<workspaceId>`). */
  readonly workspaceId?: string;
}

export type ScaffoldLayerErrorCode =
  | 'invalid_manifest'
  | 'extends_id_collides_with_set'
  | 'builtin_shadow_forbidden'
  | 'replaces_unadmitted'
  | 'replaces_target_absent'
  | 'equal_rank_conflict'
  | 'duplicate_template_name'
  | 'admission_store_unavailable';

export interface ScaffoldTemplateReplacesRef {
  readonly origin: ScaffoldSetOrigin;
  readonly sourceId: string;
  readonly owner?: string;
}

export interface ScaffoldTemplateConflict {
  readonly kind: 'boilerplate' | 'feature';
  readonly name: string;
  readonly reason:
    | 'duplicate_equal_rank'
    | 'plugin_cannot_replace'
    | 'replaces_target_mismatch'
    | 'replaces_target_absent'
    | 'replaces_unadmitted'
    | 'unmarked_collision';
  readonly competing: readonly {
    readonly sourceId: string;
    readonly origin: ScaffoldSetOrigin;
    readonly owner?: string;
  }[];
}

export interface ScaffoldSetLayer {
  readonly sourceId: string;
  readonly origin: ScaffoldSetOrigin;
  readonly owner?: string;
  readonly path?: string;
  readonly mode: 'base' | 'replace-set' | 'extend';
  readonly enabled: boolean;
  readonly hostEnabled?: boolean;
  readonly templates: readonly string[];
  readonly error?: string;
  readonly errorCode?: ScaffoldLayerErrorCode;
  readonly recoveryAction?: string;
  readonly conflicts?: readonly ScaffoldTemplateConflict[];
}

export interface ScaffoldAdmissionRecord {
  readonly revId?: string;
  readonly contentDigest: string;
  readonly admittedAt: string;
}

export interface ScaffoldPointerRecord {
  readonly revId: string;
  readonly contentDigest: string;
  readonly deleted: boolean;
  readonly generation: number;
}

export interface ScaffoldLease {
  readonly leaseToken: string;
  readonly generation: number;
}

export type ScaffoldAuthorityMutationOp =
  | { readonly kind: 'publish'; readonly revId?: string; readonly contentDigest: string; readonly admit: boolean }
  | { readonly kind: 'remove' }
  | { readonly kind: 'setEnabled'; readonly id: string; readonly enabled: boolean };

export interface ScaffoldAuthorityCommitInput {
  readonly domainKey: string;
  readonly keys: readonly string[];
  readonly tenantKey: string;
  readonly scope: ScaffoldSetScope;
  readonly sourceId: string;
  readonly leaseToken: string;
  readonly expectedGeneration: number;
  readonly op: ScaffoldAuthorityMutationOp;
}

/**
 * `po/scaffold-authority`: host-scoped capability combining trusted admission,
 * effective settings, atomic pointer/tombstone commit, and cross-scope fenced leases.
 */
export interface ScaffoldAuthority {
  /** Scopes backed by immutable `_revs/` pointers + tombstones rather than flat-folder two-rename swaps. */
  readonly pointerScopes?: readonly ScaffoldSetScope[];
  readAdmission(
    ref: { readonly tenantKey: string; readonly scope: ScaffoldSetScope; readonly sourceId: string },
    signal: AbortSignal,
  ): Promise<ScaffoldAdmissionRecord | undefined>;
  readPointer?(
    ref: { readonly tenantKey: string; readonly scope: ScaffoldSetScope; readonly sourceId: string },
    signal: AbortSignal,
  ): Promise<ScaffoldPointerRecord | undefined>;
  readSettings?(
    ref: { readonly tenantKey: string; readonly scope: ScaffoldSetScope },
    signal: AbortSignal,
  ): Promise<Record<string, boolean> | undefined>;
  acquireLease(
    input: { readonly domainKey: string; readonly keys: readonly string[]; readonly staleMs: number },
    signal: AbortSignal,
  ): Promise<ScaffoldLease>;
  releaseLease(
    input: {
      readonly domainKey: string;
      readonly keys: readonly string[];
      readonly leaseToken: string;
      readonly expectedGeneration: number;
    },
    signal: AbortSignal,
  ): Promise<void>;
  commitMutation(input: ScaffoldAuthorityCommitInput, signal: AbortSignal): Promise<{ readonly generation: number }>;
}

/**
 * `po/scaffold-tenancy`: bound by a host where sets belong to orgs and people rather than to one computer.
 * It decides the folders, and who may reach them; po-scaffold only reads and writes there.
 */
export interface ScaffoldTenancy {
  /**
   * `host` is the person's org's folder, absent unless they are a member; `personal` is their own.
   * Undefined for a caller the host knows by no name, such as a bearer owner: the host's own folder serves them.
   */
  folders(person: ScaffoldPerson | undefined, signal: AbortSignal): Promise<ScaffoldDirectories | undefined>;
  /** Verified tenancy identifiers for `host` and `personal` scopes. */
  identity?(person: ScaffoldPerson | undefined, signal: AbortSignal): Promise<ScaffoldIdentity | undefined>;
}

export interface ScaffoldSetView {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly origin: ScaffoldSetOrigin;
  /** The registering package, for plugin sets. */
  readonly owner?: string;
  /** Display path of a host or workspace set. */
  readonly path?: string;
  /** False when the person turned the set off for agents in Settings. */
  readonly enabled: boolean;
  /** The host level's choice alone, before a person's own; present only where a personal level exists. */
  readonly hostEnabled?: boolean;
  /** The origin of the set this one replaces by id. */
  readonly overrides?: ScaffoldSetOrigin;
  readonly templates: readonly ScaffoldTemplate[];
  /** Files of a host or workspace set, relative to it. */
  readonly files?: readonly string[];
  /** Why a host or workspace set could not be read; such a set has no templates. */
  readonly error?: string;
  /** Contributing layers, keyed uniquely by (origin, sourceId). */
  readonly layers?: readonly ScaffoldSetLayer[];
  /** Non-fatal template conflicts recorded during composition. */
  readonly conflicts?: readonly ScaffoldTemplateConflict[];
  /** Present only on inert/broken extending sources whose target is absent or invalid. */
  readonly extends?: string;
}

export interface ScaffoldSetSaveResult {
  readonly view: ScaffoldSetView;
  readonly sourceId: string;
  readonly targetSetId: string;
}

/** A host or workspace set an agent saves. `files` must include `scaffold.yaml`. */
export interface ScaffoldSetDraft {
  readonly scope: ScaffoldSetScope;
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly files: Readonly<Record<string, string>>;
  /** Variables for the sample render on the approval card; never saved. */
  readonly sampleVariables?: Readonly<Record<string, unknown>>;
}

/**
 * What a person approved for one save or remove, bound into the replayed call: the set folder it changes, a
 * digest of that folder's files (`absent` before a first save), and which set ends up active. Commit recomputes
 * all three under the set's lock and refuses on any difference.
 */
export interface ScaffoldSetBaseline {
  readonly target: string;
  readonly digest: string;
  readonly impact: string;
}

/** A save's effect on the id: the origin it replaces, the higher origin that hides it, and the Settings choice. */
export interface ScaffoldSaveImpact {
  readonly overrides: ScaffoldSetOrigin | null;
  readonly hiddenBy: ScaffoldSetOrigin | null;
  readonly enabled: boolean;
}

/** A save prepared for approval and commit, with what it adds, changes and removes in the folder. */
export interface ScaffoldPreparedSave {
  readonly draft: ScaffoldSetDraft;
  readonly baseline: ScaffoldSetBaseline;
  readonly replaces: boolean;
  readonly added: readonly string[];
  readonly changed: readonly string[];
  readonly removed: readonly string[];
  readonly impact: ScaffoldSaveImpact;
}

/**
 * What agents get under the id once a set is removed, as the mount that prepared it sees it: another set is
 * used instead (`active`), another stays but is turned off (`off`), or nothing has the id (`none`).
 */
export type ScaffoldRemoveOutcome = 'active' | 'off' | 'none';

/** Per-template outcome after removing a stored set or overlay. */
export interface ScaffoldTemplateRemovalOutcome {
  readonly kind: 'boilerplate' | 'feature';
  readonly name: string;
  readonly activeAfter: ScaffoldSetOrigin | null;
  readonly outcome: ScaffoldRemoveOutcome;
}

/** A remove prepared for approval and commit; `activeAfter` is the origin agents use instead, if any. */
export interface ScaffoldPreparedRemove {
  readonly baseline: ScaffoldSetBaseline;
  readonly files: readonly string[];
  readonly activeAfter: ScaffoldSetOrigin | null;
  readonly outcome: ScaffoldRemoveOutcome;
  readonly templateOutcomes?: readonly ScaffoldTemplateRemovalOutcome[];
}
