import type { PoLive } from '@agimon-ai/po-contract';

import type { PoCodemodeEffect } from '../../../schemas/codemode';
import { defineServiceContract } from '../../../schemas/serverScope';
import type { JsonValue } from '../../../schemas/sessionProtocol';
import type { SessionServiceState, TranscriptPage, TranscriptPageRequest } from '../../../schemas/sessionProtocol';
import type { DirectHarnessRuntimeOptions } from '../../../types/server/directHarnessRuntime';
import type { PoChildSessionInput, PoChildSessionSender } from './childSessionInput';

/** One child run's transcript for a thread view: live state while it runs, pages for the session's lifetime. */
export interface PoChildThread {
  readonly state?: PoLive<SessionServiceState>;
  readTranscriptPage(request: Omit<TranscriptPageRequest, 'threadId'>, signal?: AbortSignal): Promise<TranscriptPage>;
}

export const PO_CHILD_SESSION_HOOKS_SERVICE = 'po/child-session-hooks';

export interface PoChildSessionHookScope {
  readonly request: PoChildSessionRequest;
  sessionId(): string | undefined;
  readonly signal: AbortSignal;
  sendMessage(text: string, delivery: 'steer' | 'followUp'): Promise<void>;
  appendCustomEntry(type: string, data: JsonValue): Promise<void>;
}

export interface PoChildSessionHookBinding {
  readonly beforeTool: NonNullable<DirectHarnessRuntimeOptions['beforeTool']>;
  readonly afterTool: NonNullable<DirectHarnessRuntimeOptions['afterTool']>;
  dispose(): Promise<void>;
}

export interface PoChildSessionHooks {
  bind(scope: PoChildSessionHookScope): PoChildSessionHookBinding;
}

/**
 * Additional child hooks from any package. `po/child-session-hooks` admits one provider, so
 * observers register here instead; they run after that provider and see its patched result.
 */
export const PO_CHILD_SESSION_HOOK_REGISTRY_SERVICE = 'po/child-session-hook-registry';

export interface PoChildSessionHookRegistry {
  register(hooks: PoChildSessionHooks): { dispose(): void };
  list(): readonly PoChildSessionHooks[];
}

/** Optional display names for in-process child runs, keyed by run id. Absent without a team layer. */
export const PO_CHILD_SESSION_LABELS_SERVICE = 'po/child-session-labels';

export interface PoChildSessionLabels {
  labelFor(runId: string): string | undefined;
}

export const PO_CHILD_SESSION_SERVICE = 'po/child-session';
/** Optional session-owned MCP dispatcher. Children borrow it without owning its connections. */
export const PO_CHILD_SESSION_MCP_TOOL_SERVICE = 'po/child-session-mcp-tool';

export type PoChildSessionState = 'starting' | 'running' | 'completed' | 'failed' | 'stopped';

export interface PoChildSessionFreshSource {
  readonly kind: 'fresh';
}

/** Start from the parent's own history through `entryId`, or through its newest entry when omitted. */
export interface PoChildSessionForkSource {
  readonly kind: 'fork';
  readonly entryId?: string;
}

/** Continue a finished run's own saved conversation under its run ID; the request's `task` is its next input. */
export interface PoChildSessionResumeSource {
  readonly kind: 'resume';
}

export type PoChildSessionSource = PoChildSessionFreshSource | PoChildSessionForkSource | PoChildSessionResumeSource;

export interface PoChildSessionScope {
  readonly rootSessionId: string;
  readonly scopeKey: string;
}

/** Capability data is intentionally host-neutral; the owning runtime validates its fields. */
export interface PoChildSessionCapabilityCeiling {
  readonly allowedTools?: readonly string[];
  readonly requiredTools?: readonly string[];
  readonly allowMcpTools?: boolean;
  readonly allowedExternalProfiles?: readonly string[];
  readonly denyExtensions?: boolean;
  /** Optional effect ceiling for the child's tools and code-mode members. */
  readonly effects?: readonly PoCodemodeEffect[];
  /** Optional namespace-to-member allowlist for bounded callers such as read-only ephemeral forks. */
  readonly allowedMembers?: Readonly<Record<string, readonly string[]>>;
}

export type { PoChildSessionInput, PoChildSessionSender } from './childSessionInput';
/** Custom message type of an attributed child input; its details carry `{ sender }`. */
export const PO_CHILD_INPUT_CUSTOM_TYPE = 'po-input';
export interface PoChildSessionPluginSelection {
  readonly add?: readonly string[];
  readonly remove?: readonly string[];
}

export interface PoChildSessionRequest {
  readonly runId: string;
  readonly parentSessionId: string;
  readonly scope: PoChildSessionScope;
  readonly source: PoChildSessionSource;
  readonly agent: string;
  readonly task: string;
  /** Who gave the task. Absent when the launcher did not record it. */
  readonly sender?: PoChildSessionSender;
  readonly cwd: string;
  readonly model?: string;
  readonly thinking?: string;
  readonly preset?: string;
  readonly mode?: string;
  readonly plugins?: PoChildSessionPluginSelection;
  readonly profile?: string;
  readonly systemPrompt?: string;
  readonly systemPromptMode?: 'append' | 'replace';
  readonly extensions?: readonly string[];
  readonly subagentOnlyExtensions?: readonly string[];
  readonly tools?: readonly string[];
  readonly excludeTools?: readonly string[];
  /** Keep the bounded presentation mandatory across detach and resume. */
  readonly requireCodeMode?: boolean;
  /** Operations that must not revert to direct tools when a child reconnects. */
  readonly codeModeOperations?: readonly string[];
  readonly skills?: readonly string[];
  readonly mcpDirectTools?: readonly string[];
  readonly capabilityCeiling?: PoChildSessionCapabilityCeiling;
  readonly intercom?: PoChildSessionIntercom;
  readonly environment: Readonly<Record<string, string | undefined>>;
  /** Data the launcher keeps beside the run, such as its own identity for it; returned by `stored()`. */
  readonly meta?: { readonly [key: string]: JsonValue };
}

/** A run this session stored and has not reported: its request without the live parts. */
export interface PoStoredChildRun {
  readonly request: Omit<PoChildSessionRequest, 'intercom' | 'environment' | 'source'>;
  /** Its task input already has its answer or ended, so restoring it finishes at once. */
  readonly settled: boolean;
}

/** A run whose completion reached its launcher, as stored; absent fields were not recorded. */
export interface PoReportedChildRun {
  readonly agent?: string;
  readonly task?: string;
  readonly state?: 'completed' | 'failed' | 'stopped';
  /** The launcher data stored with the run, reduced to its purpose after request cleanup. */
  readonly meta?: PoChildSessionRequest['meta'];
}

/** A reported run as a reopened session lists it again: what was asked and how it ended. */
export interface PoFinishedChildRun {
  readonly request: PoStoredChildRun['request'];
  readonly state?: PoReportedChildRun['state'];
  /** Its final answer or failure, clipped. */
  readonly summary?: string;
  readonly startedAt?: number;
  readonly endedAt?: number;
}

export interface PoChildSessionUsage {
  readonly rowId: string;
  readonly cost: number;
  readonly tokens?: number;
}

/** Model and thinking effort as the runtime holds them, never as requested. */
export interface PoChildSessionConfig {
  /** `provider/model`. */
  readonly model?: string;
  readonly thinking?: string;
}

export interface PoChildSessionEvent {
  readonly runId: string;
  readonly state: PoChildSessionState;
  readonly timestamp: number;
  readonly message?: string;
  readonly cost?: number;
  /** Observed by the runtime; absent until it reports them. */
  readonly model?: string;
  readonly thinking?: string;
  readonly tokens?: number;
  readonly toolCount?: number;
}

export interface PoChildSessionToolResult {
  readonly content: readonly (
    | { readonly type: 'text'; readonly text: string }
    | { readonly type: 'image'; readonly data: string; readonly mimeType: string }
  )[];
  readonly details?: unknown;
  readonly isError?: boolean;
}

export interface PoChildSessionTool {
  readonly name: string;
  readonly description: string;
  readonly parameters: unknown;
  execute(
    operationId: string,
    params: unknown,
    signal?: AbortSignal,
    onUpdate?: (result: PoChildSessionToolResult) => void,
  ): Promise<PoChildSessionToolResult>;
}

/** Borrowed active parent declarations. Children never own the catalog's connections. */
export interface PoChildSessionMcpCatalog {
  snapshot(): readonly PoChildSessionTool[];
  resolveSelectors(selectors: readonly string[]): readonly string[];
  subscribe(listener: () => void): () => void;
}

/** The private dispatcher remains available to compatibility consumers. */
export interface PoChildSessionMcpTool extends PoChildSessionTool {
  readonly catalog?: PoChildSessionMcpCatalog;
}

/** Direct in-process Team intercom supplied by an owning extension. */
export interface PoChildSessionIntercom {
  bindRuntime(runtime: PoChildSessionRuntime): PoChildSessionTool;
  dispose?(): void;
  /**
   * Called after each child turn settles. Resolves true when intercom activity may have started
   * another turn (the caller waits for idle and asks again), false when the run may finish.
   */
  hold?(): Promise<boolean>;
}

/** Host runtime owned by the direct headless adapter. */
export interface PoChildSessionRuntime {
  readonly sessionId: string;
  prompt(task: PoChildSessionInput): Promise<string | void>;
  steer(message: PoChildSessionInput): Promise<void>;
  followUp?(message: PoChildSessionInput, options?: { peerQueued?: boolean }): Promise<void>;
  abort(): Promise<void>;
  onUsage?(listener: (usage: PoChildSessionUsage) => void): () => void;
  /** Reports the current configuration once, then each change. */
  onConfig?(listener: (config: PoChildSessionConfig) => void): () => void;
  /** One call per tool execution started. */
  onToolStart?(listener: (toolCallId: string) => void): () => void;
  /** Reads only this runtime's own conversation. The callback may remain valid after runtime disposal. */
  readTranscriptPage?(request: Omit<TranscriptPageRequest, 'threadId'>, signal?: AbortSignal): Promise<TranscriptPage>;
  dispose(): Promise<void>;
}

export type PoChildSessionRuntimeFactory = (
  request: PoChildSessionRequest,
  signal?: AbortSignal,
) => Promise<PoChildSessionRuntime>;

export interface PoChildSessionHandle {
  readonly runId: string;
  state(): PoChildSessionState;
  subscribe(listener: (event: PoChildSessionEvent) => void): () => void;
  steer(message: PoChildSessionInput, signal?: AbortSignal): Promise<void>;
  stop(reason?: string): Promise<void>;
  dispose(): Promise<void>;
}

export interface PoChildSessionService {
  /** The signal cancels startup only. Once admitted, stop the run through its handle. */
  start(request: PoChildSessionRequest, signal?: AbortSignal): Promise<PoChildSessionHandle>;
  get(runId: string): PoChildSessionHandle | undefined;
  /** Resolves an owned run ID inside this session service. Callers never provide journal paths. */
  readTranscriptPage?(
    runId: string,
    request: Omit<TranscriptPageRequest, 'threadId'>,
    signal?: AbortSignal,
  ): Promise<TranscriptPage>;
  /** Runs this session started and has not reported; each child resumes with the session once restored. */
  stored?(): Promise<readonly PoStoredChildRun[]>;
  /** Re-attaches a stored run, giving it the launcher's live intercom. */
  restore?(runId: string, live?: { readonly intercom?: PoChildSessionIntercom }): Promise<PoChildSessionHandle>;
  /**
   * Gives a finished run its next input on its own saved conversation, so it continues with everything it already
   * did. `meta` replaces the launcher data stored with the run. Rejects a run that is still active or no longer kept.
   */
  resume?(
    runId: string,
    input: PoChildSessionInput,
    live?: { readonly intercom?: PoChildSessionIntercom; readonly meta?: { readonly [key: string]: JsonValue } },
  ): Promise<PoChildSessionHandle>;
  /** Withdraws an orphaned stored run before the host resumes durable work, then reports it. */
  abandon?(runId: string): Promise<void>;
  /** Records that a run's completion reached its launcher, so a restart never reports it again. */
  markReported?(runId: string): Promise<void>;
  /** A reported run's stored outcome, so its status outlives memory and restarts; undefined when unreported. */
  reported?(runId: string): Promise<PoReportedChildRun | undefined>;
  /** The newest reported runs, oldest first, where a host keeps them: a session rebuilt from storage lists them. */
  finished?(): Promise<readonly PoFinishedChildRun[]>;
  close(): Promise<void>;
}

/** Lazy provider lets Pi and headless composition bind the host-owned service later. */
export interface PoChildSessionServiceProvider {
  get(): PoChildSessionService | undefined;
}

export const PO_CHILD_SESSION_CONTRACT = defineServiceContract<PoChildSessionService>()(PO_CHILD_SESSION_SERVICE, {
  scope: 'session',
  description: 'Start, steer and stop child sessions of this session.',
});

export const PO_CHILD_SESSION_HOOKS_CONTRACT = defineServiceContract<PoChildSessionHooks>()(
  PO_CHILD_SESSION_HOOKS_SERVICE,
  {
    scope: 'session',
    description: 'Hooks a child session runs on behalf of its parent.',
  },
);

export const PO_CHILD_SESSION_HOOK_REGISTRY_CONTRACT = defineServiceContract<PoChildSessionHookRegistry>()(
  PO_CHILD_SESSION_HOOK_REGISTRY_SERVICE,
  {
    scope: 'session',
    description: 'Register the hooks child sessions of this session run.',
  },
);

export const PO_CHILD_SESSION_LABELS_CONTRACT = defineServiceContract<PoChildSessionLabels>()(
  PO_CHILD_SESSION_LABELS_SERVICE,
  {
    scope: 'session',
    description: 'Labels this session gives its child sessions.',
  },
);

export const PO_CHILD_SESSION_MCP_TOOL_CONTRACT = defineServiceContract<PoChildSessionMcpTool>()(
  PO_CHILD_SESSION_MCP_TOOL_SERVICE,
  {
    scope: 'session',
    description: 'The MCP tool a child session uses to reach its parent.',
  },
);
