import type {
  PoChildSessionConfig,
  PoChildSessionInput,
  PoChildSessionPluginSelection,
  PoChildSessionToolResult,
  PoChildSessionUsage,
  PoReportedChildRun,
  PoStoredChildRun,
} from '@agimon-ai/po-core/childSession';
import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import type {
  JsonValue,
  SessionServiceState,
  TranscriptPage,
  TranscriptPageRequest,
} from '@agimon-ai/po-core/sessionProtocol';

/** What a declarative member may mutate, as po-core's child execution context names it. */
export type PoCodemodeEffect = Parameters<NonNullable<PoHeadlessExecutionContext['childAllowsEffect']>>[0];

/** A tool whose body stays with the parent, such as Team's intercom, which is bound to the parent's runtime. */
export interface RemoteChildToolDeclaration {
  readonly name: string;
  readonly description: string;
  /** JSON Schema of the arguments. */
  readonly parameters: JsonValue;
}

/** What a child needs to run one subagent. Data only, so it crosses any transport. */
export interface RemoteChildInit {
  readonly runId: string;
  readonly parentSessionId: string;
  readonly agent: string;
  readonly cwd: string;
  readonly model?: { readonly provider: string; readonly id: string };
  readonly thinking?: string;
  readonly preset?: string;
  readonly mode?: string;
  readonly plugins?: PoChildSessionPluginSelection;
  readonly profile?: string;
  readonly systemPrompt?: string;
  readonly systemPromptMode?: 'append' | 'replace';
  /** The tool policy: the only tools the child may see or call, its own and the parent's. */
  readonly allowedTools: readonly string[];
  readonly codeModeOperations?: readonly string[];
  /** Declarative portable members (`ns` / `ns.member`) the parent offered. Older snapshots omit it: none. */
  readonly codeModeMembers?: readonly string[];
  /** Effects granted to declarative members. Absent: read members only. */
  readonly effects?: readonly PoCodemodeEffect[];
  readonly parentTools: readonly RemoteChildToolDeclaration[];
  /** The parent holds the run open after each turn while intercom may start another. */
  readonly intercom: boolean;
  /** A fork's starting context: the parent's messages as JSON, without the call that started this run. */
  readonly history?: readonly JsonValue[];
}

export type RemoteChildEvent =
  | { readonly type: 'usage'; readonly usage: PoChildSessionUsage }
  | { readonly type: 'config'; readonly config: PoChildSessionConfig }
  | { readonly type: 'tool_start'; readonly toolCallId: string }
  /** The child session's live state, for a thread view of the run. */
  | { readonly type: 'state'; readonly state: SessionServiceState };

/** The parent's side of one run, called by the child. */
export interface RemoteChildParentLink {
  allowsOperation?(name: string): Promise<boolean>;
  /** Live parent check for one declarative member (`ns.member`): its registry, member access and effects now. */
  allowsMember?(fullName: string): Promise<boolean>;
  executeTool(
    name: string,
    toolCallId: string,
    params: JsonValue,
    update: (result: PoChildSessionToolResult) => void,
  ): Promise<PoChildSessionToolResult>;
  hold(): Promise<boolean>;
  event(event: RemoteChildEvent): Promise<void>;
}

/** The child's side of one run, called by the parent. */
export interface RemoteChild {
  prompt(input: PoChildSessionInput): Promise<string | undefined>;
  steer(input: PoChildSessionInput, delivery: 'steer' | 'followUp'): Promise<void>;
  abort(): Promise<void>;
  readTranscriptPage(request: Omit<TranscriptPageRequest, 'threadId'>): Promise<TranscriptPage>;
  /** Ends the run's link to its parent. The child's session and transcript stay until it expires. */
  release(): Promise<void>;
}

/** One run as the parent stores it. */
export interface RemoteChildRecord {
  readonly request: PoStoredChildRun['request'];
  readonly startedAt?: number;
  /** Set once the run's completion reached its launcher, with how it ended. */
  readonly reported?: {
    readonly state?: PoReportedChildRun['state'];
    readonly message?: string;
    readonly endedAt?: number;
  };
}

/** How a host reaches its children and keeps their records in its own storage. */
export interface RemoteChildConnector {
  start(init: RemoteChildInit, link: RemoteChildParentLink, signal?: AbortSignal): Promise<RemoteChild>;
  /** A started run's child, for transcripts and stops. It never starts one. */
  attach(runId: string): RemoteChild;
  readonly store: {
    list(): Promise<readonly RemoteChildRecord[]>;
    save(record: RemoteChildRecord): Promise<void>;
  };
}
