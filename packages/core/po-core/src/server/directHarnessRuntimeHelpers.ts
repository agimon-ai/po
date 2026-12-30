import {
  Harness,
  type Conversation,
  type ConversationId,
  type Cursor,
  type EntryId,
  type EntryMetadata,
  type InboxItem,
  type InputEntry,
  type Registry,
  type Storage,
} from '@agimon-ai/po-agent';
import { humanInputProjection } from '@agimon-ai/po-agent/sessionFormat';
import { projectDurableEntries } from '@agimon-ai/po-agent/sessionFormat';
import { BACKGROUND_CONTEXT, type Context } from '@agimon-ai/po-contract/context';
import { type Message } from '@earendil-works/pi-ai';

import type { PoSessionStorage } from '../schemas/platform';
import type { JsonValue } from '../schemas/sessionProtocol';
import type { MetadataIndexReader } from '../services/durableMetadataIndex/type';
import { type HeldInput } from '../services/durableQueue';
import type { ResumeSnapshots } from '../services/durableResumeSnapshots/type';
import type { LaneProviderSession, ModelDispatchState } from '../services/modelDispatch/type';
import type { DirectHarnessRuntime, Entry, AgentMessage } from '../types/server/directHarnessRuntime';

/** Freeze the detached streaming snapshot, including nested tool-call arguments. */
export function freezeSnapshot<T>(value: T, size?: { bytes: number }): T {
  // An estimate of retained scalar storage, not a serialized copy of the message.
  if (size) size.bytes += typeof value === 'string' ? value.length * 2 : 8;
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeSnapshot(child, size);
    Object.freeze(value);
  }
  return value;
}

/** What a lane borrows from the main runtime of its Harness. */
export interface LaneAttachment {
  readonly harness: Harness;
  readonly storage: PoSessionStorage;
  readonly registry: Registry;
  readonly snapshots: ResumeSnapshots;
  readonly metadataIndex: MetadataIndexReader;
  readonly conversation: Conversation;
  /** Provider identities of lane conversations, whose model requests skip the main lane's guards. */
  readonly laneProviderSessions: Map<string, LaneProviderSession | null>;
  readonly ownerClosing: () => boolean;
  /** The conversation whose manual compaction holds the Harness-wide keep-nothing settings, if any. `clear` skips its summary. */
  readonly manualCompaction: { conversationId?: string; clear?: boolean };
}

/** One lane's changing facts. Every reader, model dispatch included, sees the same values. */
export interface LaneState extends ModelDispatchState {
  /** The storage failure that quarantined the lane. */
  failure: unknown;
  agentLocked: boolean;
}

export const AGENT_LOCKED_ERROR = 'The local agent is locked. Unlock it to start a turn.';
/** What the model reads in place of a summary after the person clears the context. */
export const CLEARED_SUMMARY =
  'The person cleared the conversation. Nothing before this point is available. Start fresh.';
/** The last prompt section, holding text whose key `systemPromptSections` did not list. */
export const UNLISTED_PROMPT_SECTION = 'po-unlisted';
/** Largest custom entry payload, in UTF-8 bytes. Every reader decodes a payload whole, so one entry must stay small. */
const MAX_CUSTOM_ENTRY_BYTES = 1024 * 1024;
export const PO_ENTRY_KIND = 'po.entry';
/** Diagnostic codes of the error results pi-durable writes for a tool call that never ran to completion. */
export const HARNESS_TOOL_CODES = new Set([
  'tool_unavailable',
  'invalid_arguments',
  'blocked',
  'interrupted',
  'restart_limit',
  'aborted',
  'abandoned',
]);
/** The entry and metadata a queued pi.inbox input carries into the held queue. */
export function heldEntry(item: { entry?: InputEntry; metadata?: unknown }): {
  entry?: InputEntry;
  metadata?: EntryMetadata;
} {
  return {
    ...(item.entry ? { entry: item.entry } : {}),
    ...(item.metadata ? { metadata: item.metadata as EntryMetadata } : {}),
  };
}
export type InternalDeliveryRecord = { message: AgentMessage; conversationId: number; metadata?: EntryMetadata };
type InboxContent = Extract<InboxItem, { mode: 'steer' | 'followUp' }>['content'];

/**
 * Drops tail text that earlier sessions committed to the transcript, so it can never outlive its mode. A later system
 * message that carried nothing else is dropped with it; the leading one always stays.
 */
export function withoutTailSections(messages: Message[], isTail: (key: string) => boolean): Message[] {
  return messages.flatMap((message, index) => {
    if (message.role !== 'system' || !message.sections || !Object.keys(message.sections).some(isTail)) return [message];
    const sections = Object.fromEntries(Object.entries(message.sections).filter(([key]) => !isTail(key)));
    const empty =
      !message.content && !Object.keys(sections).length && !message.toolsAdded?.length && !message.toolsRemoved?.length;
    return index > 0 && empty ? [] : [{ ...message, sections }];
  });
}
export function asHarnessError(error: unknown): Error {
  return error instanceof Error
    ? error
    : new Error(typeof error === 'string' ? error : 'Direct harness operation failed', { cause: error });
}

export function nativeId<T extends number>(id: string): T {
  const value = Number(id);
  if (!Number.isSafeInteger(value) || value < 0 || String(value) !== id)
    throw new Error(`Invalid durable identifier: ${id}`);
  return value as T;
}
export function json(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}
/**
 * A fixed category for a tool that threw, kept for telemetry: pi-durable turns the throw into text and drops the error.
 * The reason is the error's code (ENOENT, invalid_request) or class name, never its message.
 */
export function thrownToolFailure(error: unknown): {
  kind: string;
  reason: string;
  operation?: { kind: 'tool' | 'codemode'; name: string };
  code?: string;
  ran?: boolean;
  phase?: 'before' | 'after';
} {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  const name = error instanceof Error ? (error.name === 'Error' ? error.constructor.name : error.name) : 'NonError';
  const reason = typeof code === 'string' && code !== '' ? code : name;
  if (error instanceof Error && 'operation' in error && 'ran' in error && 'phase' in error) {
    const operation = error.operation;
    if (
      operation &&
      typeof operation === 'object' &&
      'kind' in operation &&
      'name' in operation &&
      (operation.kind === 'tool' || operation.kind === 'codemode') &&
      typeof operation.name === 'string' &&
      operation.name.length <= 256 &&
      typeof error.ran === 'boolean' &&
      (error.phase === 'before' || error.phase === 'after')
    )
      return {
        kind: error.ran ? 'review_failed' : 'blocked',
        reason,
        operation: { kind: operation.kind, name: operation.name },
        ...(typeof code === 'string' && code.length <= 256 ? { code } : {}),
        ran: error.ran,
        phase: error.phase,
      };
  }
  if (name === 'AbortError' || name === 'OperationCancelledError') return { kind: 'aborted', reason };
  if (name === 'TimeoutError' || code === 'ETIMEDOUT') return { kind: 'timeout', reason };
  if (code === 'ENOENT') return { kind: 'not_found', reason };
  if (code === 'EACCES' || code === 'EPERM') return { kind: 'permission', reason };
  return { kind: 'unknown', reason };
}
/** A custom entry payload as JSON, refused rather than truncated when it exceeds the entry byte cap. */
export function customEntryJson(customType: string, value: unknown): JsonValue {
  const serialized = JSON.stringify(value);
  // UTF-8 never takes fewer bytes than UTF-16 code units, so the length alone refuses most oversize payloads.
  const bytes =
    serialized.length > MAX_CUSTOM_ENTRY_BYTES ? serialized.length : new TextEncoder().encode(serialized).length;
  if (bytes > MAX_CUSTOM_ENTRY_BYTES)
    throw new Error(
      `Custom entry '${customType}' is ${bytes} bytes or more, over the ${MAX_CUSTOM_ENTRY_BYTES}-byte limit; store large data outside the session.`,
    );
  return JSON.parse(serialized) as JsonValue;
}
export function text(message: string | AgentMessage): string {
  if (typeof message === 'string') return message;
  if (!('content' in message))
    return 'summary' in message ? message.summary : 'output' in message ? message.output : '';
  return typeof message.content === 'string'
    ? message.content
    : message.content.map((p) => (p.type === 'text' ? p.text : '')).join('');
}
export function fromContent(content: InboxContent, data?: unknown): Pick<HeldInput, 'text' | 'images'> {
  content = humanInputProjection(data)?.display ?? content;
  const parts = typeof content === 'string' ? [{ type: 'text' as const, text: content }] : content;
  const images = parts.filter((part) => part.type === 'image');
  return { text: text({ role: 'user', content, timestamp: 0 }), ...(images.length ? { images } : {}) };
}
/** The sender humanEntry stamped, read only from host-admitted input (humanInputProjection verifies the author). */
export function humanInputSender(data: unknown): { kind: 'human'; id?: string; name: string } | undefined {
  if (!humanInputProjection(data)) return undefined;
  const sender = (data as { message?: { details?: { sender?: { id?: unknown; name?: unknown } } } }).message?.details
    ?.sender;
  if (typeof sender?.name !== 'string') return undefined;
  return { kind: 'human', ...(typeof sender.id === 'string' ? { id: sender.id } : {}), name: sender.name };
}
/** Whether an inbox entry carries a custom message that no person authored. */
export function isMachineMessage(data: unknown): boolean {
  const message = (data as { message?: { role?: unknown } } | undefined)?.message;
  return message?.role === 'custom' && !humanInputProjection(data);
}

type InboxInput = Exclude<InboxItem, { mode: 'write' }>;
/** Each non-write inbox item with its submission's request ID: one bulk read when the backend offers it, else one per item. */
export async function inboxInputs(
  storage: Storage,
  items: readonly InboxItem[],
  context: Context,
): Promise<{ readonly item: InboxInput; readonly requestId: string | undefined }[]> {
  const inputs = items.filter((item): item is InboxInput => item.mode !== 'write');
  const ids = inputs.map((item) => item.id);
  const records = storage.submissions
    ? await storage.submissions(ids, context)
    : await Promise.all(ids.map((id) => storage.submission(id, context)));
  return inputs.map((item, index) => ({ item, requestId: records[index]?.requestId }));
}
/** Compatibility projection keeps protocol identities strings and retains fork ancestry. */
export async function projectDurableConversationEntries(
  conversation: Conversation,
  context: Context,
  minEntryId?: EntryId,
): Promise<Entry[]> {
  const pages: Entry[][] = [];
  let cursor: Cursor | undefined;
  do {
    const page = await conversation.entries(minEntryId === undefined ? {} : { minEntryId }, 256, cursor, context);
    const newer = pages.at(-1);
    if (newer && page.items.length) {
      for (const entry of newer) {
        if (entry.seq !== newer[0]!.seq) break;
        entry.parentId = String(page.items[0]!.id);
      }
    }
    pages.push(projectDurableEntries(page.items.toReversed()));
    cursor = page.next;
  } while (cursor);
  return pages.reverse().flat();
}

export const OAUTH_REFRESH_ERROR = /oauth refresh failed|token refresh failed|refresh_token_reused|invalid_grant/i;

/** Maps raw provider error text to a fixed safe explanation without echoing credentials. */
export function safeModelErrorMessage(detail: unknown): string {
  if (typeof detail === 'string' && detail.includes('Antigravity prompt is too long.')) {
    return 'Antigravity prompt is too long. Automatic compaction could not make it fit.';
  }
  return typeof detail === 'string' && OAUTH_REFRESH_ERROR.test(detail)
    ? 'Provider sign-in expired. Reconnect in Settings > Providers.'
    : 'The model could not complete this response. Check the provider connection and try again.';
}
/**
 * Runs one prompt and returns the newest assistant text it produced. `hold` keeps the run open
 * across later turns started by intercom delivery: while it resolves true, wait for the lane to
 * go idle and ask again. The returned text is the newest one across all of those turns. With a
 * `requestId` the prompt is admitted once: a later call, such as one after a restart, waits for it.
 */
export async function promptForAssistantText(
  runtime: DirectHarnessRuntime,
  prompt: string | AgentMessage,
  hold?: () => Promise<boolean>,
  requestId?: string,
  submit?: () => Promise<{ settled: Promise<void> }>,
): Promise<string | undefined> {
  const lane = runtime.lane;
  const receipt =
    requestId === undefined
      ? undefined
      : await runtime.harness.commit((tx) => tx.submissionByRequest(lane.id, requestId), BACKGROUND_CONTEXT);
  // An admitted prompt's answer follows its placed entry; a fresh one's follows everything there now.
  const after =
    receipt?.entry ??
    Number((await runtime.scanEntries({ order: 'descending' }, 1, undefined, BACKGROUND_CONTEXT)).items[0]?.id ?? 0);
  if (receipt) {
    const settled = await (await runtime.harness.submission(receipt.id, BACKGROUND_CONTEXT))?.wait(BACKGROUND_CONTEXT);
    // A prompt stopped before the restart stays stopped rather than reading as an answer.
    if (settled?.status === 'unanswered' && settled.reason === 'aborted')
      throw Object.assign(new Error('The prompt was stopped before it was answered'), { name: 'AbortError' });
  } else {
    await (
      await (submit ? submit() : runtime.submitInternalMessage(prompt, undefined, requestId))
    ).settled;
  }
  while (hold && (await hold())) await lane.waitForIdle(BACKGROUND_CONTEXT);
  return (
    (await runtime.readEntriesFrom(after + 1)).entries
      .toReversed()
      .flatMap((e) => (e.type === 'message' && e.message.role === 'assistant' ? [text(e.message).trim()] : []))[0] ||
    undefined
  );
}

/** The extension holding one lane's tools, prompt and hooks. */
export function laneExtensionName(conversationId: ConversationId): string {
  return `po.lane-${conversationId}`;
}
