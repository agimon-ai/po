import type { PoApprovalPolicy, PoApprovedCall } from './approval';
import type { PoHeadlessCondition } from './headlessCondition';
import type { PoHeadlessTool } from './headlessSession';
import type { PoOperationCall, PoOperationDeclaration } from './operationHook';
import { defineServiceContract } from './serverScope';
import type { PoShellEnvironmentBinding } from './shell';

export const PO_CODEMODE_SERVICE = 'po/codemode';
export const PO_CODEMODE_FILES_SERVICE = 'po/codemode-files';

/** What a tool or code-mode member may mutate outside its run. */
export type PoCodemodeEffect = 'read' | 'session' | 'write';
/** How a child-visible namespace scopes its work: to the run's child cwd and environment, or to session state only. */
export type PoChildScope = 'honors-run-child' | 'session-only';

export interface PoOutputDescriptor {
  /** Object property name on args[0], or positional arg index. */
  readonly key: string | number;
  /** True when omitting this output arg means no write occurs (e.g. design.check reportPath). */
  readonly optional?: boolean;
  /** True when the session temp root directory itself is valid (e.g. fs.mkdir). */
  readonly allowRoot?: boolean;
  /** Path admission grammar; defaults to 'temp-path'. */
  readonly format?: 'temp-path' | 'temporary-canvas' | 'temporary-canvas-png';
}

export interface PoCodemodeAccess {
  /** 'main' hides from subagents (mirrors PoHeadlessTool.mainAgentOnly). 'fork-readonly' opts in only for read-only ephemeral forks. Defaults to 'main' (opt-in). */
  readonly caller?: 'any' | 'main' | 'fork-readonly';
  /** Audited member read for discovery. 'steering' also requires a steering evaluation. */
  readonly forkReadonly?: true | 'steering';
  /** Required to become child-visible: confirms the namespace respects run.child.cwd/env or touches only session-scoped state. */
  readonly childScope?: PoChildScope;
  /** What the member may mutate outside its run. */
  readonly effect?: PoCodemodeEffect;
  /** Optional per-member mode/domain/package condition (OFF when unmatched). */
  readonly when?: PoHeadlessCondition;
  /** Structured output path descriptors used by Plan mode temp-boundary enforcement. */
  readonly outputs?: readonly PoOutputDescriptor[];
}

export interface PoCodemodeNamespaceAccess extends PoCodemodeAccess {
  readonly members?: Readonly<Record<string, PoCodemodeAccess>>;
  /** Host-only resolver for dynamic namespaces (e.g. mcp, browser). Never callable by guest scripts. */
  readonly resolve?: (memberPath: string, args: readonly unknown[]) => PoCodemodeAccess | undefined;
}

/** What the host reads about one active namespace. `PoCodemodeNamespace` and `PoCodemodeEntry` are its full forms. */
export interface PoCodemodeCatalogEntry {
  readonly name: string;
  readonly declarations: string;
  readonly portable?: boolean;
  /** Native operations with bounded child bindings in this namespace. */
  readonly childTools?: readonly string[];
  readonly skillLoader?: true;
  /** Owning package, when the registry knows it. */
  readonly source?: string;
  /** The namespace is active only while this condition matches. */
  readonly when?: PoHeadlessCondition;
  readonly access?: PoCodemodeNamespaceAccess;
  readonly approval?: Readonly<Record<string, unknown>>;
}

/** The host's read-only view of the session's code-mode registry, provided by po-codemode under the same id. */
export interface PoCodemodeCatalog {
  /** Observed availability only. Invocation must still check the live provider. */
  boundedAvailable?(): boolean;
  list(): readonly PoCodemodeCatalogEntry[];
  isActive?(namespace: PoCodemodeCatalogEntry, memberPath?: string): boolean;
  sourceOf?(namespace: PoCodemodeCatalogEntry): string | undefined;
}

export const PO_CODEMODE_CATALOG_CONTRACT = defineServiceContract<PoCodemodeCatalog>()(PO_CODEMODE_SERVICE, {
  scope: 'session',
  description: 'Read the code-mode namespaces active in this session.',
});

/**
 * A namespace call that another tool's card can show, as `exec` reports it in its result's details. The owning
 * package records it: it knows which tool the call stands for and what that tool's card reads.
 */
export interface PoCodemodeCall {
  /** The member, such as `tasks.upsert` or `mcp.github.search_issues`. */
  readonly name: string;
  /** The registered name of the tool whose card shows this call. */
  readonly tool: string;
  /** The arguments that tool would have been called with. */
  readonly args: Readonly<Record<string, unknown>>;
  readonly ok: boolean;
  readonly ms: number;
  readonly error?: string;
  /** What that tool would have returned. `exec` keeps the text blocks and bounds the rest. */
  readonly result?: { readonly content: readonly unknown[]; readonly details?: unknown };
}

/** One `exec` call, as a namespace sees it while binding. */
export interface PoCodemodeRun {
  /** Exact outer exec source, when supplied by the host. */
  readonly source?: string;
  /** Set when the run executes in a bounded, JSON-only sandbox with capped return payloads. */
  readonly bounded?: boolean;
  readonly sessionId: string;
  /** Who called `exec`, as the host saw it. Absent means unknown; refuse anything only the main agent may do. */
  readonly caller?: 'main' | 'child' | 'fork-readonly';
  /** Tool names active for the calling agent when narrowed below the session surface (for example, a subagent). */
  readonly callerToolNames?: readonly string[];
  /** Per-run authority for bounded children. Never inherit the session owner's environment. */
  readonly child?: {
    readonly cwd: string;
    readonly environment: Readonly<Record<string, string | undefined>>;
    readonly allows?: (name: string) => boolean;
    readonly verify?: (name: string) => Promise<boolean>;
  };
  /** The `exec` tool call this run belongs to. */
  readonly toolCallId?: string;
  /** A detached run such as `exec({ background: true })`, which nobody watches. */
  readonly background?: boolean;
  /** Derived from the host's session presence, caller and whether this run is detached. */
  readonly interaction?: 'interactive' | 'unattended';
  /**
   * Keeps this run in the foreground while a member waits on the person, so `exec` does not move it to the
   * background mid-wait. Returns the release. Throws once the run has already moved to the background.
   * Absent on hosts that never move runs.
   */
  holdForeground?(): () => void;
  /** Originating tool invocation signal, distinct from the run's cancellation composite. */
  readonly operationSignal?: AbortSignal;
  /** Aborts when the run ends, times out, or the agent turn is cancelled. */
  readonly signal: AbortSignal;
  /** Cleanup that runs when this run ends, in reverse registration order. */
  onDispose(cleanup: () => void | Promise<void>): void;
  /** Reports a call for the cockpit to draw with the owning tool's card. Absent on hosts that do not draw them. */
  record?(call: PoCodemodeCall): void;
  /**
   * Shows an image to the model in this run's result, within exec's image limits. Never throws: a refusal says why.
   * Absent on hosts that cannot show images to the model.
   */
  emitImage?(image: {
    readonly data: string;
    readonly mimeType: string;
  }): { readonly emitted: true } | { readonly emitted: false; readonly warning: string };
  /** Adds one deduplicated `[note]` line to this run's output for the model (for warnings or empty-result guidance). Absent on hosts without one. */
  note?(message: string): void;
  /** Set only when the host replays a person-approved call, never for a script's own calls. */
  readonly approvedCall?: Pick<PoApprovedCall, 'pinnedSnapshots'> & {
    readonly approvalId: string;
    readonly strictArgs?: boolean;
  };
  /** Trusted environment selection binding captured at script or approval admission; never supplied by script input. */
  readonly environmentBinding?: PoShellEnvironmentBinding;
  /**
   * Runs `perform` through the session's `operation_before`/`operation_after` hooks and returns its value with the
   * hooks' notes, for the caller to show. A hook block throws, a pending approval throws `ApprovalPendingError`.
   * Without hooks it just performs.
   */
  operation?<T>(
    call: PoCodemodeOperation,
    perform: (args: readonly unknown[]) => Promise<T>,
  ): Promise<{ readonly value: T; readonly notes: readonly string[] }>;
}

/** A member call as a namespace hands it to `run.operation`; the host adds caller, call id and kind. */
export type PoCodemodeOperation = {
  readonly name: string;
  /** Apply the namespace's existing redaction before hook feedback leaves the run. Never sent to hooks. */
  readonly redactFeedback?: (text: string) => string;
} & Omit<
  PoOperationCall,
  'operation' | 'callId' | 'parentCallId' | 'caller' | 'background' | 'interaction' | 'effect' | 'outputs'
>;

/**
 * What a package contributes to code mode: a named object of live instances and plain functions.
 * On hosts without live objects (the edge), only `portable` namespaces are bound.
 */
export interface PoCodemodeNamespace {
  /** Native operations this namespace can replace for bounded children. */
  readonly childTools?: readonly string[];
  /** Short package-owned instruction shown only while the namespace is available. */
  readonly promptGuideline?: string;
  /** Lower numbers lead the catalog and opt into the exec snippet. Ties retain registration order. */
  readonly promptPriority?: number;
  /** The namespace is active only while this condition matches the committed selection. */
  readonly when?: PoHeadlessCondition;
  /** Caller, child scope, effect and per-member access. The host derives operation effects from this, never the namespace. */
  readonly access?: PoCodemodeNamespaceAccess;
  /** Additional eligibility gate for discovery and binding. Never grants tool access. */
  readonly eligible?: (callerToolNames?: readonly string[]) => boolean;
  /** Extra line when discovering a namespace by name. */
  readonly discoveryHint?: (name: string) => string;
  /** Guidance from individual member registrations, including shared instructions. */
  readonly memberGuidance?: readonly { source: string; member: string; text: string }[];
  /** Identifier used in scripts, e.g. `browser`. Lowercase start, letters and digits. */
  readonly name: string;
  /** One line for `discover`, at most 600 characters. */
  readonly summary: string;
  /** TypeScript declarations `discover` shows for this namespace. */
  readonly declarations: string;
  /** Every member is a JSON-in, JSON-out async function, so it also works on the edge. */
  readonly portable?: boolean;
  /** The skill that teaches this namespace. Defaults to `codemode-how-to-<kebab-name>`. */
  readonly guide?: string;
  /** Service this namespace explicitly exposes to code mode, if any. */
  readonly equivalentService?: string;
  /** Reads any listed skill by name, so the host can leave the skill catalog to it instead of `load_skill`. */
  readonly skillLoader?: true;
  /** Declared skill names eligible for `po_codemode.skill_load` telemetry. */
  readonly skillNames?: () => readonly string[];
  /** Pure preflight before async member review. Only normalize equivalent inputs. Messages must be
   * static guidance without argument values. Keep validation at dispatch too: hooks may patch inputs. */
  readonly safeParseArgs?: (
    member: string,
    args: readonly unknown[],
  ) => { success: true; args: readonly unknown[]; warnings?: readonly string[] } | { success: false; hint: string };
  /** Stable, non-sensitive failure codes eligible for member telemetry. */
  readonly errorCodes?: readonly string[];
  /** Services used by this namespace without necessarily exposing them. */
  readonly usesServices?: readonly string[];
  /** Trusted package JavaScript expression `(host) => facade`, evaluated once per edge run.
   * `host` contains only this namespace's JSON-bound members. Node ignores this field.
   * Not accepted from scripts, MCP servers, or other user-provided data.
   */
  readonly guestSource?: string;
  /** Members hidden from scripts on objects this namespace returns, keyed by a label the namespace chooses. */
  readonly deny?: readonly string[];
  /**
   * Members that ask the person before each call, keyed by member path such as `send` or `messages.send`.
   * `describe` receives the call's first argument. Each path must name a function `bind` returns; a gated
   * member always returns a promise, and a namespace whose path is not a function is left out of the run.
   */
  readonly approval?: Readonly<Record<string, PoApprovalPolicy>>;
  /** Synchronous, non-effectful member paths that keep their original calling contract. An object path preserves its whole subtree. */
  readonly sync?: readonly string[];
  /** This namespace dispatches its own effects through `run.operation`, including effects on returned live objects. */
  readonly selfDispatch?: true;
  /** What a `selfDispatch` namespace emits, so Help can show hook authors the names, args and facts. */
  readonly operations?: readonly PoOperationDeclaration[];
  /** Builds the members for one run. Enforce session ownership here. */
  bind(run: PoCodemodeRun): Record<string, unknown>;
}

/** One member a code-mode namespace declares, read from its TypeScript declarations by the registry. */
export interface PoCodemodeMember {
  /** Path below the namespace, such as `check` or `messages.send`; quoted keys keep their text. */
  readonly path: string;
  /** First line of the member's doc comment, or empty. */
  readonly summary: string;
  /** The member's declaration with whitespace collapsed. */
  readonly signature: string;
  /** A method or function-typed property, rather than a value or nested object. */
  readonly callable: boolean;
}

/** A detached view of one active namespace, for readers such as Brain that must not hold live bindings. */
export interface PoCodemodeEntry {
  /** Native operations this namespace can replace for bounded children. */
  readonly childTools?: readonly string[];
  readonly source: string;
  readonly name: string;
  readonly summary: string;
  readonly declarations: string;
  /** Resolved: the explicit guide or the conventional default. */
  readonly guide: string;
  readonly equivalentService?: string;
  readonly portable: boolean;
  readonly usesServices?: readonly string[];
  readonly when?: PoHeadlessCondition;
  readonly access?: PoCodemodeNamespaceAccess;
  /** Members the registry read from `declarations`, so readers need no parser of their own. */
  readonly members?: readonly PoCodemodeMember[];
}

export interface PoCodemodeRegistration {
  dispose(): void;
}

/** A folder of reusable `<name>.ts` scripts a domain contributes, importable as `<domain>/<name>`. */
export interface PoCodemodeScriptSource {
  readonly domain: string;
  /** Absolute path of the folder, such as `plugins/<domain>/codemode`. */
  readonly directory: string;
  /**
   * A folder that belongs to the session rather than a domain, such as the selected profile's own scripts.
   * Local callers see it whatever domains are selected; remote callers can neither list it nor import any
   * file inside it.
   */
  readonly localOnly?: boolean;
  /** A local-only subtree with no entries of its own. Local imports need a separate local-only folder registration. */
  readonly boundaryOnly?: true;
}

/** The session's code-mode registry. Contributors register; `discover` and `exec` read. */
export interface PoCodemodeService {
  register(source: string, namespace: PoCodemodeNamespace): PoCodemodeRegistration;
  list(): readonly PoCodemodeNamespace[];
  sourceOf?(namespace: PoCodemodeNamespace): string | undefined;
  /**
   * Whether a bound namespace (and optionally one member path) may still run: still registered, source active,
   * `when` matched, and, with `boundGeneration`, not re-activated since it was bound.
   */
  isActive?(namespace: PoCodemodeNamespace, memberPath?: string, boundGeneration?: number): boolean;
  /** The namespace's current activation generation; bumps on every inactive to active transition. */
  generationOf?(namespace: PoCodemodeNamespace): number | undefined;
  /** Detached copies of `list()` with their source and resolved guide. */
  /** Detached copies of `list()` with their source, resolved guide and declared members. */
  entries?(): readonly PoCodemodeEntry[];
  /** Members declared by one namespace, read by the registry from its `declarations`. */
  membersOf?(source: Pick<PoCodemodeEntry, 'name' | 'declarations'>): readonly PoCodemodeMember[];
  registerScripts(source: string, entry: PoCodemodeScriptSource): PoCodemodeRegistration;
  /** Script folders in registration order; consumers keep only the session's active domains and local-only folders. */
  listScripts(): readonly PoCodemodeScriptSource[];
  /** Operations the code-mode host emits outside namespaces, such as imported `fs` writes. */
  operations?(): readonly PoOperationDeclaration[];
  /** Notifies when the registered set changes; returns an unsubscribe. */
  subscribe(listener: () => void): () => void;
}

/** Session-scope contract: po-codemode provides it, contributors inject it. */
export const PO_CODEMODE_CONTRACT = defineServiceContract<PoCodemodeService>()(PO_CODEMODE_SERVICE, {
  scope: 'session',
  description: 'Register typed code-mode namespaces and reusable scripts for this session.',
});

export interface PoCodemodeFilesService {
  register(source: string, tool: PoHeadlessTool, promptGuideline?: string): PoCodemodeRegistration;
}

export const PO_CODEMODE_FILES_CONTRACT = defineServiceContract<PoCodemodeFilesService>()(PO_CODEMODE_FILES_SERVICE, {
  scope: 'session',
  description: 'Contribute a session file tool to files in code mode.',
});
