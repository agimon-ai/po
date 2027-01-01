import type { Draft } from '@agimon-ai/po-contract/delta';
import { copyJson, type JsonRepresentation } from '@agimon-ai/po-contract/json';
import type { UserMessage } from '@earendil-works/pi-ai';

import { defineDoc } from '../session/documents';
import { CompactionEntry, UserEntry } from '../session/entries';
import type { EntryMetadata } from '../session/metadata';
import type { ConversationId, EntryDraft, EntryId, EntryRecord, JsonObject, SubmissionId, Tx } from '../session/types';
import { executionDecision } from './executionDecision';
import type { InputEntry, QueueMode, Settings, UserInput } from './types';

/** A queued submission: user input for a run, with the entry it is placed as when not `pi.user`, or an entry write. */
export type InboxItem =
  | {
      id: SubmissionId;
      mode: 'steer' | 'followUp';
      content: JsonRepresentation<UserInput>;
      entry?: JsonRepresentation<InputEntry>;
      hiddenContext?: JsonRepresentation<UserMessage>;
      /** Submitted with `onAbort: "keep"`: an abort leaves it queued. */
      onAbort?: 'keep';
      placementGuard?: string;
      peerQueue?: 'new' | 'deferred';
      expectedRunId?: string;
      /** Normalized metadata the placed entry carries. */
      metadata?: JsonRepresentation<EntryMetadata>;
    }
  /** `entry` is an `EntryDraft`, stored as plain JSON. */
  | { id: SubmissionId; mode: 'write'; entry: JsonObject };

/** Built-in queue of one conversation's submissions waiting for a boundary, in ID order. */
export type InboxState = { items: InboxItem[] };

export const InboxDoc = defineDoc<InboxState>({
  kind: 'pi.inbox',
  version: 1,
  scope: 'conversation',
  history: 'latest',
  fork: 'initial',
  initial: () => ({ items: [] }),
  checkpointWhen: (value) => value.items.length === 0,
});

/** The settings a boundary reads, on the Session line. */
export type QueueModes = Pick<Settings, 'steeringMode' | 'followUpMode' | 'canPlaceInput' | 'canPlaceSummary'>;

/** What a boundary reads before the commit's first table write, and the newest head it has seen so far. */
export type Boundary = {
  readonly conversationId: ConversationId;
  readonly inbox: Draft<InboxState>;
  readonly steeringMode: QueueMode;
  readonly canPlaceSummary?: Settings['canPlaceSummary'];
  readonly canPlaceInput?: Settings['canPlaceInput'];
  readonly followUpMode: QueueMode;
  /** Start of the active range, the newest head marker's `head`; advanced by heads written in this commit. */
  head: EntryId | undefined;
  marker?: EntryId;
};

/**
 * Selected user items, in ID order, the first entry the boundary placed, a write's or a user item's (a run it starts
 * begins there, `LiveRun.first`), and whether a `head: "self"` write (a reset) was placed.
 */
export type BoundaryResult = {
  readonly users: SubmissionId[];
  readonly first: EntryId | undefined;
  readonly reset: boolean;
};

/**
 * Read what a boundary needs. Table reads must precede the commit's first table write, so callers prepare the
 * boundary at the start of their commit.
 */
export async function prepareBoundary(tx: Tx, conversationId: ConversationId, modes: QueueModes): Promise<Boundary> {
  const marker = await tx.latestHeadMarker(conversationId);
  const inbox = await tx.doc(InboxDoc, conversationId);
  return {
    conversationId,
    inbox,
    steeringMode: modes.steeringMode,
    canPlaceSummary: modes.canPlaceSummary,
    canPlaceInput: modes.canPlaceInput,
    followUpMode: modes.followUpMode,
    head: marker?.head,
    ...(marker ? { marker: marker.id } : {}),
  };
}

/**
 * Place the queued items a boundary selects (spec §6): every write, the first or all steers, and at `final` the first
 * or all follow-ups. A selected reset turns a `postTools` boundary into `final`. Writes are placed first and user
 * items after them, each in ID order, so user items queued before a reset run in the new context. A write whose head
 * targets an entry before the active range, including a range started earlier in this commit, is stale. Selected and
 * stale items are removed positionally.
 */
export async function applyBoundary(
  tx: Tx,
  boundary: Boundary,
  at: 'postTools' | 'final' | 'continuation',
  now: number,
  continuingRunId?: string,
): Promise<BoundaryResult> {
  const { conversationId, inbox } = boundary;
  const items = inbox.items;
  const reset = hasQueuedReset(items);
  const final = at !== 'postTools' || reset;
  const writes = items.flatMap((item, index) => (item.mode === 'write' ? [index] : []));
  const users: number[] = [];

  // `appendEntry()` copies the drafts' values; the items are removed only afterwards.
  let first: EntryId | undefined;
  for (const index of writes) {
    const item = items[index] as Draft<Extract<InboxItem, { mode: 'write' }>>;
    const draft = item.entry as unknown as EntryDraft;
    if (isStale(boundary, draft)) {
      tx.settleSubmission(item.id, { status: 'unanswered', reason: 'stale' });
      continue;
    }
    const entry = await tx.appendEntry(conversationId, draft);
    if (draft.head !== undefined) {
      boundary.head = draft.head === 'self' ? entry.id : draft.head;
      boundary.marker = entry.id;
    }
    tx.placeSubmission(item.id, entry.id);
    first ??= entry.id;
  }
  const placed: SubmissionId[] = [];
  const filled = new Set<string>();
  // Reserve ordinary follow-up slots for people, even when a peer arrived first.
  const ordered = [...items.entries()];
  if (items.some((item) => item.mode === 'followUp' && !item.peerQueue))
    ordered.sort(([, a], [, b]) => Number('peerQueue' in a) - Number('peerQueue' in b));
  for (const [index, item] of ordered) {
    if (item.mode === 'write') continue;
    // Give a continuation one uninterrupted turn. Then drain up to ten FIFO peers
    // alongside each continuation, without dropping the continuation or bypassing guards.
    if (at === 'continuation' && item.peerQueue) {
      if (item.peerQueue === 'new') {
        item.peerQueue = 'deferred';
        continue;
      }
      if (placed.length >= 10) continue;
    }
    // FINAL and resets start successors. Expire every run-bound input, even behind a full slot.
    const eligible = (final || item.mode === 'steer') && !filled.has(item.mode);
    if (item.expectedRunId !== undefined) {
      const decision = executionDecision(final ? 'draining' : 'tools', {
        type: 'boundary',
        targetMatches: item.expectedRunId === continuingRunId,
        eligible,
      });
      if (decision === 'reject') {
        users.push(index);
        tx.settleSubmission(item.id, { status: 'unanswered', reason: 'target_ended' });
        continue;
      }
      if (decision !== 'applySteer') continue;
    } else if (!eligible) continue;
    users.push(index);
    if (item.placementGuard !== undefined && boundary.canPlaceInput?.(item.placementGuard) !== true) {
      tx.settleSubmission(item.id, { status: 'unanswered', reason: 'revoked' });
      continue;
    }
    // A denied item must not consume the only placement slot and strand its successor.
    if (at !== 'continuation' && (item.mode === 'steer' ? boundary.steeringMode : boundary.followUpMode) !== 'all')
      filled.add(item.mode);
    const entry = await appendInput(
      tx,
      conversationId,
      item.content as UserInput,
      item.entry as InputEntry,
      now,
      item.metadata as EntryMetadata | undefined,
      item.hiddenContext as UserMessage | undefined,
    );
    tx.placeSubmission(item.id, entry.id);
    placed.push(item.id);
    first ??= entry.id;
  }
  const removed = [...writes, ...users].sort((a, b) => b - a);
  for (const index of removed) items.splice(index, 1);
  return { users: placed, first, reset };
}

/**
 * Append the entry an input is placed as: `entry`'s kind and data, or `pi.user`, with the user message of `content`.
 * `metadata` (or else `entry.metadata`) is attached to the placed entry.
 */
export function appendInput(
  tx: Tx,
  conversationId: ConversationId,
  content: UserInput,
  entry: InputEntry | undefined,
  now: number,
  metadata?: EntryMetadata,
  hiddenContext?: UserMessage,
): Promise<EntryRecord> {
  const message = { role: 'user', content, timestamp: now } as const;
  // Display projections read model[0]. The companion belongs only to model context.
  const model = hiddenContext === undefined ? [message] : [message, hiddenContext];
  const resolved = metadata ?? entry?.metadata;
  const tags = resolved === undefined ? {} : { metadata: resolved };
  if (entry === undefined) return tx.appendEntry(UserEntry, conversationId, { model, ...tags });
  const { metadata: _metadata, ...picked } = pickInputEntry(entry);
  return tx.appendEntry(conversationId, { ...picked, model, ...tags });
}

/** The kind, data and metadata of an input's entry as strict JSON, without other fields an untyped caller might pass. */
export function pickInputEntry({ kind, data, metadata }: InputEntry): JsonRepresentation<InputEntry> {
  const picked = { kind, ...(data === undefined ? {} : { data }), ...(metadata === undefined ? {} : { metadata }) };
  return copyJson(picked, { omitUndefinedProperties: true }) as JsonRepresentation<InputEntry>;
}

/**
 * Whether a write is display-only: it has no `model`, `head`, or `edits` (present counts, even if empty), so it changes
 * nothing the model sees and needs no boundary.
 */
export function isDisplayOnly(entry: EntryDraft): boolean {
  return entry.model === undefined && entry.head === undefined && entry.edits === undefined;
}

/** Whether a reset (`head: "self"` write) is queued; entries appended before it leave the active range when it lands. */
export function hasQueuedReset(items: readonly InboxItem[]): boolean {
  return items.some((item) => item.mode === 'write' && item.entry.head === 'self');
}

/** Whether a head write targets an entry before the active range, so placing it would bring back cut history. */
export function isStale(boundary: Boundary, entry: EntryDraft): boolean {
  // A recovery can replace the marker without moving the cut. Never publish a summary computed before it.
  const data = entry.data;
  if (
    entry.kind === CompactionEntry.kind &&
    boundary.marker !== undefined &&
    data &&
    typeof data === 'object' &&
    'sourceTail' in data &&
    typeof data.sourceTail === 'number' &&
    data.sourceTail < boundary.marker
  )
    return true;
  if (typeof entry.head === 'number' && boundary.head !== undefined && entry.head < boundary.head) return true;
  // An inbox write may outlive its task, the reservation, or the entire host process.
  if (entry.kind === CompactionEntry.kind && data && typeof data === 'object' && 'summaryAttempt' in data)
    return typeof data.summaryAttempt !== 'string' || boundary.canPlaceSummary?.(data.summaryAttempt, true) !== true;
  return false;
}

/** Remove a withdrawn submission's item; the caller settles the submission. */
export async function removeInboxItem(tx: Tx, conversationId: ConversationId, id: SubmissionId): Promise<void> {
  const items = (await tx.doc(InboxDoc, conversationId)).items;
  const index = items.findIndex((item) => item.id === id);
  if (index >= 0) items.splice(index, 1);
}

/**
 * Withdraw the queued inputs of a conversation as `Conversation.abort()` and abort cascades do: each settles
 * `unanswered` with reason `aborted` and leaves the inbox, except those submitted with `onAbort: "keep"`; queued writes
 * stay for later placement.
 */
export function withdrawAbortedInputs(tx: Tx, conversationId: ConversationId): Promise<void> {
  return withdrawInputs(tx, conversationId, 'aborted', (item) => item.onAbort !== 'keep');
}

type QueueFailure = string | { status: 'unanswered'; reason: string; detail: string };

/**
 * Withdraw every queued input of a conversation, as a failed run does under `afterFailedRun: "withdraw"`: each settles
 * `unanswered` with `reason` and leaves the inbox; queued writes stay for later placement.
 */
export function withdrawQueuedInputs(tx: Tx, conversationId: ConversationId, reason: QueueFailure): Promise<void> {
  return withdrawInputs(tx, conversationId, reason, () => true);
}

/** A kept inbox still loses steers addressed to the run that just ended. */
export function expireTargetedInputs(tx: Tx, conversationId: ConversationId): Promise<void> {
  return withdrawInputs(tx, conversationId, 'target_ended', () => false);
}

/** Run-bound inputs always expire. Preserve the order of the other inputs that stay. */
async function withdrawInputs(
  tx: Tx,
  conversationId: ConversationId,
  reason: QueueFailure,
  withdraws: (item: Exclude<InboxItem, { mode: 'write' }>) => boolean,
): Promise<void> {
  const items = (await tx.doc(InboxDoc, conversationId)).items;
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index]!;
    if (item.mode === 'write') continue;
    const targeted = item.expectedRunId !== undefined;
    if (!targeted && !withdraws(item)) continue;
    tx.settleSubmission(
      item.id,
      typeof reason === 'string' ? { status: 'unanswered', reason: targeted ? 'target_ended' : reason } : reason,
    );
    items.splice(index, 1);
  }
}
