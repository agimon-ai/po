import type { PoLive } from '@agimon-ai/po-contract';
import type { Context } from '@agimon-ai/po-contract/context';

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type ThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export type SessionPhase = 'idle' | 'turn' | 'compaction' | 'retry';

/** Native execution ownership plus Po's durable pending-input policy. */
export interface SessionLifecycle {
  revision: number;
  /** A slow post-response hook. It has no steerable operation. */
  settlementHook?: string;
  operation: { id: string; kind: 'run' | 'compaction' | 'navigation'; status: 'open' | 'aborting' } | null;
  paused: boolean;
  holdReason?: 'switch_failed' | 'switch_pending' | 'stopped' | 'paused';
  heldMessageCount?: number;
  queue: Array<{
    id: string;
    text: string;
    images?: ImageContentPart[];
    delivery: 'steer' | 'followUp' | 'nextRun';
    scheduling: 'automatic' | 'held';
    disposition: 'pending' | 'handoff';
    displayedRevisions?: Record<string, number>;
    settingsMismatch?: boolean;
  }>;
  /** Steers the agent has not placed yet, keyed by submission id; omitted when none wait. */
  steers?: SessionPendingSteer[];
}

/** A steer in the inbox: shown as the person's message until its journal entry, tagged with this id, lands. */
export interface SessionPendingSteer {
  id: string;
  text: string;
  images?: ImageContentPart[];
  sender?: { kind: 'human'; id?: string; name: string };
}

export interface ModelRef {
  provider: string;
  id: string;
  /** Display name from the provider catalog, when it has one. */
  name?: string;
  /** Whether the model supports thinking levels. */
  reasoning?: boolean;
}

export interface TextContentPart {
  type: 'text';
  text: string;
}

export interface ImageContentPart {
  type: 'image';
  data: string;
  mimeType: string;
}

export interface ThinkingContentPart {
  type: 'thinking';
  thinking: string;
  redacted?: true;
}

export interface ToolCallContentPart {
  type: 'toolCall';
  toolCallId: string;
  toolName: string;
  input: JsonValue;
}

export interface UserTranscriptItem {
  id: string;
  role: 'user';
  content: Array<TextContentPart | ImageContentPart>;
  timestamp: number;
}

export interface AssistantTranscriptItem {
  id: string;
  role: 'assistant';
  content: Array<TextContentPart | ThinkingContentPart | ToolCallContentPart>;
  model: ModelRef;
  status: 'streaming' | 'complete' | 'aborted' | 'error';
  stopReason?: 'stop' | 'length' | 'toolUse' | 'aborted' | 'error';
  errorMessage?: string;
  timestamp: number;
}

export interface ToolTranscriptItem {
  id: string;
  role: 'tool';
  toolCallId: string;
  toolName: string;
  input: JsonValue;
  content: Array<TextContentPart | ImageContentPart>;
  details?: JsonValue;
  status: 'running' | 'complete' | 'error';
  isError: boolean;
  timestamp: number;
}

export type TranscriptItem = UserTranscriptItem | AssistantTranscriptItem | ToolTranscriptItem;

/** Session settings the server owns. Run state lives in `live` and `lifecycle`, history in transcript pages. */
export interface SessionSnapshot {
  fastMode: boolean;
  locked: boolean;
  /** Authoritative execution and queue state, independent of transcript replay. */
  lifecycle?: SessionLifecycle;
}

export interface ProtocolEvent {
  sequence: number;
  frame: { type: string; [key: string]: JsonValue };
}

export interface SessionPresentation {
  revision: number;
  dropped: number;
  /** A branch replacement invalidates earlier presentation state, even without ring overflow. */
  resetRevision?: number;
  events: ProtocolEvent[];
  projections: ProtocolEvent[];
}

/** A tool that is still running, with the output it has streamed so far. */
export interface SessionLiveTool {
  toolCallId: string;
  toolName: string;
  args: JsonValue;
  partialResult?: { content: Array<TextContentPart | ImageContentPart>; details?: JsonValue };
}

/** The part of a run that is not journalled yet: one ordered value, cleared when the run settles. */
export interface SessionLive {
  phase: SessionPhase;
  /** The assistant message being streamed, in the shape Pi's `message_update` carries. */
  message?: {
    role: 'assistant';
    content: Array<TextContentPart | ThinkingContentPart>;
    model: string;
    timestamp: number;
    usage?: { cost: { total: number } };
  };
  tools: Record<string, SessionLiveTool>;
}

export interface SessionServiceState {
  snapshot: SessionSnapshot;
  presentation?: SessionPresentation;
  live?: SessionLive;
}

export interface TranscriptPageRequest {
  cursor?: string;
  direction?: 'older' | 'newer';
  limit?: number;
  threadId?: string;
  /**
   * Reads just this saved entry, with its image data. A transcript page carries images as
   * {@link TranscriptImageRef}s; a client reads one entry this way when it shows the image.
   */
  entryId?: string;
}

/**
 * An image a transcript sends to clients by reference: the saved entry still holds the bytes, and the
 * model still reads them from it. `part` is the block's index in that entry's message content; an image
 * elsewhere in the message, such as an exec call's result in its details, is named by its `path` instead.
 */
export interface TranscriptImageRef {
  type: 'image';
  mimeType: string;
  ref: { entryId: string; part: number } | { entryId: string; path: (string | number)[] };
}

/** The query string form of a transcript request, for the HTTP readers of saved and container transcripts. */
export function transcriptPageQuery(
  request: TranscriptPageRequest & { format?: 'grouped-v1' | 'items-v1'; items?: number },
): string {
  const params = new URLSearchParams();
  if (request.cursor !== undefined) params.set('cursor', request.cursor);
  if (request.direction !== undefined) params.set('direction', request.direction);
  if (request.limit !== undefined) params.set('limit', String(request.limit));
  if (request.entryId !== undefined) params.set('entry', request.entryId);
  if (request.items !== undefined) params.set('items', String(request.items));
  if (request.format !== undefined) params.set('format', request.format);
  const query = params.toString();
  return query === '' ? '' : `?${query}`;
}

export interface TranscriptPage {
  entries: JsonValue[];
  startCursor: string | null;
  endCursor: string | null;
  olderCursor: string | null;
  newerCursor: string | null;
  generation: number;
  revision: number;
  /** Profile and other context preceding this page. */
  context: JsonValue[];
}

export type GroupedTranscriptPageRequest = Pick<TranscriptPageRequest, 'cursor' | 'direction' | 'limit'>;

/** One tool call of an activity run, paired by `toolCallId`. A side outside the loaded records is omitted. */
export interface GroupedToolCallLink {
  toolCallId: string;
  callEntryId?: string;
  resultEntryId?: string;
}

/**
 * A standalone record, or one run of tool activity. `records` holds each saved record once, oldest first.
 * A run too large for one page arrives in fragments; `continuesOlder`/`continuesNewer` mark the open seams.
 */
export type GroupedTranscriptItem =
  | { kind: 'entry'; entry: JsonValue }
  | {
      kind: 'activity';
      id: string;
      records: JsonValue[];
      calls: GroupedToolCallLink[];
      continuesOlder: boolean;
      continuesNewer: boolean;
    };

export type GroupedTranscriptPage = Omit<TranscriptPage, 'entries'> & { items: GroupedTranscriptItem[] };

export interface TranscriptItemsRequest {
  cursor?: string;
  direction?: 'older' | 'newer';
  /** Top-level items to collect, 1 to 50. */
  items?: number;
}

/** One tool call of a history run. `ordinal` is its 0-based place in the run, set only when the run start was scanned. */
export interface HistoryToolCallLink extends GroupedToolCallLink {
  ordinal?: number;
}

/**
 * A standalone record, or one run of tool activity. A run too large to inline keeps `head` (its first
 * record), a `gap` naming the omitted middle by signed `groupCursor`, and the newest tail in `records`.
 */
export type HistoryItem =
  | { kind: 'entry'; entry: JsonValue }
  | {
      kind: 'activity';
      id: string;
      head?: JsonValue[];
      gap?: { groupCursor: string; omittedCalls: number };
      records: JsonValue[];
      calls: HistoryToolCallLink[];
      ordinalBase: 'start' | 'unknown';
      totals?: { calls: number; failed: number; names: string[]; complete: boolean };
    };

export type TranscriptItemsPage = Omit<TranscriptPage, 'entries'> & {
  items: HistoryItem[];
  /** The owning prompt and what precedes the run, when the main scan could not reach it. Never inside `items`. */
  turnHead?: HistoryItem[];
  turnHeadMissing?: boolean;
  turnAligned: boolean;
};

export interface ActivityRunRequest {
  groupCursor: string;
  direction?: 'older' | 'newer';
  limit?: number;
}

export interface ActivityRunPage {
  records: JsonValue[];
  calls: HistoryToolCallLink[];
  olderCursor: string | null;
  newerCursor: string | null;
}

export interface SessionMessageArgs {
  displayedRevisions?: Record<string, number>;
  text: string;
  images?: ImageContentPart[];
  /** The sending device's IANA zone. The host keeps it as the person's zone unless their profile names one. */
  timeZone?: string;
  /** The language the person reads Po in, as a BCP 47 tag. The host asks the agent to reply in it. */
  locale?: string;
  /** `light` or `dark`: the scheme the person sees on the sending device. Any other value is dropped. */
  colorScheme?: string;
}

export interface PromptArgs extends SessionMessageArgs {
  requestId?: string;
  /** Interactive clients acknowledge preflight without owning the supervised turn's lifetime. */
  waitFor?: 'accepted' | 'settled';
}
export type SteerArgs = SessionMessageArgs;
export type FollowUpArgs = SessionMessageArgs;
export interface QueuedItemArgs {
  id: string;
}
export interface PromoteQueuedArgs extends QueuedItemArgs {
  displayedRevisions?: Record<string, number>;
  operationId?: string;
}

export interface ClearQueueResult {
  steering: string[];
  followUp: string[];
}

export interface RewindArgs {
  itemId: string;
  summarize?: boolean;
  customInstructions?: string;
  replaceInstructions?: boolean;
  label?: string;
}

export interface SessionUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
}

export interface RewindSummaryEntry {
  id: string;
  parentId: string | null;
  timestamp: string;
  fromId: string;
  summary: string;
  details?: JsonValue;
  usage?: SessionUsage;
  fromHook?: boolean;
}

export interface RewindResult {
  editorText?: string;
  cancelled: boolean;
  aborted?: boolean;
  summaryEntry?: RewindSummaryEntry;
}

export type ExtensionUiResponse =
  | { id: string; value: string }
  | { id: string; confirmed: boolean }
  | { id: string; cancelled: true };

export interface SessionStateInfo {
  model?: ModelRef;
  thinkingLevel: ThinkingLevel;
  fastMode: boolean;
  agentLocked?: boolean;
  isStreaming: boolean;
  isCompacting: boolean;
  steeringMode: 'all' | 'one-at-a-time';
  followUpMode: 'all' | 'one-at-a-time';
  sessionId: string;
  sessionName?: string;
  autoCompactionEnabled: boolean;
  messageCount: number;
  pendingMessageCount: number;
  operationId?: string;
  executionStatus?: 'open' | 'aborting';
  queuePaused?: boolean;
  queueRevision?: number;
}

export interface SessionCostBreakdown {
  own: number;
  agents: number;
  total: number;
}

export interface SessionStats {
  sessionId: string;
  totalMessages: number;
  tokens: SessionUsage;
  cost: number;
  /** Durable spend split; total includes in-harness subagents and survives restarts. */
  costBreakdown?: SessionCostBreakdown;
  contextUsage?: {
    tokens: number | null;
    contextWindow: number;
    percent: number | null;
  };
}

export interface SessionCommandSourceInfo {
  path: string;
  source: string;
  scope: 'user' | 'project' | 'temporary';
  origin: 'package' | 'top-level';
  baseDir?: string;
}

export interface SessionCommand {
  name: string;
  description?: string;
  source: 'extension' | 'prompt' | 'skill';
  sourceInfo?: SessionCommandSourceInfo;
}

export type CompactWaitMode = 'accepted' | 'completed';

export interface CompactArgs {
  customInstructions?: string;
  clear?: boolean;
  waitFor?: CompactWaitMode;
  commandId?: string;
}

export type CompactAcceptedResult =
  | { status: 'accepted'; taskId: string }
  | { status: 'noop'; reason: 'nothing_to_compact' };

export interface SessionService {
  readonly state: PoLive<SessionServiceState>;
  readTranscriptPage(args: TranscriptPageRequest, context: Context): Promise<TranscriptPage>;
  prompt(text: string, context: Context): Promise<void>;
  prompt(args: PromptArgs, context: Context): Promise<void>;
  steer(text: string, context: Context): Promise<void>;
  steer(args: SteerArgs, context: Context): Promise<void>;
  abort(context: Context): Promise<void>;
  abortOperation(args: { operationId: string }, context: Context): Promise<void>;
  setModel(model: ModelRef, context: Context): Promise<void>;
  setThinking(thinkingLevel: ThinkingLevel, context: Context): Promise<void>;
  setFastMode(enabled: boolean, context: Context): Promise<void>;
  setAgentLock(locked: boolean, context: Context): Promise<void>;
  followUp(args: FollowUpArgs, context: Context): Promise<void>;
  enqueueAutomatic(args: FollowUpArgs, context: Context): Promise<{ id: string }>;
  removeQueued(
    args: QueuedItemArgs,
    context: Context,
  ): Promise<'removed' | 'in_flight' | 'already_consumed' | 'not_found'>;
  promoteQueued(
    args: PromoteQueuedArgs,
    context: Context,
  ): Promise<'promoted' | 'in_flight' | 'target_changed' | 'not_found'>;
  resumeQueue(context: Context): Promise<void>;
  clearQueue(context: Context): Promise<ClearQueueResult>;
  rewind(args: RewindArgs, context: Context): Promise<RewindResult>;
  extensionUiResponse(response: ExtensionUiResponse, context: Context): Promise<void>;
  getState(context: Context): Promise<SessionStateInfo>;
  getSessionStats(context: Context): Promise<SessionStats>;
  getCommands(context: Context): Promise<SessionCommand[]>;
  getAvailableModels(context: Context): Promise<ModelRef[]>;
  getAvailableThinkingLevels(context: Context): Promise<ThinkingLevel[]>;
  /** `clear` drops the context without a summary; the transcript stays. */
  compact(args: CompactArgs, context: Context): Promise<JsonValue>;
  setName(name: string, context: Context): Promise<void>;
  setGroups(groups: string[], context: Context): Promise<void>;
}

/** Presentation frame a session emits after its groups change: `{ type, groups: string[] }`. */
export const SESSION_GROUPS_CHANGED_FRAME = 'session_groups_changed';
export const SESSION_ASSISTANT_CHANGED_FRAME = 'session_bot_changed';
export const MAX_SESSION_GROUPS = 8;
export const MAX_SESSION_GROUP_LENGTH = 32;

/** Canonicalizes a session group name with Unicode NFC and surrounding whitespace trimmed. */
export const normalizeSessionGroupName = (name: string): string => name.normalize('NFC').trim();

/**
 * Normalizes (NFC + trim), drops blanks, and deduplicates group names (case-sensitive, first spelling wins).
 * Throws when the input is not a string list or breaks a limit, so callers never store a guess.
 */
export function normalizeSessionGroups(groups: unknown): string[] {
  if (!Array.isArray(groups) || groups.some((group) => typeof group !== 'string'))
    throw new Error('Session groups must be a list of names.');
  const names = [...new Set((groups as string[]).map(normalizeSessionGroupName).filter((group) => group !== ''))];
  if (names.length > MAX_SESSION_GROUPS)
    throw new Error(`A session can belong to at most ${MAX_SESSION_GROUPS} groups.`);
  const long = names.find((group) => group.length > MAX_SESSION_GROUP_LENGTH);
  if (long !== undefined)
    throw new Error(`Group name '${long}' is longer than ${MAX_SESSION_GROUP_LENGTH} characters.`);
  return names;
}
