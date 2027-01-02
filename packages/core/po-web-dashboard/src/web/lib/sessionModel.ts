import type { SessionSwitchStatus } from '@agimon-ai/po-core/headless';
import type { SessionLifecycle, TranscriptImageRef } from '@agimon-ai/po-core/sessionProtocol';
import { parsePoApprovalPrompt, type PoApprovalPrompt, type ToolResultView } from '@agimon-ai/po-core/web';
import { inlineProfileIcon } from '@agimon-ai/po-web-components/text';

import {
  AGENT_MODEL_ENTRY_TYPE,
  CONTEXT_ENTRY_TYPE,
  type ContextProjection,
  DIALOG_ANSWERED_TYPE,
  MODE_ENTRY_TYPE,
  type ModeProjection,
  PROFILE_IDENTITY_ENTRY_TYPE,
  SETTINGS_SWITCH_ENTRY_TYPE,
} from '../../types/hub';
import { parsePoNotificationEntry } from '../../types/notification';
import { hasAttachmentNotes, userMessageParts } from './attachmentNotes';
import { BUILTIN_COMMANDS } from './commands';
import type { SessionSelectionAnswer } from './sessionSelectionApi';
import { summaryValueEqual } from './sessionSummary';

export type EntryKind = 'user' | 'assistant' | 'tool' | 'notice';

export interface UserImage {
  /** Base64 bytes. Absent from an image a transcript sent by reference, until its saved entry is read. */
  data?: string;
  mimeType: string;
  /** Where the saved entry keeps the bytes of an image sent by reference. */
  ref?: TranscriptImageRef['ref'];
}

/** Who sent an input, as the host stamped it on the input's envelope. */
export interface InputSender {
  kind: 'human' | 'agent' | 'system';
  id?: string;
  name: string;
}

export interface UserEntry {
  kind: 'user';
  id: string;
  text: string;
  images?: UserImage[];
  /** Present only when the host recorded who sent it; a typed prompt here has none. */
  sender?: InputSender;
  /** A steer the server holds in its inbox; its journal entry replaces it once the agent places it. */
  pending?: true;
}

export interface AssistantEntry {
  entryRevision?: number;
  kind: 'assistant';
  id: string;
  text: string;
  thinking: string;
  streaming: boolean;
  /** Provider model, used with the message timestamp to reconcile repeated starts. */
  model?: string;
  /**
   * The persona active when this message was written.
   *
   * Stamped at creation rather than read from current state, so a profile
   * switch leaves earlier messages showing who actually wrote them. Replay
   * reproduces it because the identity entry is folded in journal order.
   */
  identity?: ProfileIdentity | null;
  /** Older journals stored a rejected prompt as an answer before resuming the turn. */
  promptOverflow?: true;
  /** The model failed this attempt. The run may still retry it; see `settleModelAttempts`. */
  attemptFailed?: true;
  /** True when the turn failed due to expired provider OAuth credentials. */
  authExpired?: true;
  /** Optional submission correlation when carried by the runtime. */
  submissionId?: string;
}

/** Display name and avatar of the persona a message was written under. */
export interface ProfileIdentity {
  profile: string;
  name?: string;
  icon?: string;
}

/** Journal-observed identity state for one transcript entry id. */
export type RecordedTranscriptIdentity =
  | { readonly kind: 'profile'; readonly identity: ProfileIdentity }
  | { readonly kind: 'default' }
  | { readonly kind: 'markerless' };

export interface ToolEntry {
  kind: 'tool';
  id: string;
  toolCallId: string;
  name: string;
  /** The call arguments as the frame carried them, for a plugin's own renderer. */
  args: Record<string, unknown>;
  argSummary: string;
  /** The newest result, partial while running; null before the tool produced any. */
  result: ToolResultView | null;
  output: string;
  isError: boolean;
  running: boolean;
}

export interface NoticeEntry {
  kind: 'notice';
  id: string;
  text: string;
  tone: 'info' | 'error';
  ref?: { readonly kind: string; readonly id: string };
  /** True when an unanswered submission failed due to expired provider OAuth credentials. */
  authExpired?: true;
  /** Submission ID associated with this notice when emitted by the runtime. */
  submissionId?: string;
}

/** A message another agent sent this session over the team intercom, named for a person to read. */
export interface IntercomEntry {
  kind: 'intercom';
  id: string;
  /** `send` is a plain message; `ask` wants an answer; `reply` and `no_reply` close an earlier ask. */
  intent: 'send' | 'ask' | 'reply' | 'no_reply';
  /** The sender's first name when it has an identity (`faris-c-6` is Faris), else its member name. */
  name: string;
  /** The seed that keeps the sender's avatar colour fixed. */
  seed: string;
  /** The agent definition behind a named sender, empty when the name already is it. */
  role: string;
  /** The peer session that sent it, when another session wrote over the network (`from.sessionId`). */
  sessionId?: string;
  /** What the sender is as the journal recorded it: `session` for a network peer, else a Team member. */
  senderRole?: string;
  /** The computer the peer runs on, when the journal named it. */
  hostName?: string;
  /** Who the message was addressed to, when the journal named someone other than this session. */
  recipientName?: string;
  /** Place among the messages one journal entry delivered together, absent for the first or only one. */
  deliveryIndex?: number;
  text: string;
}

export interface SettledEntry {
  kind: 'settled';
  id: string;
  tools: number;
  /** Canonical journal members verified by the runtime, absent in legacy history. */
  entryIds?: readonly string[];
}

export interface QueuedEntry {
  settingsMismatch?: boolean;
  displayedRevisions?: Record<string, number>;
  kind: 'queued';
  id: string;
  text: string;
  delivery?: 'steer' | 'followUp' | 'nextRun';
  scheduling?: 'automatic' | 'held';
  disposition?: 'pending' | 'handoff';
  images?: UserImage[];
}

/** A completed settings switch, read from its durable receipt and placed in history order. */
export interface SwitchEntry {
  kind: 'switch';
  id: string;
  switchId: string;
  from: SessionSwitchStatus['from'];
  to: SessionSwitchStatus['to'];
}

export type WakeInitiativeSlot = 'reminder' | 'routine' | 'self';

/** A positive proactive wake initiative projected from a custom `wake-nudge` entry. */
export interface InitiativeEntry {
  kind: 'initiative';
  id: string;
  slot: WakeInitiativeSlot;
  /** Optional plain-text, user-facing assistant initiative copy. Never raw action or reasoning. */
  thought?: string;
}

export type TimelineEntry = (
  | UserEntry
  | AssistantEntry
  | ToolEntry
  | NoticeEntry
  | IntercomEntry
  | SettledEntry
  | QueuedEntry
  | SwitchEntry
  | InitiativeEntry
) & {
  entryRevision?: number;
  timestamp?: number;
  /** Runtime-verified agent run, never inferred from transcript position. */
  turnId?: string;
  /** Canonical journal identity, retained when a local or tool card id differs. */
  sourceEntryId?: string;
  /** Other canonical records represented by this card, such as its tool result. */
  sourceEntryIds?: readonly string[];
  /** Server-assigned canonical activity group id when loaded from grouped transcript pages. */
  activityGroupId?: string;
  /** Durable journal sequence of the record that introduced this card. */
  seq?: number;
  /** 0-based place of a tool call in its activity run, set only when `ordinalBase` is `"start"`. */
  ordinal?: number;
  /** Whether the run start was read, so `ordinal` counts from it, or not, so chunks key by `seq`. */
  ordinalBase?: 'start' | 'unknown';
};

export interface SessionStats {
  cost: number;
  /** Durable subagent spend from the server; absent on servers that only publish po-team-cost. */
  agentCost?: number;
  totalTokens: number;
  contextPercent: number | null;
  contextTokens: number | null;
  contextWindow: number | null;
}

export interface AgentInfo {
  model: string;
  /** The provider Pi resolved the model under; set_model needs both halves. */
  provider: string;
  thinkingLevel: string;
  sessionId: string;
  sessionName: string;
  messageCount: number;
  isStreaming: boolean;
}

export interface CommandInfo {
  name: string;
  description: string;
  source?: string;
}

/** One model the session can switch to, as get_available_models lists it. */
export interface ModelChoice {
  provider: string;
  id: string;
  name: string;
  reasoning: boolean;
}

export type DialogMethod = 'select' | 'confirm' | 'input' | 'editor';

export interface DialogRequest {
  id: string;
  method: DialogMethod;
  title: string;
  message: string;
  options: string[];
  /** A second line per option, parallel to `options`, when the request supplies any. */
  descriptions?: string[];
  /** An image `data:` URL per option, parallel to `options`; empty where an option has none. */
  icons?: string[];
  placeholder: string;
  prefill: string;
  approval?: PoApprovalPrompt;
}

export interface EditorTextRequest {
  append?: boolean;
  id: string;
  text: string;
}

export interface SessionState {
  entries: TimelineEntry[];
  hasNewerHistory: boolean;
  /** Running tool frames kept outside the protocol-owned transcript so prompt plugins can claim their dialogs. */
  activeTools: ToolEntry[];
  /**
   * Footer status entries keyed as the publishing extension named them, raw so
   * the colour survives. A key that is absent means the package is not in this
   * composition; a key holding an empty string means it is loaded but off.
   */
  statuses: Record<string, string>;
  /** Widget keys the session has announced, the only signal some modes give. */
  widgets: string[];
  streaming: boolean;
  compacting: boolean;
  settled: boolean;
  /** Latest authoritative server execution and retained-input snapshot. */
  lifecycle: SessionLifecycle | null;
  stats: SessionStats | null;
  /**
   * Cost the assistant message now streaming has run up, on top of `stats`.
   *
   * Pi answers `get_session_stats` once per message at best, so without this
   * the cost chip sits still for the length of a turn. Zero whenever no
   * message is streaming or the provider has not reported yet.
   */
  liveCost: number;
  agent: AgentInfo | null;
  commands: CommandInfo[];
  /** Models the session offered, empty until the picker asks. */
  models: ModelChoice[];
  /** The host's pinned `provider/id` refs, listed first in the picker; empty until the picker asks or when the host does not say. */
  pinnedModels: string[];
  tierModels: string[];
  /** Thinking levels the current model accepts, empty until the picker asks. */
  settingClient?: import('./settingClient').SettingClientState;
  settingsSwitch?: SessionSwitchStatus;
  fastMode: boolean;
  /** True while the session's local agent is blocked from starting turns. */
  agentLocked: boolean;
  thinkingLevels: string[];
  dialog: DialogRequest | null;
  /** Dialog whose answer was sent and awaits the server's acknowledgement; the dialog stays open meanwhile. */
  dialogPendingId?: string;
  /** Why the last dialog answer was refused; the dialog stays open so the person can answer again. */
  dialogError?: string;
  /** Latest fire-and-forget editor replacement requested by a session extension. */
  editorTextRequest: EditorTextRequest | null;
  /** The runtime's mode catalog as last journaled, or null before it reports. */
  modes: ModeProjection | null;
  /** What the session is composed of, as last journaled, or null before it reports. */
  context: ContextProjection | null;
  /**
   * The persona most recently journaled, used to stamp assistant messages as
   * they are created. Not a projection: folding it forward in journal order is
   * what keeps a pre-switch message attributed to the persona that wrote it.
   */
  profileIdentity: ProfileIdentity | null;
  /** True once at least one `po-profile-identity` marker has been folded in journal order. */
  profileIdentityKnown?: boolean;
  /** Tool calls seen since the current run began, reported when it settles. */
  toolsThisRun: number;
  /**
   * Journal entry ids already folded into the timeline. The hub re-reads the
   * journal on every attach, so a reconnect replays entries this page already
   * has; folding by id is what keeps a restored transcript from doubling.
   */
  restoredIds: string[];
  /**
   * Prompts this page put on screen before the journal recorded them, newest
   * last. The cockpit shows your message the moment you send it, but the
   * journal is what carries every message, including the ones an extension
   * sends on your behalf. Matching a journal message against this list is what
   * lets both appear exactly once.
   */
  pendingUserEntries: { id: string; text: string; images?: UserImage[] }[];
  /**
   * Prompts an authoritative transcript already folded into the entry this page
   * rendered, newest last.
   *
   * A prompt reaches the timeline from two directions, Pi's protocol snapshot
   * and the session journal, and whichever lands first consumes the pending
   * record. Without this the second arrival has nothing to match and appends a
   * second copy of the message, which is what a reader sees when transcript
   * ownership returns to the journal mid-session.
   */
  reconciledUserEntries: { id: string; text: string; images?: UserImage[] }[];
  /** Stable local ids for optimistic prompts after Pi publishes their canonical transcript entries. */
  protocolUserEntryIds: Record<string, string>;
  /** Verified journal ownership retained even when its protocol item has not arrived yet. */
  transcriptTurnIds: Record<string, string>;
  /** First-sight journal identity state per entry id, for arrival-order-safe protocol reconciliation. */
  transcriptIdentities: Readonly<Record<string, RecordedTranscriptIdentity>>;
  nextId: number;
  /** In-flight steers from the server lifecycle, newest last, ids `steer:<submission id>`. */
  pendingSteers: readonly UserEntry[];
  /** Submission ids whose journal entry already landed, so an older lifecycle frame cannot bring them back. */
  placedSteers: readonly string[];
}

export const initialSessionState: SessionState = {
  hasNewerHistory: false,
  entries: [],
  activeTools: [],
  statuses: {},
  widgets: [],
  streaming: false,
  compacting: false,
  settled: false,
  lifecycle: null,
  stats: null,
  liveCost: 0,
  agent: null,
  commands: [],
  models: [],
  pinnedModels: [],
  tierModels: [],
  fastMode: false,
  agentLocked: false,
  thinkingLevels: [],
  dialog: null,
  editorTextRequest: null,
  modes: null,
  context: null,
  profileIdentity: null,
  profileIdentityKnown: false,
  toolsThisRun: 0,
  restoredIds: [],
  pendingUserEntries: [],
  reconciledUserEntries: [],
  protocolUserEntryIds: {},
  transcriptTurnIds: {},
  transcriptIdentities: {},
  nextId: 1,
  pendingSteers: [],
  placedSteers: [],
};

type Frame = Record<string, unknown>;

function isRecord(value: unknown): value is Frame {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Joins the text blocks of a Pi content array, ignoring non-text parts. */
export function textFromContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => (isRecord(block) && block.type === 'text' ? asString(block.text) : ''))
    .filter(Boolean)
    .join('');
}

const SUPPORTED_IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

export function isSupportedImageMimeType(mimeType: string): boolean {
  return SUPPORTED_IMAGE_MIME_TYPES.has(mimeType);
}

/** Keeps only image blocks the cockpit can safely render as data URLs, inline or sent by reference. */
export function imagesFromContent(content: unknown): UserImage[] {
  if (!Array.isArray(content)) return [];
  return content.flatMap((block): UserImage[] => {
    if (!isRecord(block) || block.type !== 'image') return [];
    const data = asString(block.data);
    const mimeType = asString(block.mimeType);
    if (!isSupportedImageMimeType(mimeType)) return [];
    if (data) return [{ data, mimeType }];
    const ref = isRecord(block.ref) ? block.ref : undefined;
    return typeof ref?.entryId === 'string' && typeof ref.part === 'number'
      ? [{ mimeType, ref: { entryId: ref.entryId, part: ref.part } }]
      : [];
  });
}

/** A one-line description of a tool call, good enough for a card header. */
export function summariseArgs(args: unknown): string {
  if (!isRecord(args)) return '';
  for (const key of ['command', 'file_path', 'filePath', 'path', 'pattern', 'query', 'url']) {
    const value = args[key];
    if (typeof value === 'string' && value.length > 0) return value;
    // A command sequence, such as the bash tool's array of steps.
    if (Array.isArray(value) && value.length > 0 && value.every((step) => typeof step === 'string'))
      return value.join(' && ');
  }
  const keys = Object.keys(args);
  return keys.length > 0 ? keys.join(', ') : '';
}

function isSwitchValues(value: unknown): value is SessionSwitchStatus['to'] {
  return (
    isRecord(value) &&
    Object.values(value).every((values) => Array.isArray(values) && values.every((item) => typeof item === 'string'))
  );
}

/**
 * Reads a durable settings switch receipt as a history row. Only a completed switch that changed
 * something becomes a row; waiting, applying, unchanged, failed and dismissed receipts do not.
 * A saved timestamp of 0 or less (receipts saved before timestamps) leaves the row without a time.
 */
export function parseCompletedSwitchEntry(raw: Record<string, unknown>): TimelineEntry | undefined {
  if (raw.type !== 'custom' || raw.customType !== SETTINGS_SWITCH_ENTRY_TYPE || !isRecord(raw.data)) return undefined;
  const data = raw.data;
  if (data.phase !== 'complete' || data.resolution || typeof data.id !== 'string' || !data.id) return undefined;
  if (!isSwitchValues(data.from) || !isSwitchValues(data.to) || Object.keys(data.to).length === 0) return undefined;
  const saved = asNumber(raw.timestamp) ?? asNumber(data.timestamp);
  const sourceEntryId = asString(raw.id) || undefined;
  return {
    kind: 'switch',
    id: `switch:${data.id}`,
    switchId: data.id,
    from: data.from,
    to: data.to,
    ...(saved !== null && saved > 0 ? { timestamp: saved } : {}),
    ...(sourceEntryId === undefined ? {} : { sourceEntryId }),
  };
}

function withEntry(state: SessionState, entry: TimelineEntry): SessionState {
  return { ...state, entries: [...state.entries, entry], nextId: state.nextId + 1 };
}

function withChronologicalEntry(state: SessionState, entry: TimelineEntry): SessionState {
  const timestamp = entry.timestamp;
  if (timestamp === undefined) return withEntry(state, entry);
  const index = state.entries.findIndex(
    (existing) => existing.timestamp !== undefined && existing.timestamp > timestamp,
  );
  if (index === -1) return withEntry(state, entry);
  return {
    ...state,
    entries: [...state.entries.slice(0, index), entry, ...state.entries.slice(index)],
    nextId: state.nextId + 1,
  };
}

// Preserve the array contract (indexed reads, iteration and JSON) without
// copying history. Each immutable view targets the original array, never a prior
// view. Structural edits such as close, prepend and queue changes materialize it.
const transcriptBases = new WeakMap<readonly TimelineEntry[], TimelineEntry[]>();
// Tail views replace only the final assistant. Queue edits materialize a new base,
// so both a hit and a miss stay valid for the lifetime of a streaming prefix.
const heldMessages = new WeakMap<readonly TimelineEntry[], QueuedEntry | null>();
export function firstSettingsMismatch(entries: readonly TimelineEntry[]): QueuedEntry | undefined {
  const base = transcriptBases.get(entries);
  const cached = base && heldMessages.get(base);
  if (cached !== undefined) return cached ?? undefined;
  const match = (base ?? entries).find(
    (entry): entry is QueuedEntry => entry.kind === 'queued' && entry.settingsMismatch === true,
  );
  if (base) heldMessages.set(base, match ?? null);
  return match;
}

/** Only reducer-created views can certify an unchanged transcript prefix. */
export function sharesStreamingPrefix(previous: readonly TimelineEntry[], current: readonly TimelineEntry[]): boolean {
  const base = transcriptBases.get(current);
  return base !== undefined && (previous === base || transcriptBases.get(previous) === base);
}

function replaceTail(state: SessionState, next: AssistantEntry, revisions = 1): SessionState {
  const base = transcriptBases.get(state.entries) ?? state.entries;
  const key = String(base.length - 1);
  // The revision is local presentation state, not part of journal equality.
  const tail = Object.defineProperty(next, 'entryRevision', {
    value: (state.entries.at(-1)?.entryRevision ?? 0) + revisions,
  });
  const entries = new Proxy(base, {
    get(target, property, receiver) {
      return property === key ? tail : Reflect.get(target, property, receiver);
    },
    getOwnPropertyDescriptor(target, property) {
      const descriptor = Reflect.getOwnPropertyDescriptor(target, property);
      return property === key ? { ...descriptor, value: tail } : descriptor;
    },
  });
  transcriptBases.set(entries, base);
  return { ...state, entries };
}

function openAssistant(state: SessionState): { state: SessionState; entry: AssistantEntry } {
  const last = state.entries[state.entries.length - 1];
  if (last && last.kind === 'assistant' && last.streaming) return { state, entry: last };
  const entry: AssistantEntry = {
    kind: 'assistant',
    id: `a${state.nextId}`,
    text: '',
    thinking: '',
    streaming: true,
    ...(state.profileIdentity === null ? {} : { identity: state.profileIdentity }),
  };
  return { state: withEntry(state, entry), entry };
}

/** Fold consecutive append-only tokens into one immutable display revision.
 * Snapshots and control events retain their normal ordering and semantics. */
export function reduceStreamingBurst(state: SessionState, frames: readonly Frame[]): SessionState {
  if (frames.length === 1) return reduceSession(state, frames[0]!);
  let text = '';
  let thinking = '';
  let revisions = 0;
  let last: Frame | undefined;
  const flush = () => {
    if (!last) return;
    // Live usage is an absolute running total, not a per-token increment.
    const opened = openAssistant(applyLiveUsage(state, last));
    state = replaceTail(
      opened.state,
      {
        ...opened.entry,
        text: opened.entry.text + text,
        thinking: opened.entry.thinking + thinking,
      },
      revisions,
    );
    text = thinking = '';
    revisions = 0;
    last = undefined;
  };
  for (const frame of frames) {
    const event = frame.assistantMessageEvent;
    if (
      frame.type === 'message_update' &&
      !isRecord(frame.message) &&
      isRecord(event) &&
      (event.type === 'text_delta' || event.type === 'thinking_delta') &&
      typeof event.delta === 'string' &&
      event.delta
    ) {
      if (event.type === 'text_delta') text += event.delta;
      else thinking += event.delta;
      revisions++;
      last = frame;
    } else {
      flush();
      state = reduceSession(state, frame);
    }
  }
  flush();
  return state;
}

function applyAssistantDelta(state: SessionState, event: Frame): SessionState {
  const type = asString(event.type);
  if (type !== 'text_delta' && type !== 'thinking_delta' && type !== 'text_start' && type !== 'thinking_start') {
    return state;
  }
  const opened = openAssistant(state);
  const delta = asString(event.delta);
  if (!delta) return opened.state;
  const next: AssistantEntry =
    type === 'thinking_delta'
      ? { ...opened.entry, thinking: opened.entry.thinking + delta }
      : { ...opened.entry, text: opened.entry.text + delta };
  return replaceTail(opened.state, next);
}

const ANTIGRAVITY_LIMIT = 'Antigravity prompt is too long.';
const ANTIGRAVITY_OVERFLOW = `${ANTIGRAVITY_LIMIT} Automatic compaction could not make it fit.`;
const MODEL_FAILURE = 'The model could not complete this response. Check the provider connection and try again.';
const MODEL_RETRIED = 'Retried after a connection problem';
const OAUTH_REFRESH_ERROR = /oauth refresh failed|token refresh failed|refresh_token_reused|invalid_grant/i;

export function isAssistantAuthExpired(message: unknown): boolean {
  if (!isRecord(message) || (message.stopReason !== 'error' && message.status !== 'error')) return false;
  return typeof message.errorMessage === 'string' && OAUTH_REFRESH_ERROR.test(message.errorMessage);
}

/** Provider error payloads can include credentials, so only render a fixed failure explanation. */
export function assistantFailureText(message: unknown): string {
  if (!isRecord(message) || (message.stopReason !== 'error' && message.status !== 'error')) return '';
  if (typeof message.errorMessage === 'string' && message.errorMessage.includes(ANTIGRAVITY_LIMIT)) {
    return ANTIGRAVITY_OVERFLOW;
  }
  return isAssistantAuthExpired(message)
    ? 'Provider sign-in expired. Reconnect in Settings > Providers.'
    : MODEL_FAILURE;
}

export function assistantResult(
  message: unknown,
  text: string,
  thinking: string,
): Pick<AssistantEntry, 'text' | 'thinking' | 'promptOverflow' | 'attemptFailed' | 'authExpired'> {
  const failure = assistantFailureText(message);
  if (failure === ANTIGRAVITY_OVERFLOW) return { text: failure, thinking: '', promptOverflow: true };
  return {
    text: [text, failure].filter(Boolean).join('\n\n'),
    thinking,
    ...(failure === MODEL_FAILURE ? { attemptFailed: true as const } : {}),
    ...(isAssistantAuthExpired(message) ? { authExpired: true as const } : {}),
  };
}

/** Legacy attempts are superseded only by a continuation, never across a user or settled boundary. */
function withoutSupersededOverflows(entries: TimelineEntry[]): TimelineEntry[] {
  if (!entries.some((entry) => entry.kind === 'assistant' && entry.promptOverflow)) return entries;
  return entries.filter((entry, index) => {
    if (entry.kind !== 'assistant' || !entry.promptOverflow) return true;
    const next = entries[index + 1];
    return !next || next.turnId !== entry.turnId || (next.kind !== 'assistant' && next.kind !== 'tool');
  });
}

const retriedEntries = new WeakMap<TimelineEntry, TimelineEntry>();

/** Cached per entry, so repeated projections keep the same row. */
function retriedEntry(entry: AssistantEntry): TimelineEntry {
  const cached = retriedEntries.get(entry);
  if (cached) return cached;
  const { attemptFailed: _failed, ...rest } = entry;
  const partial = entry.text.slice(0, -MODEL_FAILURE.length).trimEnd();
  const {
    text: _text,
    thinking: _thinking,
    streaming: _streaming,
    model: _model,
    identity: _identity,
    ...shared
  } = rest;
  const next: TimelineEntry = partial
    ? { ...rest, text: `${partial}\n\n${MODEL_RETRIED}` }
    : { ...shared, kind: 'notice', text: MODEL_RETRIED, tone: 'info' };
  retriedEntries.set(entry, next);
  return next;
}

/** Whether the run produced model output after `index`, before the person spoke, the run settled or it failed for good. */
function attemptRecovered(entries: readonly TimelineEntry[], index: number): boolean {
  const { turnId } = entries[index]!;
  for (const next of entries.slice(index + 1)) {
    if (turnId !== undefined && next.turnId !== undefined && next.turnId !== turnId) return false;
    if (next.kind === 'tool') return true;
    if (next.kind === 'assistant') {
      if (next.attemptFailed || next.streaming) continue;
      return !next.authExpired && !next.promptOverflow;
    }
    if (next.kind !== 'notice' || next.tone === 'error') return false;
  }
  return false;
}

/** Drops superseded overflows and softens a failed attempt once the same run recovered from it. */
export function settleModelAttempts(entries: TimelineEntry[]): TimelineEntry[] {
  const kept = withoutSupersededOverflows(entries);
  if (!kept.some((entry) => entry.kind === 'assistant' && entry.attemptFailed)) return kept;
  return kept.map((entry, index) =>
    entry.kind === 'assistant' && entry.attemptFailed && attemptRecovered(kept, index) ? retriedEntry(entry) : entry,
  );
}

/**
 * Suppress a provider-auth-expired notice CTA only when an assistant entry in the same turn
 * (matching submissionId or between the surrounding user turns) already carries authExpired.
 * Two distinct failed turns are never collapsed; generic error notices never show the CTA.
 */
export function shouldShowNoticeAuthCta(entries: readonly TimelineEntry[], noticeIndex: number): boolean {
  const notice = entries[noticeIndex];
  if (!notice || notice.kind !== 'notice' || notice.authExpired !== true) return false;
  if (
    notice.submissionId !== undefined &&
    entries.some(
      (item) => item.kind === 'assistant' && item.authExpired === true && item.submissionId === notice.submissionId,
    )
  ) {
    return false;
  }
  let turnStart = 0;
  for (let i = noticeIndex - 1; i >= 0; i--) {
    if (entries[i]?.kind === 'user') {
      turnStart = i + 1;
      break;
    }
  }
  let turnEnd = entries.length;
  for (let i = noticeIndex + 1; i < entries.length; i++) {
    if (entries[i]?.kind === 'user') {
      turnEnd = i;
      break;
    }
  }
  for (let i = turnStart; i < turnEnd; i++) {
    const item = entries[i];
    if (item?.kind !== 'assistant' || item.authExpired !== true) continue;
    if (
      notice.submissionId === undefined ||
      item.submissionId === undefined ||
      item.submissionId === notice.submissionId
    ) {
      return false;
    }
  }
  return true;
}

function closeAssistant(state: SessionState, message: unknown): SessionState {
  const index = state.entries.findLastIndex((entry) => entry.kind === 'assistant' && entry.streaming);
  if (index === -1) return state;
  const current = state.entries[index] as AssistantEntry;
  const content = isRecord(message) ? message.content : undefined;
  const hasContent = typeof content === 'string' || Array.isArray(content);
  const next: AssistantEntry = {
    ...current,
    ...(isRecord(message) && asNumber(message.timestamp) !== null ? { timestamp: asNumber(message.timestamp)! } : {}),
    ...(isRecord(message) && typeof message.model === 'string' ? { model: message.model } : {}),
    ...assistantResult(
      message,
      hasContent ? textFromContent(content) : current.text,
      hasContent ? thinkingFromContent(Array.isArray(content) ? content.filter(isRecord) : []) : current.thinking,
    ),
    streaming: false,
  };
  const entries = [...state.entries];
  if (next.text || next.thinking) entries[index] = next;
  else entries.splice(index, 1);
  return { ...state, entries };
}

function toolEntryFromStart(frame: Frame, id: string): ToolEntry {
  return {
    kind: 'tool',
    id,
    toolCallId: asString(frame.toolCallId),
    name: asString(frame.toolName, 'tool'),
    args: isRecord(frame.args) ? frame.args : {},
    argSummary: summariseArgs(frame.args),
    result: null,
    output: '',
    isError: false,
    running: true,
  };
}

function applyToolStart(state: SessionState, frame: Frame): SessionState {
  const closed = closeAssistant(state, undefined);
  const toolCallId = asString(frame.toolCallId);
  if (toolCallId !== '' && closed.entries.some((entry) => entry.kind === 'tool' && entry.toolCallId === toolCallId)) {
    return { ...closed, toolsThisRun: closed.toolsThisRun + 1 };
  }
  const opened = withEntry(closed, toolEntryFromStart(frame, `t${state.nextId}`));
  return { ...opened, entries: settleModelAttempts(opened.entries), toolsThisRun: opened.toolsThisRun + 1 };
}

/**
 * The result a tool frame carries, kept whole: the text blocks feed the
 * default card, and the content plus details reach the owning plugin's
 * renderer untouched, the way Pi hands them to a TUI renderResult.
 */
function toolResult(raw: unknown): ToolResultView | null {
  if (!isRecord(raw)) return null;
  return { content: Array.isArray(raw.content) ? raw.content : [], details: raw.details };
}

function updateTool(state: SessionState, toolCallId: string, patch: Partial<ToolEntry>): SessionState {
  const index = state.entries.findLastIndex((entry) => entry.kind === 'tool' && entry.toolCallId === toolCallId);
  if (index === -1) return state;
  const entries = [...state.entries];
  entries[index] = { ...(entries[index] as ToolEntry), ...patch };
  return { ...state, entries };
}

function modelChoice(value: unknown): ModelChoice | undefined {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.provider !== 'string') return undefined;
  return {
    provider: value.provider,
    id: value.id,
    name: asString(value.name, value.id),
    reasoning: value.reasoning === true,
  };
}

/** Shown after a rewind restores a message whose attachments the composer cannot take back. */
export const REWIND_ATTACHMENTS_NOTICE = "Attachments aren't restored; attach them again.";

/** What `refreshSessionFacts` sends. Nobody asked for these, so a failure is not a chat notice. */
const BACKGROUND_REFRESH_COMMANDS: ReadonlySet<string> = new Set(['get_state', 'get_session_stats', 'get_commands']);

function applyResponse(state: SessionState, frame: Frame): SessionState {
  const command = asString(frame.command);
  if (frame.success === false) {
    // The client asks for these itself, and asks again after each turn. A session still starting may refuse them.
    if (BACKGROUND_REFRESH_COMMANDS.has(command)) return state;
    return withEntry(state, {
      kind: 'notice',
      id: `n${state.nextId}`,
      text: asString(frame.error, `The agent refused ${command}.`),
      tone: 'error',
    });
  }
  const data = frame.data;
  if (!isRecord(data)) return state;

  if (command === 'get_state') {
    const model = isRecord(data.model) ? asString(data.model.id ?? data.model.name, 'unknown') : 'unknown';
    const provider = isRecord(data.model) ? asString(data.model.provider) : '';
    // get_state is a separate RPC and can arrive after a newer replicated lifecycle snapshot.
    const streaming =
      state.lifecycle !== null
        ? state.lifecycle.operation !== null
        : data.isStreaming === undefined
          ? state.streaming
          : data.isStreaming === true;
    return {
      ...state,
      streaming,
      settled: !streaming,
      fastMode: data.fastMode === true,
      agentLocked: data.agentLocked === true,
      agent: {
        model,
        provider,
        thinkingLevel: asString(data.thinkingLevel, state.agent?.thinkingLevel ?? 'unknown'),
        sessionId: asString(data.sessionId, state.agent?.sessionId ?? ''),
        sessionName: asString(data.sessionName, state.agent?.sessionName ?? ''),
        messageCount: asNumber(data.messageCount) ?? state.agent?.messageCount ?? 0,
        isStreaming: streaming,
      },
    };
  }

  if ((command === 'navigate_tree' || command === 'rewind') && data.cancelled !== true) {
    const raw = asString(data.editorText);
    const parts = userMessageParts(raw, false);
    const restored = {
      ...state,
      editorTextRequest: {
        id: `rewind:${asString(data.leafId, 'root')}:${String(state.nextId)}`,
        text: parts.text,
      },
    };
    const hadImages =
      raw !== '' &&
      state.entries.some((entry) => entry.kind === 'user' && entry.text === raw && (entry.images?.length ?? 0) > 0);
    if (!hasAttachmentNotes(parts) && !hadImages) return restored;
    return withEntry(restored, {
      kind: 'notice',
      id: `n${restored.nextId}`,
      text: REWIND_ATTACHMENTS_NOTICE,
      tone: 'info',
    });
  }

  if (command === 'get_available_models') {
    const models = Array.isArray(data.models) ? data.models.map(modelChoice).filter((m) => m !== undefined) : [];
    return { ...state, models };
  }

  if (command === 'get_available_thinking_levels') {
    const levels = Array.isArray(data.levels) ? data.levels.filter((level) => typeof level === 'string') : [];
    return { ...state, thinkingLevels: levels };
  }

  // Pi echoes the model it switched to; get_state follows for the rest.
  if (command === 'set_model' && state.agent) {
    const chosen = modelChoice(data);
    return chosen ? { ...state, agent: { ...state.agent, model: chosen.id, provider: chosen.provider } } : state;
  }

  if (command === 'get_session_stats') {
    const tokens = isRecord(data.tokens) ? asNumber(data.tokens.total) : null;
    const usage = isRecord(data.contextUsage) ? data.contextUsage : undefined;
    const breakdown = isRecord(data.costBreakdown) ? asNumber(data.costBreakdown.agents) : null;
    const nextStats = {
      cost: asNumber(data.cost) ?? 0,
      ...(breakdown === null ? {} : { agentCost: breakdown }),
      totalTokens: tokens ?? 0,
      contextPercent: usage ? asNumber(usage.percent) : null,
      contextTokens: usage ? asNumber(usage.tokens) : null,
      contextWindow: usage ? asNumber(usage.contextWindow) : null,
    };
    if (
      state.liveCost === 0 &&
      state.stats !== null &&
      state.stats.cost === nextStats.cost &&
      state.stats.agentCost === nextStats.agentCost &&
      state.stats.totalTokens === nextStats.totalTokens &&
      state.stats.contextPercent === nextStats.contextPercent &&
      state.stats.contextTokens === nextStats.contextTokens &&
      state.stats.contextWindow === nextStats.contextWindow
    ) {
      return state;
    }
    return {
      ...state,
      stats: nextStats,
      // This answer already counts the message the delta was tracking, so
      // keeping the delta would bill it twice. Clearing it here rather than at
      // `message_end` is what stops the chip dipping while the answer is in
      // flight.
      liveCost: 0,
    };
  }

  if (command === 'get_commands') {
    const raw = Array.isArray(data.commands) ? data.commands : [];
    const reported = raw
      .filter(isRecord)
      .map((entry) => ({
        name: asString(entry.name),
        description: asString(entry.description),
        ...(typeof entry.source === 'string' ? { source: entry.source } : {}),
      }))
      .filter((entry) => entry.name.length > 0);
    // Pi does not report its own built-ins here, so the cockpit adds the ones
    // it can run. An extension that claims the same name keeps it: that one
    // reaches the session through the prompt path and is what the user gets.
    const claimed = new Set(reported.map((entry) => entry.name));
    const commands: CommandInfo[] = [...reported, ...BUILTIN_COMMANDS.filter((entry) => !claimed.has(entry.name))];
    if (
      state.commands.length === commands.length &&
      state.commands.every(
        (prev, index) =>
          prev.name === commands[index]!.name &&
          prev.description === commands[index]!.description &&
          prev.source === commands[index]!.source,
      )
    ) {
      return state;
    }
    return { ...state, commands };
  }

  return state;
}

/**
 * Folds the streaming message's own cost into the view model.
 *
 * Pi builds `message_update.usage` from the in-progress message's usage, not
 * from a session running total, so this is added to the last figure Pi
 * reported rather than replacing it. Providers that only price a message once
 * it completes report zero here, and the chip then steps at each message
 * instead of streaming, which is the provider's granularity showing through
 * rather than a fault.
 */
function applyLiveUsage(state: SessionState, frame: Frame): SessionState {
  if (asString(frame.type) !== 'message_update') return state;
  const usage = isRecord(frame.usage) ? frame.usage : undefined;
  const cost = usage && isRecord(usage.cost) ? (asNumber(usage.cost.total) ?? 0) : 0;
  if (state.liveCost === cost) return state;
  return { ...state, liveCost: cost };
}

function applyStatus(state: SessionState, frame: Frame): SessionState {
  const key = asString(frame.statusKey);
  if (!key) return state;
  const text = typeof frame.statusText === 'string' ? frame.statusText : '';
  if (state.statuses[key] === text) return state;
  return { ...state, statuses: { ...state.statuses, [key]: text } };
}

export function selectionStatuses(selection: {
  preset: string;
  domains: string[];
  profile?: string | null;
}): Record<string, string> {
  const profile = typeof selection.profile === 'string' ? selection.profile : '';
  return {
    'po-preset': [profile ? `*${profile}*` : undefined, `[${selection.preset}]`, selection.domains.join(',')]
      .filter(Boolean)
      .join(':'),
    'po-domain': selection.domains.join(','),
    'po-profile': profile,
  };
}

export function applySelectionAnswer(state: SessionState, answer: SessionSelectionAnswer): SessionState {
  const next = {
    ...state,
    ...(answer.context === undefined ? {} : { context: answer.context }),
    ...(answer.modes === undefined ? {} : { modes: answer.modes }),
    ...(answer.preset && answer.domains && answer.profile
      ? {
          statuses: {
            ...state.statuses,
            ...selectionStatuses({
              preset: answer.preset.preset,
              domains: answer.domains.domains,
              profile: answer.profile.profile,
            }),
          },
        }
      : {}),
  };
  return summaryValueEqual(state.context, next.context) &&
    summaryValueEqual(state.modes, next.modes) &&
    summaryValueEqual(state.statuses, next.statuses)
    ? state
    : next;
}

function applyContextSelection(state: SessionState, projection: ContextProjection): SessionState {
  const selection = projection.selection;
  const next = {
    ...state,
    context: projection,
    ...(selection?.preset && Array.isArray(selection.domains)
      ? { statuses: { ...state.statuses, ...selectionStatuses(selection) } }
      : {}),
  };
  return summaryValueEqual(state.context, next.context) &&
    summaryValueEqual(state.modes, next.modes) &&
    summaryValueEqual(state.statuses, next.statuses)
    ? state
    : next;
}

function applyWidget(state: SessionState, frame: Frame): SessionState {
  const key = asString(frame.widgetKey);
  if (!key) return state;
  const present = Array.isArray(frame.widgetLines) && frame.widgetLines.length > 0;
  if (!present) {
    if (!state.widgets.includes(key)) return state;
    return { ...state, widgets: state.widgets.filter((widget) => widget !== key) };
  }
  if (state.widgets.includes(key)) return state;
  return { ...state, widgets: [...state.widgets, key] };
}

function applyDialog(state: SessionState, frame: Frame): SessionState {
  const method = asString(frame.method);
  if (method === 'setStatus') return applyStatus(state, frame);
  if (method === 'setWidget') return applyWidget(state, frame);
  if (method === 'append_composer_text') {
    if (typeof frame.text !== 'string') return state;
    return { ...state, editorTextRequest: { id: asString(frame.id), text: frame.text, append: true } };
  }
  if (method === 'set_editor_text') {
    if (typeof frame.text !== 'string') return state;
    return { ...state, editorTextRequest: { id: asString(frame.id), text: frame.text } };
  }
  if (method !== 'select' && method !== 'confirm' && method !== 'input' && method !== 'editor') return state;
  const rawOptions = Array.isArray(frame.options) ? frame.options.map((option) => asString(option)) : [];
  const rawDescriptions = Array.isArray(frame.descriptions) ? frame.descriptions : [];
  const kept = rawOptions.flatMap((option, index) => (option ? [index] : []));
  const options = kept.map((index) => rawOptions[index] ?? '');
  const descriptions = kept.map((index) => asString(rawDescriptions[index]));
  const rawIcons = Array.isArray(frame.icons) ? frame.icons : [];
  const icons = kept.map((index) => inlineProfileIcon(rawIcons[index]) ?? '');
  const approval = method === 'select' ? parsePoApprovalPrompt(frame.approval) : undefined;
  return {
    ...state,
    dialog: {
      id: asString(frame.id),
      method,
      title: asString(frame.title, 'The agent needs an answer'),
      message: asString(frame.message),
      options,
      ...(descriptions.some(Boolean) ? { descriptions } : {}),
      ...(icons.some(Boolean) ? { icons } : {}),
      placeholder: asString(frame.placeholder),
      prefill: asString(frame.prefill),
      ...(approval === undefined ? {} : { approval }),
    },
  };
}

/** The thinking blocks of a journalled assistant message, joined as one passage. */
function thinkingFromContent(content: readonly Frame[]): string {
  return content
    .map((block) => (block.type === 'thinking' ? asString(block.thinking) : ''))
    .filter(Boolean)
    .join('');
}

/** Remembers a prompt this page rendered, so the journal's copy of it folds into the same entry. */
function withPendingUser(state: SessionState, id: string, text: string, images: UserImage[] = []): SessionState {
  const pending = { id, text, ...(images.length > 0 ? { images } : {}) };
  return { ...state, pendingUserEntries: [...state.pendingUserEntries, pending] };
}

/**
 * Folds a journalled user message into the entry this page already rendered
 * for it, or returns undefined when no such entry exists.
 *
 * A message the cockpit sent is on screen before it reaches the journal, and a
 * queued one is on screen as queued until the run picks it up. Both are the
 * same message the journal later reports, so it settles the entry that stands
 * rather than adding a second copy of the text.
 *
 * A prompt Pi's protocol snapshot already claimed is matched here too. That
 * claim consumed the pending record, so without the second list a journalled
 * copy arriving after the run, which is what happens when transcript
 * ownership falls back to the journal, would read as a new message and be
 * appended below the settled divider.
 */
function reconcilePendingUser(state: SessionState, text: string, images: UserImage[]): SessionState | undefined {
  const index = state.pendingUserEntries.findIndex((pending) => pending.text === text);
  const reconciledIndex = index === -1 ? state.reconciledUserEntries.findIndex((claimed) => claimed.text === text) : -1;
  if (index === -1 && reconciledIndex === -1) return undefined;
  const source = index === -1 ? state.reconciledUserEntries : state.pendingUserEntries;
  const at = index === -1 ? reconciledIndex : index;
  const pending = source[at] as { id: string; images?: UserImage[] };
  // A pending prompt is claimed once, because a second copy of the same text is
  // a second message. A claim already published is kept: the hub re-reads the
  // journal at every run boundary, and each of those copies has to fold into the
  // entry that stands rather than becoming a new one.
  const remaining = index === -1 ? state.reconciledUserEntries : source.filter((_, position) => position !== at);
  const entries = state.entries.map((entry) => {
    if (entry.id !== pending.id) return entry;
    const reconciledImages = images.length > 0 ? images : pending.images;
    if (entry.kind === 'queued') {
      return {
        kind: 'user' as const,
        id: entry.id,
        text: entry.text,
        ...(reconciledImages ? { images: reconciledImages } : {}),
      };
    }
    return entry.kind === 'user' && images.length > 0 ? { ...entry, images } : entry;
  });
  return index === -1
    ? { ...state, entries, reconciledUserEntries: remaining }
    : { ...state, entries, pendingUserEntries: remaining };
}

/** po-core's `PO_CHILD_INPUT_CUSTOM_TYPE`: a custom message whose details carry `{ sender }`. */
const ATTRIBUTED_INPUT_TYPE = 'po-input';
const INPUT_SENDER_KINDS: ReadonlySet<string> = new Set(['human', 'agent', 'system']);

/** po-team's `TEAM_MESSAGE_CUSTOM_TYPE`; its details carry `{ kind, from, message }`. */
const INTERCOM_MESSAGE_TYPE = 'intercom_message';
const INTERCOM_INTENTS: ReadonlySet<string> = new Set(['send', 'ask', 'reply', 'no_reply']);

/** po-wake's `WAKE_NUDGE_TYPE`; only entries with validated `details.initiative` project to the timeline. */
const WAKE_NUDGE_TYPE = 'wake-nudge';
const WAKE_INITIATIVE_SLOTS: ReadonlySet<string> = new Set<WakeInitiativeSlot>(['reminder', 'routine', 'self']);
const MAX_INITIATIVE_THOUGHT_LENGTH = 240;

function parseWakeInitiative(details: unknown): { slot: WakeInitiativeSlot; thought?: string } | undefined {
  if (!isRecord(details) || !isRecord(details.initiative)) return undefined;
  const initiative = details.initiative;
  if (initiative.kind !== 'wake') return undefined;
  if (typeof initiative.slot !== 'string' || !WAKE_INITIATIVE_SLOTS.has(initiative.slot)) return undefined;
  if (initiative.thought === undefined) {
    return { slot: initiative.slot as WakeInitiativeSlot };
  }
  if (typeof initiative.thought !== 'string') return undefined;
  const thought = initiative.thought.trim();
  if (!thought || thought.length > MAX_INITIATIVE_THOUGHT_LENGTH) return undefined;
  return { slot: initiative.slot as WakeInitiativeSlot, thought };
}

/** `faris-c-6` is Faris with `po-developer` as its role; a member without an agent keeps its own name. */
type IntercomSender = Pick<IntercomEntry, 'name' | 'seed' | 'role' | 'sessionId' | 'senderRole' | 'hostName'>;

function intercomSender(details: unknown): IntercomSender | undefined {
  const from = isRecord(details) && isRecord(details.from) ? details.from : undefined;
  const member = from ? asString(from.name).trim() : '';
  if (!from || !member) return undefined;
  // Optional facts the journal may carry; a missing one is simply not shown.
  const sessionId = asString(from.sessionId).trim();
  const senderRole = asString(from.role).trim();
  const hostName = asString(from.hostName).trim();
  const extra = {
    ...(sessionId ? { sessionId } : {}),
    ...(senderRole ? { senderRole } : {}),
    ...(hostName ? { hostName } : {}),
  };
  const agent = asString(from.agent).trim();
  const first = member.split('-')[0] ?? '';
  if (!agent || agent === member || !first) return { name: member, seed: member, role: '', ...extra };
  return { name: first.charAt(0).toUpperCase() + first.slice(1), seed: member, role: agent, ...extra };
}

function intercomEntry(details: unknown, id: string): IntercomEntry | undefined {
  const sender = intercomSender(details);
  if (!sender || !isRecord(details)) return undefined;
  const intent = asString(details.kind);
  const text = asString(details.message).trim();
  if (!INTERCOM_INTENTS.has(intent) || !text) return undefined;
  const recipientName = asString(details.toName).trim();
  return {
    kind: 'intercom',
    id,
    intent: intent as IntercomEntry['intent'],
    ...sender,
    ...(recipientName ? { recipientName } : {}),
    text,
  };
}

/**
 * The messages one intercom record holds. po-network's inbox gathers messages that waited for a run into one
 * delivery; its `details.messages` lists them, and each shows as its sender's own. How they travelled is not shown.
 */
function intercomEntries(details: unknown, id: string): (IntercomEntry & { sourceEntryId?: string })[] {
  const messages = isRecord(details) && Array.isArray(details.messages) ? details.messages : [];
  const gathered = messages
    .map((message: unknown) => intercomEntry(message, id))
    .filter((entry) => entry !== undefined)
    .map((entry, index) =>
      index === 0 ? entry : { ...entry, id: `${id}#${index}`, sourceEntryId: id, deliveryIndex: index },
    );
  if (gathered.length > 0) return gathered;
  const single = intercomEntry(details, id);
  return single ? [single] : [];
}

/** The journal is data, not a contract this page trusts: a sender counts only in its exact recorded shape. */
function inputSender(details: unknown): InputSender | undefined {
  const sender = isRecord(details) ? details.sender : undefined;
  if (!isRecord(sender) || !INPUT_SENDER_KINDS.has(asString(sender.kind))) return undefined;
  const name = asString(sender.name).trim();
  const id = typeof sender.id === 'string' && sender.id ? sender.id : undefined;
  // A hosted human input is journalled by id alone; the page looks its name up. Anything else needs a name.
  if (!name && !(sender.kind === 'human' && id)) return undefined;
  return {
    kind: sender.kind as InputSender['kind'],
    name,
    ...(id ? { id } : {}),
  };
}
/**
 * Folds one journalled message into the timeline.
 *
 * The journal is the session's own record, so its shape is not the live frame
 * shape: a tool call is a block inside an assistant message (`id`,
 * `arguments`) rather than a tool_execution_start frame, and its result is a
 * message of its own. Mapping them here is what lets a transcript written
 * before this page existed read exactly like one it watched arrive.
 */
function applyJournalMessage(state: SessionState, message: Frame, entryId?: string, timestamp?: number): SessionState {
  const role = asString(message.role);
  const content =
    typeof message.content === 'string'
      ? [{ type: 'text', text: message.content }]
      : Array.isArray(message.content)
        ? message.content.filter(isRecord)
        : [];

  // A host input whose sender was recorded: the model read it as a user turn, so it is one here too.
  if (role === 'custom' && message.customType === ATTRIBUTED_INPUT_TYPE) {
    const text = textFromContent(content);
    const images = imagesFromContent(content);
    if (!text && images.length === 0) return state;
    const sender = inputSender(message.details);
    return withEntry(state, {
      kind: 'user',
      id: entryId ?? `u${state.nextId}`,
      text,
      ...(timestamp === undefined ? {} : { timestamp }),
      ...(sender ? { sender } : {}),
      ...(images.length > 0 ? { images } : {}),
    });
  }

  // Another agent speaking over the team intercom: shown as that agent's message, not as the person's turn.
  if (role === 'custom' && message.customType === INTERCOM_MESSAGE_TYPE) {
    return intercomEntries(message.details, entryId ?? `i${state.nextId}`).reduce(
      (next, entry) => withEntry(next, { ...entry, ...(timestamp === undefined ? {} : { timestamp }) }),
      state,
    );
  }

  // Detached exec returns just a job ID. Show its pictures at completion, even if the launch is on an older page.
  if (role === 'custom' && message.customType === 'po-codemode-finished' && message.display === true && entryId) {
    const details = isRecord(message.details) ? message.details : undefined;
    const result = toolResult(details?.result);
    if (
      result?.content.some(
        (block) =>
          isRecord(block) &&
          block.type === 'image' &&
          isSupportedImageMimeType(asString(block.mimeType)) &&
          (asString(block.data) !== '' || (isRecord(block.ref) && typeof block.ref.entryId === 'string')),
      )
    ) {
      return withEntry(state, {
        ...toolEntryFromStart({ toolCallId: `background-exec:${entryId}`, toolName: 'exec' }, entryId),
        ...(timestamp === undefined ? {} : { timestamp }),
        // The same images are also recorded in nested calls. Draw the emitted output once.
        result: { content: result.content, details: null },
        output: textFromContent(result.content),
        isError: details?.status !== 'completed',
        running: false,
      });
    }
  }
  // Proactive wake initiative: project only the validated public cue, never internal action text.
  if (role === 'custom' && message.customType === WAKE_NUDGE_TYPE) {
    const initiative = message.display === false ? undefined : parseWakeInitiative(message.details);
    if (!initiative) return state;
    return withEntry(state, {
      kind: 'initiative',
      id: entryId ?? `i${state.nextId}`,
      slot: initiative.slot,
      ...(initiative.thought === undefined ? {} : { thought: initiative.thought }),
      ...(entryId ? { sourceEntryId: entryId } : {}),
      ...(timestamp === undefined ? {} : { timestamp }),
    });
  }
  // A host event the model reads as input but the person did not write, such as a
  // background runner's exit. Only a message that names its own one-line notice
  // is shown; other custom messages stay the model's alone.
  if (role === 'custom' && isRecord(message.details) && typeof message.details.notice === 'string') {
    const text = message.details.notice.trim();
    if (!text) return state;
    return withEntry(state, {
      kind: 'notice',
      id: entryId ?? `n${state.nextId}`,
      text,
      tone: 'info',
      ...(timestamp === undefined ? {} : { timestamp }),
    });
  }
  if (role === 'user') {
    const text = textFromContent(content);
    const images = imagesFromContent(content);
    if (!text && images.length === 0) return state;
    return (
      reconcilePendingUser(state, text, images) ??
      withEntry(state, {
        kind: 'user',
        id: entryId ?? `u${state.nextId}`,
        text,
        ...(timestamp === undefined ? {} : { timestamp }),
        ...(images.length > 0 ? { images } : {}),
      })
    );
  }

  if (role === 'assistant') {
    timestamp ??= asNumber(message.timestamp) ?? undefined;
    const model = typeof message.model === 'string' ? message.model : undefined;
    const result = assistantResult(message, textFromContent(content), thinkingFromContent(content));
    const { text, thinking } = result;
    const completedFailure =
      assistantFailureText(message) && timestamp !== undefined
        ? state.entries.findLast(
            (item) =>
              item.kind === 'assistant' &&
              !item.streaming &&
              item.timestamp === timestamp &&
              item.model === model &&
              item.text === text,
          )
        : undefined;
    if (completedFailure && entryId)
      return {
        ...state,
        entries: state.entries.map((item) => (item.id === completedFailure.id ? { ...item, id: entryId } : item)),
      };
    const draft = state.entries.findLast((item) => item.kind === 'assistant' && item.streaming);
    if (draft && entryId && !state.entries.some((item) => item.id === entryId)) {
      state = closeAssistant(state, message);
      state = {
        ...state,
        entries: state.entries.map((item) =>
          item.id === draft.id
            ? {
                ...item,
                id: entryId,
                ...(timestamp === undefined ? {} : { timestamp }),
                ...(model === undefined ? {} : { model }),
              }
            : item,
        ),
      };
    }
    let next =
      (text || thinking) && !state.entries.some((item) => item.id === entryId)
        ? withEntry(state, {
            kind: 'assistant',
            id: entryId ?? `a${state.nextId}`,
            ...(timestamp === undefined ? {} : { timestamp }),
            ...(model === undefined ? {} : { model }),
            ...result,
            streaming: false,
            ...(state.profileIdentity === null ? {} : { identity: state.profileIdentity }),
          })
        : state;
    for (const block of content) {
      if (block.type !== 'toolCall') continue;
      const toolCallId = asString(block.id);
      const existingIndex = next.entries.findLastIndex(
        (item) => item.kind === 'tool' && item.toolCallId === toolCallId,
      );
      if (existingIndex >= 0) {
        const existing = next.entries[existingIndex] as ToolEntry & { timestamp?: number; sourceEntryId?: string };
        if (
          Object.keys(existing.args).length === 0 &&
          isRecord(block.arguments) &&
          Object.keys(block.arguments).length > 0
        ) {
          const updated: ToolEntry & { timestamp?: number; sourceEntryId?: string } = {
            ...existing,
            name: asString(block.name, existing.name || 'tool'),
            args: block.arguments,
            argSummary: summariseArgs(block.arguments),
            ...(entryId ? { sourceEntryId: entryId } : {}),
            ...(timestamp !== undefined && existing.timestamp === undefined ? { timestamp } : {}),
          };
          const entries = [...next.entries];
          entries[existingIndex] = updated;
          next = { ...next, entries };
        }
        continue;
      }
      // The result is a later entry, so the card starts as running and the
      // result that follows settles it, exactly as a live run does.
      next = withEntry(next, {
        kind: 'tool',
        id: entryId ? `tool:${toolCallId}` : `t${next.nextId}`,
        ...(timestamp === undefined ? {} : { timestamp }),
        toolCallId,
        name: asString(block.name, 'tool'),
        args: isRecord(block.arguments) ? block.arguments : {},
        argSummary: summariseArgs(block.arguments),
        result: null,
        output: '',
        isError: false,
        running: true,
      });
    }
    return next;
  }

  if (role === 'toolResult') {
    const toolCallId = asString(message.toolCallId);
    const hasExisting = state.entries.some((item) => item.kind === 'tool' && item.toolCallId === toolCallId);
    if (hasExisting) {
      return updateTool(state, toolCallId, {
        result: { content, details: message.details },
        output: textFromContent(content),
        isError: message.isError === true,
        running: false,
      });
    }
    if (toolCallId === '') return state;
    return withEntry(state, {
      kind: 'tool',
      id: `tool:${toolCallId}`,
      ...(entryId ? { sourceEntryId: entryId, sourceEntryIds: [entryId] } : {}),
      ...(timestamp === undefined ? {} : { timestamp }),
      toolCallId,
      name: asString(message.toolName, 'tool'),
      args: {},
      argSummary: '',
      result: { content, details: message.details },
      output: textFromContent(content),
      isError: message.isError === true,
      running: false,
    });
  }

  return state;
}

/** Observes the current journal identity state for an entry arriving at this point in the journal. */
export function observeJournalIdentity(state: SessionState): RecordedTranscriptIdentity {
  if (!state.profileIdentityKnown) return { kind: 'markerless' };
  return state.profileIdentity === null ? { kind: 'default' } : { kind: 'profile', identity: state.profileIdentity };
}

function applyRecordedIdentity(entry: AssistantEntry, recorded: RecordedTranscriptIdentity): AssistantEntry {
  if (recorded.kind === 'markerless') {
    if (entry.identity === undefined) return entry;
    const { identity: _dropped, ...rest } = entry;
    return rest;
  }
  const nextIdentity = recorded.kind === 'default' ? null : recorded.identity;
  if (
    entry.identity === nextIdentity ||
    (entry.identity != null &&
      nextIdentity != null &&
      entry.identity.profile === nextIdentity.profile &&
      entry.identity.name === nextIdentity.name &&
      entry.identity.icon === nextIdentity.icon)
  ) {
    return entry;
  }
  return { ...entry, identity: nextIdentity };
}

/**
 * Folds one journal entry, once. Entries without an id are the runtime's own
 * bookkeeping and are left alone; a message already folded is skipped, which
 * is what makes a re-attach idempotent.
 */
function applyJournalEntry(state: SessionState, entry: Frame): SessionState {
  if (entry.type !== 'message' || !isRecord(entry.message)) return state;
  const id = asString(entry.id);
  if (id === '') return state;
  if (state.restoredIds.includes(id)) return rememberJournalEntry(state, entry);
  const message = entry.message;
  const observed = message.role === 'assistant' ? observeJournalIdentity(state) : undefined;
  const next = applyJournalMessage(state, message, id, asNumber(entry.timestamp) ?? undefined);
  const turnId = asString(entry.turnId);
  const text = message.role === 'user' ? textFromContent(message.content) : undefined;
  const localUserId =
    text === undefined
      ? undefined
      : [...state.pendingUserEntries, ...state.reconciledUserEntries].find((pending) => pending.text === text)?.id;
  const entries = next.entries.map((item) => {
    const ownsTool =
      item.kind === 'tool' &&
      Array.isArray(message.content) &&
      message.content.some(
        (block: unknown) => isRecord(block) && block.type === 'toolCall' && block.id === item.toolCallId,
      );
    const isResult = item.kind === 'tool' && message.role === 'toolResult' && message.toolCallId === item.toolCallId;
    if (isResult) return { ...item, sourceEntryIds: [...new Set([...(item.sourceEntryIds ?? []), id])] };
    if (item.id !== id && item.sourceEntryId !== id && item.id !== localUserId && !ownsTool) return item;
    const updated = {
      ...item,
      ...(item.id === id ? {} : { sourceEntryId: item.sourceEntryId ?? id }),
      ...(turnId ? { turnId } : {}),
    };
    return updated.kind === 'assistant' && observed !== undefined ? applyRecordedIdentity(updated, observed) : updated;
  });
  const transcriptIdentities =
    observed !== undefined && !Object.hasOwn(next.transcriptIdentities, id)
      ? { ...next.transcriptIdentities, [id]: observed }
      : next.transcriptIdentities;
  return {
    ...next,
    entries: settleModelAttempts(entries),
    transcriptTurnIds: turnId ? { ...next.transcriptTurnIds, [id]: turnId } : next.transcriptTurnIds,
    transcriptIdentities,
    restoredIds: [...next.restoredIds, id],
  };
}

/**
 * Records a journal entry the protocol already publishes, without folding it.
 *
 * The hub re-reads the journal at every run boundary and re-publishes user
 * messages, because no live frame carries one. Dropping those copies without a
 * trace left the page with no memory of them, so a copy arriving after protocol
 * ownership lapsed read as a new prompt and landed below the settled divider.
 * Keeping the id is what makes the drop idempotent.
 */
function rememberJournalEntry(state: SessionState, entry: Frame): SessionState {
  if (entry.type !== 'message' || !isRecord(entry.message)) return state;
  const id = asString(entry.id);
  const turnId = asString(entry.turnId);
  const message = entry.message;
  const isFirstSight = !state.restoredIds.includes(id) && !Object.hasOwn(state.transcriptIdentities, id);
  const observed = message.role === 'assistant' && isFirstSight ? observeJournalIdentity(state) : undefined;
  const recorded = observed ?? (message.role === 'assistant' ? state.transcriptIdentities[id] : undefined);
  if (id === '' || (state.restoredIds.includes(id) && !turnId && observed === undefined)) return state;
  const content = message.content;
  const entries = state.entries.map((item) => {
    const ownsTool =
      item.kind === 'tool' &&
      Array.isArray(content) &&
      content.some((block: unknown) => isRecord(block) && block.type === 'toolCall' && block.id === item.toolCallId);
    const isResult = item.kind === 'tool' && message.role === 'toolResult' && message.toolCallId === item.toolCallId;
    if (isResult) return { ...item, sourceEntryIds: [...new Set([...(item.sourceEntryIds ?? []), id])] };
    if (item.id !== id && item.sourceEntryId !== id && state.protocolUserEntryIds[id] !== item.id && !ownsTool)
      return item;
    const updated = {
      ...item,
      ...(item.id === id ? {} : { sourceEntryId: item.sourceEntryId ?? id }),
      ...(turnId ? { turnId } : {}),
    };
    return updated.kind === 'assistant' && recorded !== undefined ? applyRecordedIdentity(updated, recorded) : updated;
  });
  const transcriptIdentities =
    observed !== undefined ? { ...state.transcriptIdentities, [id]: observed } : state.transcriptIdentities;
  return {
    ...state,
    entries,
    transcriptTurnIds: turnId ? { ...state.transcriptTurnIds, [id]: turnId } : state.transcriptTurnIds,
    transcriptIdentities,
    restoredIds: state.restoredIds.includes(id) ? state.restoredIds : [...state.restoredIds, id],
  };
}

/**
 * Folds an older window of transcript above what the page already holds.
 *
 * The reducer is append-only by design: it builds the timeline as the session
 * produces it. Paging backwards is the one case that runs the other way, so
 * the window is reduced on its own and the result is prepended, rather than
 * teaching every case in the reducer about a second direction.
 *
 * Entry ids are positional, so a window reduced from scratch would collide
 * with the live entries. Prefixing by page keeps every key unique and stable
 * across re-renders, which is what a virtualised list needs to keep its
 * measurements.
 */
export function prependHistory(state: SessionState, frames: readonly Frame[], page: number): SessionState {
  // Wrapped: reduce would otherwise pass the index as the options argument.
  const older = frames.reduce((carried, frame) => reduceSession(carried, frame), initialSessionState);
  const known = new Set(state.restoredIds);
  const existingSources = new Set(state.entries.map((entry) => entry.sourceEntryId ?? entry.id));

  let reconciledExisting = false;
  const nextExisting = state.entries.map((entry) => {
    const sourceId = entry.sourceEntryId ?? entry.id;
    let updated = entry;
    const olderTurnId = older.transcriptTurnIds[sourceId];
    if (olderTurnId !== undefined && updated.turnId === undefined) {
      updated = { ...updated, turnId: olderTurnId };
    }
    if (updated.kind === 'assistant') {
      const olderIdentity = older.transcriptIdentities[sourceId];
      if (olderIdentity !== undefined) {
        updated = applyRecordedIdentity(updated, olderIdentity);
      }
    }
    if (updated !== entry) reconciledExisting = true;
    return updated;
  });

  const restored = older.restoredIds.filter((id) => !known.has(id));
  const prefix = `h${page}-`;
  const prepended = older.entries
    .filter((entry) => {
      if (entry.kind === 'notice') return false;
      const sourceId = entry.sourceEntryId ?? entry.id;
      return !existingSources.has(sourceId) && !known.has(sourceId);
    })
    .map(
      (entry) =>
        ({ ...entry, sourceEntryId: entry.sourceEntryId ?? entry.id, id: `${prefix}${entry.id}` }) as TimelineEntry,
    );

  const hasNewIdentities = Object.keys(older.transcriptIdentities).some(
    (id) => !Object.hasOwn(state.transcriptIdentities, id),
  );
  const hasNewTurnIds = Object.keys(older.transcriptTurnIds).some((id) => !Object.hasOwn(state.transcriptTurnIds, id));

  if (prepended.length === 0 && restored.length === 0 && !reconciledExisting && !hasNewIdentities && !hasNewTurnIds) {
    return state;
  }

  return {
    ...state,
    entries:
      prepended.length > 0
        ? settleModelAttempts([...prepended, ...nextExisting])
        : reconciledExisting
          ? nextExisting
          : state.entries,
    transcriptTurnIds: hasNewTurnIds
      ? { ...older.transcriptTurnIds, ...state.transcriptTurnIds }
      : state.transcriptTurnIds,
    transcriptIdentities: hasNewIdentities
      ? { ...older.transcriptIdentities, ...state.transcriptIdentities }
      : state.transcriptIdentities,
    restoredIds: restored.length > 0 ? [...restored, ...state.restoredIds] : state.restoredIds,
  };
}

/**
 * Folds one agent frame into the view model.
 *
 * Pure and total: an unrecognised frame returns the state unchanged, so a Pi
 * protocol addition cannot break the cockpit, it just is not rendered yet.
 */
/** Frames whose only product is a timeline entry the protocol now publishes. */
const TRANSCRIPT_FRAMES = new Set([
  'message_start',
  'message_update',
  'message_end',
  'tool_execution_start',
  'tool_execution_update',
  'tool_execution_end',
]);

export interface ReduceSessionOptions {
  /**
   * The protocol supplies the transcript, so this reducer must not build one.
   *
   * Both would otherwise write the same timeline from different sources: the
   * snapshot replaces it wholesale while these frames append to it, and the
   * result flickers between the two. The frames still reach here for
   * everything else they carry, which is why this is a filter rather than a
   * missing subscription.
   */
  transcriptFromProtocol?: boolean;
}

export function reduceSession(state: SessionState, frame: Frame, options: ReduceSessionOptions = {}): SessionState {
  // Usage is read before the transcript filter below because a session whose
  // transcript the protocol owns still bills for its messages.
  return reduceFrame(applyLiveUsage(state, frame), frame, options);
}

function reduceFrame(state: SessionState, frame: Frame, options: ReduceSessionOptions): SessionState {
  const type = asString(frame.type);
  if (options.transcriptFromProtocol && TRANSCRIPT_FRAMES.has(type)) {
    if (type === 'tool_execution_start') {
      const active = toolEntryFromStart(frame, `active:${asString(frame.toolCallId)}`);
      const activeTools = [...state.activeTools.filter((entry) => entry.toolCallId !== active.toolCallId), active];
      return { ...state, activeTools, toolsThisRun: state.toolsThisRun + 1 };
    }
    if (type === 'tool_execution_end') {
      const toolCallId = asString(frame.toolCallId);
      return { ...state, activeTools: state.activeTools.filter((entry) => entry.toolCallId !== toolCallId) };
    }
    return state;
  }

  switch (type) {
    case 'replay':
      return isRecord(frame.frame) ? reduceSession(state, frame.frame, options) : state;

    case 'compaction_start':
      return state.compacting ? state : { ...state, compacting: true };

    case 'compaction_end':
      return state.compacting ? { ...state, compacting: false } : state;

    case 'agent_start':
      return {
        ...state,
        activeTools: [],
        streaming: state.lifecycle === null ? true : state.lifecycle.operation !== null,
        settled: false,
        toolsThisRun: 0,
      };

    case 'message_start':
    case 'message_update': {
      const event = isRecord(frame.assistantMessageEvent) ? frame.assistantMessageEvent : undefined;
      const message = isRecord(frame.message)
        ? frame.message
        : event?.type === 'start' && isRecord(event.partial)
          ? event.partial
          : undefined;
      if (message?.role !== undefined && message.role !== 'assistant') return state;
      const timestamp = asNumber(message?.timestamp);
      const model = typeof message?.model === 'string' ? message.model : undefined;
      if (type === 'message_start' && timestamp !== null) {
        const previous = state.entries.findLast((entry) => entry.kind === 'assistant' && entry.timestamp !== undefined);
        if (previous?.kind === 'assistant' && previous.timestamp !== undefined) {
          if (
            previous.timestamp > timestamp ||
            (previous.timestamp === timestamp && (!model || !previous.model || previous.model === model))
          )
            return state;
          // A newer start belongs to a new bubble, even if completion was delayed.
          if (previous.streaming && previous.timestamp < timestamp) state = closeAssistant(state, undefined);
        }
      }
      if (message && (typeof message.content === 'string' || Array.isArray(message.content))) {
        const opened = openAssistant(state);
        return replaceTail(opened.state, {
          ...opened.entry,
          ...(timestamp === null ? {} : { timestamp }),
          ...(model === undefined ? {} : { model }),
          text: textFromContent(message.content),
          thinking: thinkingFromContent(Array.isArray(message.content) ? message.content.filter(isRecord) : []),
        });
      }
      return isRecord(frame.assistantMessageEvent) ? applyAssistantDelta(state, frame.assistantMessageEvent) : state;
    }

    case 'message_end': {
      if (isRecord(frame.message) && frame.message.role !== undefined && frame.message.role !== 'assistant')
        return state;
      const id = asString(frame.entryId);
      if (id && state.entries.some((item) => item.id === id)) return state;
      const failure = assistantFailureText(frame.message);
      if (id && failure === ANTIGRAVITY_OVERFLOW && state.restoredIds.includes(id)) return state;
      const failedTimestamp = isRecord(frame.message) && failure ? asNumber(frame.message.timestamp) : null;
      if (
        !id &&
        failedTimestamp !== null &&
        state.entries.some((item) => item.kind === 'assistant' && !item.streaming && item.timestamp === failedTimestamp)
      )
        return state;
      if (failure && !state.entries.some((item) => item.kind === 'assistant' && item.streaming))
        state = openAssistant(state).state;
      const draft = state.entries.findLast((item) => item.kind === 'assistant' && item.streaming);
      const closed = closeAssistant(state, frame.message);
      if (!draft) return closed;
      const entries = id
        ? closed.entries.map((item) => (item.id === draft.id ? { ...item, id } : item))
        : closed.entries;
      return { ...closed, entries: settleModelAttempts(entries) };
    }

    case 'tool_execution_start':
      return applyToolStart(state, frame);

    case 'tool_execution_update':
      return updateTool(state, asString(frame.toolCallId), {
        result: toolResult(frame.partialResult),
        output: textFromContent(isRecord(frame.partialResult) ? frame.partialResult.content : undefined),
      });

    case 'tool_execution_end':
      return updateTool(state, asString(frame.toolCallId), {
        result: toolResult(frame.result),
        output: textFromContent(isRecord(frame.result) ? frame.result.content : undefined),
        isError: frame.isError === true,
        running: false,
      });

    case 'agent_settled': {
      const closed = options.transcriptFromProtocol ? state : closeAssistant(state, undefined);
      const timestamp = asNumber(frame.timestamp) ?? undefined;
      const id = typeof frame.runId === 'string' ? `settled:${frame.runId}` : `s${closed.nextId}`;
      const marked = closed.entries.some((entry) => entry.id === id)
        ? closed
        : withChronologicalEntry(closed, {
            kind: 'settled',
            id,
            tools: closed.toolsThisRun,
            ...(typeof frame.runId === 'string' && frame.runId ? { turnId: frame.runId } : {}),
            ...(Array.isArray(frame.entryIds)
              ? { entryIds: frame.entryIds.filter((id): id is string => typeof id === 'string') }
              : {}),
            ...(timestamp === undefined ? {} : { timestamp }),
          });
      return {
        ...marked,
        activeTools: [],
        dialog: null,
        streaming: state.lifecycle === null ? false : state.lifecycle.operation !== null,
        settled: state.lifecycle === null ? true : state.lifecycle.operation === null,
      };
    }

    case 'queue_update': {
      if (state.lifecycle !== null) return state;
      const steering = Array.isArray(frame.steering) ? frame.steering : [];
      const followUp = Array.isArray(frame.followUp) ? frame.followUp : [];
      const queue = [
        ...steering.map((entry) => ({ text: asString(entry), delivery: 'steer' as const })),
        ...followUp.map((entry) => ({ text: asString(entry), delivery: 'followUp' as const })),
      ]
        .map((entry, index) => ({ kind: 'queued' as const, id: `queue-${index}`, ...entry }))
        .filter((entry) => entry.text.length > 0);
      return replaceQueuedEntries(state, queue);
    }

    case 'extension_ui_request': {
      // Agent notifications carry the outcome a TUI user would see (a mode
      // switch pending a relaunch, a refused action); dropping them reads as
      // the agent doing nothing.
      if (frame.method === 'notify') {
        const text = asString(frame.message, '');
        if (text === '') return state;
        return withEntry(state, {
          kind: 'notice',
          id: `n${state.nextId}`,
          text,
          tone: frame.notifyType === 'error' ? 'error' : 'info',
        });
      }
      return applyDialog(state, frame);
    }

    // Hub-synthesized when any tab answers a dialog: closes it on other live
    // tabs, and on backlog replays keeps an answered request from reopening.
    case DIALOG_ANSWERED_TYPE:
      return state.dialog && state.dialog.id === asString(frame.id) ? clearDialog(state) : state;

    // Pi announces a thinking level it switched on its own behalf: plan mode
    // applying its configured effort, or the /effort command. state.agent is
    // otherwise written only by a get_state this page asked for, so without
    // this the chip keeps whatever the last request reported.
    case 'fast_mode_changed':
      return typeof frame.enabled === 'boolean' ? { ...state, fastMode: frame.enabled } : state;

    case 'agent_lock_changed':
      return typeof frame.locked === 'boolean' ? { ...state, agentLocked: frame.locked } : state;

    case 'thinking_level_changed': {
      if (state.agent === null) return state;
      const level = asString(frame.level, state.agent.thinkingLevel);
      return { ...state, agent: { ...state.agent, thinkingLevel: level } };
    }

    // Journaled composition and notifications apply independently of protocol-owned messages.
    case 'entry_appended': {
      const entry = isRecord(frame.entry) ? frame.entry : undefined;
      if (!entry) return state;
      const notification = parsePoNotificationEntry(frame);
      if (notification) {
        if (state.restoredIds.includes(notification.entryId)) return state;
        const timestamp = asNumber(entry.timestamp) ?? undefined;
        const next = withChronologicalEntry(state, {
          kind: 'notice',
          id: notification.entryId,
          text: notification.data.body,
          tone: notification.data.level === 'error' ? 'error' : 'info',
          ...(notification.data.ref ? { ref: notification.data.ref } : {}),
          ...(timestamp === undefined ? {} : { timestamp }),
        });
        return { ...next, restoredIds: [...next.restoredIds, notification.entryId] };
      }
      if (entry.type === 'custom' && entry.customType === SETTINGS_SWITCH_ENTRY_TYPE) {
        const completed = parseCompletedSwitchEntry(entry);
        if (
          !completed ||
          state.entries.some(
            (existing) =>
              existing.id === completed.id ||
              (completed.sourceEntryId !== undefined && existing.sourceEntryId === completed.sourceEntryId),
          )
        )
          return state;
        return withChronologicalEntry(state, completed);
      }
      if (entry.type === 'custom' && entry.customType === MODE_ENTRY_TYPE) {
        const data = isRecord(entry.data) ? entry.data : undefined;
        if (!data || !Array.isArray(data.modes)) return state;
        return { ...state, modes: data as unknown as ModeProjection };
      }
      if (entry.type === 'custom' && entry.customType === CONTEXT_ENTRY_TYPE) {
        const data = isRecord(entry.data) ? entry.data : undefined;
        if (!data || !Array.isArray(data.groups)) return state;
        return applyContextSelection(state, data as unknown as ContextProjection);
      }
      // Pi has no wire event for a model an extension chose, so the runtime
      // journals one. Guarded on agent because a get_state has to have named
      // the rest of the facts before a model can be swapped into them.
      if (entry.type === 'custom' && entry.customType === AGENT_MODEL_ENTRY_TYPE) {
        const data = isRecord(entry.data) ? entry.data : undefined;
        if (!data || state.agent === null) return state;
        const id = asString(data.id, '');
        const provider = asString(data.provider, '');
        if (id === '' || provider === '') return state;
        return { ...state, agent: { ...state.agent, model: id, provider } };
      }
      // Folded in journal order, never collapsed: assistant messages are stamped
      // with whatever was current when they were created, so a switch leaves the
      // messages before it attributed to the persona that wrote them.
      if (entry.type === 'custom' && entry.customType === PROFILE_IDENTITY_ENTRY_TYPE) {
        const data = isRecord(entry.data) ? entry.data : undefined;
        if (data?.profile === null) {
          if (state.profileIdentity === null && state.profileIdentityKnown) return state;
          return { ...state, profileIdentity: null, profileIdentityKnown: true };
        }
        const profile = asString(data?.profile, '');
        if (profile === '') return state;
        const name = asString(data?.name, '');
        const icon = asString(data?.icon, '');
        const nextName = name === '' ? undefined : name;
        const nextIcon = icon === '' ? undefined : icon;
        if (
          state.profileIdentityKnown &&
          state.profileIdentity !== null &&
          state.profileIdentity.profile === profile &&
          state.profileIdentity.name === nextName &&
          state.profileIdentity.icon === nextIcon
        ) {
          return state;
        }
        return {
          ...state,
          profileIdentityKnown: true,
          profileIdentity: {
            profile,
            ...(nextName === undefined ? {} : { name: nextName }),
            ...(nextIcon === undefined ? {} : { icon: nextIcon }),
          },
        };
      }
      if (entry.type === 'custom' && entry.customType === 'po.agent-settled') {
        const data = isRecord(entry.data) ? entry.data : {};
        const id = `settled:${asString(data.runId)}`;
        const entryIds = Array.isArray(data.entryIds)
          ? data.entryIds.filter((id): id is string => typeof id === 'string')
          : undefined;
        if (state.entries.some((item) => item.id === id)) {
          return entryIds === undefined
            ? state
            : {
                ...state,
                entries: state.entries.map((item) =>
                  item.id === id && item.kind === 'settled'
                    ? { ...item, entryIds, turnId: asString(data.runId) }
                    : item,
                ),
              };
        }
        return withChronologicalEntry(state, {
          kind: 'settled',
          id,
          tools: asNumber(data.tools) ?? 0,
          ...(asString(data.runId) ? { turnId: asString(data.runId) } : {}),
          ...(Array.isArray(data.entryIds)
            ? { entryIds: data.entryIds.filter((id): id is string => typeof id === 'string') }
            : {}),
          timestamp: asNumber(data.timestamp) ?? asNumber(entry.timestamp) ?? undefined,
        });
      }
      // A journalled user message is a transcript entry the protocol already
      // publishes; the catalog above is Po's own and always applies.
      const next = stampLiveToolFields(
        options.transcriptFromProtocol ? rememberJournalEntry(state, entry) : applyJournalEntry(state, entry),
        entry,
        frame,
      );
      // The placed steer and its pending row swap in this one step, so the message never shows twice or not at all.
      return typeof entry.submissionId === 'string' ? placeSteer(next, entry.submissionId) : next;
    }

    case 'response':
      return applyResponse(state, frame);

    case 'error':
    case 'extension_error': {
      const authExpired = frame.type === 'error' && frame.code === 'provider_auth_expired';
      const text = asString(frame.message ?? frame.error, 'The agent reported an error.');
      const submissionId = typeof frame.submissionId === 'string' ? frame.submissionId : undefined;
      // A settled submission may be reported by both the runtime and the client.
      // Never merge different attempts just because the error text matches.
      if (submissionId && frame.type === 'error') {
        const detail = text.replace(/^Error: /, '');
        if (
          state.entries.some(
            (entry) =>
              entry.kind === 'notice' &&
              entry.tone === 'error' &&
              entry.submissionId === submissionId &&
              Boolean(entry.authExpired) === authExpired &&
              entry.text.replace(/^Error: /, '') === detail,
          )
        )
          return state;
      }
      return withEntry(state, {
        kind: 'notice',
        id: `n${state.nextId}`,
        text: text.includes(ANTIGRAVITY_LIMIT) ? ANTIGRAVITY_OVERFLOW : text,
        tone: 'error',
        ...(authExpired ? { authExpired: true as const } : {}),
        ...(submissionId ? { submissionId } : {}),
      });
    }

    default:
      return state;
  }
}

/** Records the prompt locally, because Pi does not echo it back as an event. */
export function appendUserPrompt(state: SessionState, text: string, images: UserImage[] = []): SessionState {
  const id = `u${state.nextId}`;
  const entry: UserEntry = { kind: 'user', id, text, ...(images.length > 0 ? { images } : {}) };
  return withPendingUser(withEntry(state, entry), id, text, images);
}

/** A follow-up waits for the current run, so it is marked rather than shown as sent. */
export function appendQueued(state: SessionState, text: string, images: UserImage[] = []): SessionState {
  const id = `q${state.nextId}`;
  const entry: QueuedEntry = {
    kind: 'queued',
    id,
    text,
    delivery: 'followUp',
    ...(images.length > 0 ? { images } : {}),
  };
  return withPendingUser(withEntry(state, entry), id, text, images);
}

// ponytail: remembers the last 32 placed steers; an older lifecycle frame than that could resurrect one.
const PLACED_STEER_MEMORY = 32;

/** Drops a steer's pending row once its journal entry lands, and remembers it against older lifecycle frames. */
function placeSteer(state: SessionState, submissionId: string): SessionState {
  if (state.placedSteers.includes(submissionId)) return state;
  return {
    ...state,
    pendingSteers: state.pendingSteers.filter((entry) => entry.id !== `steer:${submissionId}`),
    placedSteers: [...state.placedSteers, submissionId].slice(-PLACED_STEER_MEMORY),
  };
}

/** Uses server IDs as-is: equal text or a snapshot revision is not an item identity. */
export function replaceQueuedEntries(state: SessionState, queue: readonly QueuedEntry[]): SessionState {
  return {
    ...state,
    entries: [...state.entries.filter((entry) => entry.kind !== 'queued'), ...queue],
  };
}

/** Removes queued rows and their reconciliation records after Pi clears the queue. */
export function clearQueuedEntries(state: SessionState): SessionState {
  const queuedIds = new Set(state.entries.filter((entry) => entry.kind === 'queued').map((entry) => entry.id));
  return {
    ...state,
    entries: state.entries.filter((entry) => entry.kind !== 'queued'),
    pendingUserEntries: state.pendingUserEntries.filter((entry) => !queuedIds.has(entry.id)),
  };
}

/** Removes one queued row and the optimistic reconciliation record tied to it. */
export function removeQueuedEntry(state: SessionState, id: string): SessionState {
  return {
    ...state,
    entries: state.entries.filter((entry) => entry.kind !== 'queued' || entry.id !== id),
    pendingUserEntries: state.pendingUserEntries.filter((entry) => entry.id !== id),
  };
}
export function clearDialog(state: SessionState): SessionState {
  const { dialogPendingId: _pending, dialogError: _error, ...rest } = state;
  return { ...rest, dialog: null };
}

export interface DurableWindowRecord {
  readonly entry: unknown;
  readonly activityGroupId?: string;
  /** Durable journal sequence of this record. */
  readonly seq?: number;
  readonly ordinalBase?: 'start' | 'unknown';
  /** Run ordinals by tool call id, shared by every record of one run. */
  readonly ordinals?: Readonly<Record<string, number>>;
}

type ToolChunkFields = Pick<TimelineEntry, 'seq' | 'ordinal' | 'ordinalBase'>;

/** The chunk-key fields a tool card takes from the record that carries it. */
function toolChunkFields(
  meta: Pick<DurableWindowRecord, 'seq' | 'ordinalBase' | 'ordinals'> | undefined,
  toolCallId: string,
): ToolChunkFields {
  if (!meta) return {};
  const ordinal = meta.ordinalBase === 'start' ? meta.ordinals?.[toolCallId] : undefined;
  return {
    ...(meta.seq === undefined ? {} : { seq: meta.seq }),
    ...(meta.ordinalBase === undefined ? {} : { ordinalBase: meta.ordinalBase }),
    ...(ordinal === undefined ? {} : { ordinal }),
  };
}

/** Keeps the introducing record's `seq` and any ordinal already known when a later record updates a card. */
function mergeToolChunkFields(existing: TimelineEntry, next: ToolChunkFields): ToolChunkFields {
  return {
    ...next,
    ...(existing.seq === undefined ? {} : { seq: existing.seq }),
    ...(existing.ordinal === undefined ? {} : { ordinal: existing.ordinal }),
    ...(existing.ordinalBase === undefined ? {} : { ordinalBase: existing.ordinalBase }),
  };
}

function frameChunkMeta(frame: Frame): Pick<DurableWindowRecord, 'seq' | 'ordinalBase' | 'ordinals'> | undefined {
  const seq = typeof frame.seq === 'number' && Number.isSafeInteger(frame.seq) ? frame.seq : undefined;
  const ordinalBase = frame.ordinalBase === 'start' || frame.ordinalBase === 'unknown' ? frame.ordinalBase : undefined;
  const ordinals = isRecord(frame.ordinals)
    ? Object.fromEntries(
        Object.entries(frame.ordinals).filter((pair): pair is [string, number] => typeof pair[1] === 'number'),
      )
    : undefined;
  if (seq === undefined && ordinalBase === undefined && ordinals === undefined) return undefined;
  return {
    ...(seq === undefined ? {} : { seq }),
    ...(ordinalBase === undefined ? {} : { ordinalBase }),
    ...(ordinals === undefined ? {} : { ordinals }),
  };
}

/** Stamps a live journal record's group, `seq` and ordinals onto the tool cards it names. */
function stampLiveToolFields(state: SessionState, entry: Record<string, unknown>, frame: Frame): SessionState {
  const meta = frameChunkMeta(frame);
  const groupId = typeof frame.activityGroupId === 'string' ? frame.activityGroupId : undefined;
  if (!meta && groupId === undefined) return state;
  const message = isRecord(entry.message) ? entry.message : undefined;
  if (!message) return state;
  const callIds = new Set<string>();
  if (message.role === 'toolResult' && typeof message.toolCallId === 'string') callIds.add(message.toolCallId);
  if (message.role === 'assistant' && Array.isArray(message.content))
    for (const block of message.content)
      if (isRecord(block) && block.type === 'toolCall' && typeof block.id === 'string') callIds.add(block.id);
  if (callIds.size === 0) return state;
  let changed = false;
  const entries = state.entries.map((item) => {
    if (item.kind !== 'tool' || !callIds.has(item.toolCallId)) return item;
    const fields = mergeToolChunkFields(item, toolChunkFields(meta, item.toolCallId));
    const activityGroupId = item.activityGroupId ?? groupId;
    if (
      fields.seq === item.seq &&
      fields.ordinal === item.ordinal &&
      fields.ordinalBase === item.ordinalBase &&
      activityGroupId === item.activityGroupId
    )
      return item;
    changed = true;
    return {
      ...item,
      ...fields,
      ...(activityGroupId === undefined ? {} : { activityGroupId }),
    };
  });
  return changed ? { ...state, entries } : state;
}

export interface FoldDurableWindowOptions {
  readonly baseState: SessionState;
  readonly previousEntries: readonly TimelineEntry[];
  readonly contextEntries: readonly unknown[];
  readonly records: readonly DurableWindowRecord[];
  readonly projections: readonly Record<string, unknown>[];
  readonly liveFrames: readonly Record<string, unknown>[];
  readonly atLatest: boolean;
  readonly liveToolIds?: ReadonlySet<string>;
}

function sameStringArray(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function sameProfileIdentity(a: ProfileIdentity | null | undefined, b: ProfileIdentity | null | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.profile === b.profile && a.name === b.name && a.icon === b.icon;
}

function sameSender(a: UserEntry['sender'] | undefined, b: UserEntry['sender'] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.kind === b.kind && a.id === b.id && a.name === b.name;
}

function sameTimelineEntry(a: TimelineEntry, b: TimelineEntry): boolean {
  if (a === b) return true;
  if (
    a.kind !== b.kind ||
    a.id !== b.id ||
    a.timestamp !== b.timestamp ||
    a.turnId !== b.turnId ||
    a.sourceEntryId !== b.sourceEntryId ||
    a.activityGroupId !== b.activityGroupId ||
    a.seq !== b.seq ||
    a.ordinal !== b.ordinal ||
    a.ordinalBase !== b.ordinalBase ||
    !sameStringArray(a.sourceEntryIds, b.sourceEntryIds)
  ) {
    return false;
  }
  switch (a.kind) {
    case 'user': {
      const other = b as UserEntry;
      return (
        a.text === other.text &&
        a.pending === other.pending &&
        sameSender(a.sender, other.sender) &&
        (a.images?.length ?? 0) === (other.images?.length ?? 0) &&
        (a.images === other.images || JSON.stringify(a.images) === JSON.stringify(other.images))
      );
    }
    case 'assistant': {
      const other = b as AssistantEntry;
      return (
        a.text === other.text &&
        a.thinking === other.thinking &&
        a.streaming === other.streaming &&
        a.model === other.model &&
        a.promptOverflow === other.promptOverflow &&
        a.attemptFailed === other.attemptFailed &&
        a.authExpired === other.authExpired &&
        a.submissionId === other.submissionId &&
        sameProfileIdentity(a.identity, other.identity)
      );
    }
    case 'tool': {
      const other = b as ToolEntry;
      return (
        a.toolCallId === other.toolCallId &&
        a.name === other.name &&
        a.argSummary === other.argSummary &&
        a.output === other.output &&
        a.isError === other.isError &&
        a.running === other.running &&
        (a.args === other.args || JSON.stringify(a.args) === JSON.stringify(other.args)) &&
        (a.result === other.result || JSON.stringify(a.result) === JSON.stringify(other.result))
      );
    }
    case 'notice': {
      const other = b as NoticeEntry;
      return (
        a.text === other.text &&
        a.tone === other.tone &&
        a.authExpired === other.authExpired &&
        a.submissionId === other.submissionId &&
        a.ref?.kind === other.ref?.kind &&
        a.ref?.id === other.ref?.id
      );
    }
    case 'intercom': {
      const other = b as IntercomEntry;
      return (
        a.text === other.text &&
        a.intent === other.intent &&
        a.name === other.name &&
        a.seed === other.seed &&
        a.role === other.role
      );
    }
    case 'settled': {
      const other = b as SettledEntry;
      return a.tools === other.tools && sameStringArray(a.entryIds, other.entryIds);
    }
    case 'initiative': {
      const other = b as InitiativeEntry;
      return a.slot === other.slot && a.thought === other.thought;
    }
    case 'switch': {
      const other = b as SwitchEntry;
      return (
        a.switchId === other.switchId &&
        JSON.stringify(a.from) === JSON.stringify(other.from) &&
        JSON.stringify(a.to) === JSON.stringify(other.to)
      );
    }
    case 'queued': {
      const other = b as QueuedEntry;
      return (
        a.text === other.text &&
        a.delivery === other.delivery &&
        a.scheduling === other.scheduling &&
        a.settingsMismatch === other.settingsMismatch &&
        JSON.stringify(a.displayedRevisions) === JSON.stringify(other.displayedRevisions) &&
        a.disposition === other.disposition
      );
    }
  }
}

/**
 * Linear O(N) fold of a retained durable transcript window into a single SessionState commit.
 * Maintains O(1) entry/tool maps, reconciles detached tool states, and reuses unchanged entry references.
 */
export function foldDurableWindow(options: FoldDurableWindowOptions): SessionState {
  let state: SessionState = options.baseState;
  const entries: TimelineEntry[] = [];
  const restoredIds: string[] = [];
  const restoredSet = new Set<string>();
  const entryIndexById = new Map<string, number>();
  const toolIndexByCallId = new Map<string, number>();
  const transcriptTurnIds: Record<string, string> = {};
  const transcriptIdentities: Record<string, RecordedTranscriptIdentity> = {};
  let nextId = state.nextId;

  const pushEntry = (entry: TimelineEntry): void => {
    const idx = entries.length;
    entries.push(entry);
    entryIndexById.set(entry.id, idx);
    if (entry.kind === 'tool') toolIndexByCallId.set(entry.toolCallId, idx);
    nextId += 1;
  };

  const applyRecord = (raw: unknown, meta: DurableWindowRecord | undefined): void => {
    if (!isRecord(raw)) return;
    const activityGroupId = meta?.activityGroupId;
    const frame: Frame = { type: 'entry_appended', entry: raw };
    const notification = parsePoNotificationEntry(frame);
    if (notification) {
      if (restoredSet.has(notification.entryId)) return;
      restoredSet.add(notification.entryId);
      restoredIds.push(notification.entryId);
      const timestamp = asNumber(raw.timestamp) ?? undefined;
      pushEntry({
        kind: 'notice',
        id: notification.entryId,
        text: notification.data.body,
        tone: notification.data.level === 'error' ? 'error' : 'info',
        ...(notification.data.ref ? { ref: notification.data.ref } : {}),
        ...(timestamp === undefined ? {} : { timestamp }),
        ...(activityGroupId === undefined ? {} : { activityGroupId }),
      });
      return;
    }
    if (raw.type === 'custom') {
      // A completed receipt is a history row at its durable position; other phases stay live-only.
      if (raw.customType === SETTINGS_SWITCH_ENTRY_TYPE) {
        const completed = parseCompletedSwitchEntry(raw);
        if (completed && !entryIndexById.has(completed.id))
          pushEntry(activityGroupId === undefined ? completed : { ...completed, activityGroupId });
        return;
      }
      if (
        raw.customType === MODE_ENTRY_TYPE ||
        raw.customType === CONTEXT_ENTRY_TYPE ||
        raw.customType === AGENT_MODEL_ENTRY_TYPE ||
        raw.customType === PROFILE_IDENTITY_ENTRY_TYPE
      ) {
        state = reduceSession(state, frame);
        return;
      }
      if (raw.customType === 'po.agent-settled') {
        const data = isRecord(raw.data) ? raw.data : {};
        const runId = asString(data.runId);
        const id = `settled:${runId}`;
        const entryIds = Array.isArray(data.entryIds)
          ? data.entryIds.filter((item): item is string => typeof item === 'string')
          : undefined;
        const existingIndex = entryIndexById.get(id);
        if (existingIndex !== undefined) {
          const existing = entries[existingIndex];
          if (existing?.kind === 'settled' && entryIds !== undefined) {
            entries[existingIndex] = { ...existing, entryIds, turnId: runId };
          }
          return;
        }
        pushEntry({
          kind: 'settled',
          id,
          tools: asNumber(data.tools) ?? 0,
          ...(runId ? { turnId: runId } : {}),
          ...(entryIds ? { entryIds } : {}),
          timestamp: asNumber(data.timestamp) ?? asNumber(raw.timestamp) ?? undefined,
        });
        return;
      }
      return;
    }
    if (raw.type !== 'message' || !isRecord(raw.message)) return;
    const id = asString(raw.id);
    if (id === '' || restoredSet.has(id)) return;
    restoredSet.add(id);
    restoredIds.push(id);
    const message = raw.message;
    const role = asString(message.role);
    const timestamp = asNumber(raw.timestamp) ?? asNumber(message.timestamp) ?? undefined;
    const turnId = asString(raw.turnId);
    if (turnId) transcriptTurnIds[id] = turnId;
    const content =
      typeof message.content === 'string'
        ? [{ type: 'text', text: message.content }]
        : Array.isArray(message.content)
          ? message.content.filter(isRecord)
          : [];

    if (role === 'custom') {
      if (message.customType === ATTRIBUTED_INPUT_TYPE) {
        const text = textFromContent(content);
        const images = imagesFromContent(content);
        if (text || images.length > 0) {
          const sender = inputSender(message.details);
          pushEntry({
            kind: 'user',
            id,
            text,
            ...(timestamp === undefined ? {} : { timestamp }),
            ...(sender ? { sender } : {}),
            ...(images.length > 0 ? { images } : {}),
            ...(turnId ? { turnId } : {}),
          });
        }
      } else if (message.customType === INTERCOM_MESSAGE_TYPE) {
        for (const entry of intercomEntries(message.details, id)) {
          pushEntry({
            ...entry,
            ...(timestamp === undefined ? {} : { timestamp }),
            ...(turnId ? { turnId } : {}),
          });
        }
      } else if (message.customType === 'po-codemode-finished' && message.display === true) {
        const details = isRecord(message.details) ? message.details : undefined;
        const result = toolResult(details?.result);
        if (
          result?.content.some(
            (block) =>
              isRecord(block) &&
              block.type === 'image' &&
              isSupportedImageMimeType(asString(block.mimeType)) &&
              (asString(block.data) !== '' || (isRecord(block.ref) && typeof block.ref.entryId === 'string')),
          )
        ) {
          pushEntry({
            ...toolEntryFromStart({ toolCallId: `background-exec:${id}`, toolName: 'exec' }, id),
            ...toolChunkFields(meta, `background-exec:${id}`),
            ...(timestamp === undefined ? {} : { timestamp }),
            result: { content: result.content, details: null },
            output: textFromContent(result.content),
            isError: details?.status !== 'completed',
            running: false,
            ...(turnId ? { turnId } : {}),
            ...(activityGroupId === undefined ? {} : { activityGroupId }),
          });
        }
      } else if (message.customType === WAKE_NUDGE_TYPE) {
        const initiative = message.display === false ? undefined : parseWakeInitiative(message.details);
        if (initiative) {
          pushEntry({
            kind: 'initiative',
            id,
            slot: initiative.slot,
            ...(initiative.thought === undefined ? {} : { thought: initiative.thought }),
            sourceEntryId: id,
            ...(timestamp === undefined ? {} : { timestamp }),
            ...(turnId ? { turnId } : {}),
            ...(activityGroupId === undefined ? {} : { activityGroupId }),
          });
        }
      } else if (isRecord(message.details) && typeof message.details.notice === 'string') {
        const text = message.details.notice.trim();
        if (text) {
          pushEntry({
            kind: 'notice',
            id,
            text,
            tone: 'info',
            ...(timestamp === undefined ? {} : { timestamp }),
            ...(turnId ? { turnId } : {}),
            ...(activityGroupId === undefined ? {} : { activityGroupId }),
          });
        }
      }
    } else if (role === 'user') {
      const text = textFromContent(content);
      const images = imagesFromContent(content);
      if (text || images.length > 0) {
        pushEntry({
          kind: 'user',
          id,
          text,
          ...(timestamp === undefined ? {} : { timestamp }),
          ...(images.length > 0 ? { images } : {}),
          ...(turnId ? { turnId } : {}),
        });
      }
    } else if (role === 'assistant') {
      const observed = observeJournalIdentity(state);
      if (!Object.hasOwn(transcriptIdentities, id)) transcriptIdentities[id] = observed;
      const model = typeof message.model === 'string' ? message.model : undefined;
      const result = assistantResult(message, textFromContent(content), thinkingFromContent(content));
      const { text, thinking } = result;
      if ((text || thinking) && !entryIndexById.has(id)) {
        const assistant: AssistantEntry & {
          timestamp?: number;
          turnId?: string;
          activityGroupId?: string;
        } = {
          kind: 'assistant',
          id,
          ...(timestamp === undefined ? {} : { timestamp }),
          ...(model === undefined ? {} : { model }),
          ...result,
          streaming: false,
          ...(state.profileIdentity === null ? {} : { identity: state.profileIdentity }),
          ...(turnId ? { turnId } : {}),
          ...(activityGroupId === undefined ? {} : { activityGroupId }),
        };
        pushEntry(applyRecordedIdentity(assistant, observed));
      }
      for (const block of content) {
        if (block.type !== 'toolCall') continue;
        const toolCallId = asString(block.id);
        const existingIndex = toolIndexByCallId.get(toolCallId);
        if (existingIndex !== undefined) {
          const existing = entries[existingIndex] as ToolEntry & TimelineEntry;
          const args = isRecord(block.arguments) ? block.arguments : {};
          entries[existingIndex] = {
            ...existing,
            name: asString(block.name, existing.name || 'tool'),
            ...(Object.keys(existing.args).length === 0 && Object.keys(args).length > 0
              ? { args, argSummary: summariseArgs(block.arguments) }
              : {}),
            sourceEntryId: id,
            ...(turnId ? { turnId } : {}),
            ...mergeToolChunkFields(existing, toolChunkFields(meta, toolCallId)),
            ...(activityGroupId === undefined
              ? {}
              : {
                  activityGroupId: existing.activityGroupId ?? activityGroupId,
                }),
          };
          continue;
        }
        pushEntry({
          kind: 'tool',
          id: `tool:${toolCallId}`,
          sourceEntryId: id,
          ...(timestamp === undefined ? {} : { timestamp }),
          toolCallId,
          name: asString(block.name, 'tool'),
          args: isRecord(block.arguments) ? block.arguments : {},
          argSummary: summariseArgs(block.arguments),
          result: null,
          output: '',
          isError: false,
          running: true,
          ...(turnId ? { turnId } : {}),
          ...toolChunkFields(meta, toolCallId),
          ...(activityGroupId === undefined ? {} : { activityGroupId }),
        });
      }
    } else if (role === 'toolResult') {
      const toolCallId = asString(message.toolCallId);
      const existingIndex = toolIndexByCallId.get(toolCallId);
      if (existingIndex !== undefined) {
        const existing = entries[existingIndex] as ToolEntry & TimelineEntry;
        const sourceEntryIds = existing.sourceEntryIds?.includes(id)
          ? existing.sourceEntryIds
          : [...(existing.sourceEntryIds ?? []), id];
        entries[existingIndex] = {
          ...existing,
          result: { content, details: message.details },
          output: textFromContent(content),
          isError: message.isError === true,
          running: false,
          sourceEntryIds,
          ...mergeToolChunkFields(existing, toolChunkFields(meta, toolCallId)),
          ...(activityGroupId === undefined ? {} : { activityGroupId: existing.activityGroupId ?? activityGroupId }),
        };
      } else if (toolCallId !== '') {
        pushEntry({
          kind: 'tool',
          id: `tool:${toolCallId}`,
          sourceEntryId: id,
          sourceEntryIds: [id],
          ...(timestamp === undefined ? {} : { timestamp }),
          toolCallId,
          name: asString(message.toolName, 'tool'),
          args: {},
          argSummary: '',
          result: { content, details: message.details },
          output: textFromContent(content),
          isError: message.isError === true,
          running: false,
          ...(turnId ? { turnId } : {}),
          ...toolChunkFields(meta, toolCallId),
          ...(activityGroupId === undefined ? {} : { activityGroupId }),
        });
      }
    }

    if (typeof raw.submissionId === 'string') {
      state = placeSteer(state, raw.submissionId);
    }
  };

  for (const entry of options.contextEntries) applyRecord(entry, undefined);
  for (const record of options.records) applyRecord(record.entry, record);

  // Reconcile detached or already-superseded running tool cards so historical windows never spin forever.
  let seenLaterNonTool = false;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;
    if (entry.kind === 'tool') {
      if (entry.running && (!options.atLatest || seenLaterNonTool)) {
        entries[i] = { ...entry, running: false };
      }
    } else if (entry.kind === 'user' || entry.kind === 'settled' || (entry.kind === 'assistant' && entry.text.trim())) {
      seenLaterNonTool = true;
    }
  }

  state = {
    ...state,
    entries: settleModelAttempts(entries),
    nextId,
    restoredIds,
    transcriptTurnIds,
    transcriptIdentities,
  };

  for (const frame of options.projections) state = reduceSession(state, frame);
  for (const frame of options.liveFrames) state = reduceSession(state, frame);

  // Reuse unchanged TimelineEntry object references from the previous window commit.
  if (options.previousEntries.length > 0 && state.entries.length > 0) {
    const previousById = new Map<string, TimelineEntry>();
    for (const prev of options.previousEntries) previousById.set(prev.id, prev);
    let reused = false;
    const stabilized = state.entries.map((entry) => {
      const prev = previousById.get(entry.id);
      if (prev && sameTimelineEntry(prev, entry)) {
        reused = true;
        return prev;
      }
      return entry;
    });
    if (reused) state = { ...state, entries: stabilized };
  }

  return state;
}
