import {
  CompactionTask,
  GenerationTask,
  prepareBoundary,
  applyBoundary,
  LiveDoc,
  InboxDoc,
  UserEntry,
  type ConversationId,
  type EntryId,
  type EntryMetadata,
  type HarnessSettings,
  type JsonObject,
  type InputEntry,
  type LiveState,
  type SubmissionId,
  type Tx,
} from '@agimon-ai/po-agent';
import { humanInputProjection } from '@agimon-ai/po-agent/sessionFormat';
/**
 * Po's queue around pi.inbox. Paused and explicitly queued inputs use stable handoff IDs.
 * Settle inputs keep their own native receipts and stay together outside pi.inbox until placement.
 */
import type { ImageContent } from '@earendil-works/pi-ai';

import type {
  DeliveryIntent,
  SessionDeliveryLookupResponse,
  SessionDeliverySubmitResponse,
} from '../../schemas/protocolSessionDeliveryContract';
import type { AgentMessage, DirectHarnessQueuedInput } from '../../types/server/directHarnessRuntime';
import { DeliveryReceiptsDoc, HeldQueueDoc } from './docs';
import { requireDeliveryActorKey } from './receiptIdentity';

export type HeldInput = Omit<DirectHarnessQueuedInput, 'disposition'> & {
  message?: AgentMessage;
  // The entry the input is placed as instead of `pi.user`, kept when an abort moves a queued input here.
  entry?: InputEntry;
  /** Metadata of the entry the input is placed as; never shown in the operator queue. */
  metadata?: EntryMetadata;
  placementGuard?: string;
  // Only explicitly queued inputs are visible to, and removable or promotable by, the operator.
  explicitQueue: boolean;
  cohort?: { runId: string; conversationId: ConversationId; submissionId: SubmissionId };
};
export type HeldQueue = {
  revision: number;
  /** Only interactive inputs still awaiting native placement at the last admission. */
  inboxRevisions?: Record<string, Record<string, number>>;
  paused: boolean;
  abortOperationId?: string;
  /** Only this staged input may bypass the pause. Stop revokes that permission. */
  replacementId?: string;
  /** A deliberate Stop fences peer wakes even if there was no operator backlog. */
  stopped?: true;
  /** When the Stop began; the hold releases on its own STOP_HOLD_TTL_MS later. A record without it has expired. */
  stoppedAt?: number;
  // Paused only to hold still while the session shut down; the next start resumes it. A person's stop never sets it.
  resumeOnStart?: true;
  held: HeldInput[];
};

/** How long a Stop holds later automatic input before it fully releases and held input wakes the agent. */
export const STOP_HOLD_TTL_MS = 5_000;

/** A Stop holds only for a short window, so runner, task, team, wake and calendar triggers still resume the agent. */
export const stopHoldActive = (record: Pick<HeldQueue, 'stopped' | 'stoppedAt'>, now = Date.now()): boolean =>
  record.stopped === true && record.stoppedAt !== undefined && now - record.stoppedAt < STOP_HOLD_TTL_MS;

/** pi-durable deduplicates by request ID, so a held input can be handed over again after a crash. */
export const heldRequestId = (id: string) => `po.queue:${id}`;

/** The pi.inbox content of a held or freshly submitted input. */
export function heldContent(message: string | AgentMessage, images?: ImageContent[]) {
  if (typeof message !== 'string') {
    if (message.role !== 'user') throw new Error('Only user messages can admit an agent run');
    return message.content;
  }
  return images?.length ? [{ type: 'text' as const, text: message }, ...images] : message;
}

/** Appends the entry an input is placed as: `entry`'s kind and data, or `pi.user`, as pi-durable's own boundary does. */
function appendInput(
  tx: Tx,
  conversationId: ConversationId,
  content: ReturnType<typeof heldContent>,
  entry: InputEntry | undefined,
  now: number,
  metadata?: EntryMetadata,
) {
  const model = [{ role: 'user' as const, content, timestamp: now }];
  const resolved = metadata ?? entry?.metadata;
  const tags = resolved === undefined ? {} : { metadata: resolved };
  return entry
    ? tx.appendEntry(conversationId, {
        kind: entry.kind,
        ...(entry.data === undefined ? {} : { data: entry.data }),
        model,
        ...tags,
      })
    : tx.appendEntry(UserEntry, conversationId, { model, ...tags });
}

export async function hasCompaction(tx: Tx, conversationId: ConversationId) {
  const query = { conversationId, kind: CompactionTask.definition.name, background: false };
  let page = await tx.scanTasks(query, 128);
  while (true) {
    if (page.items.some((task) => task.state.status !== 'terminal')) return true;
    if (!page.next) return false;
    page = await tx.scanTasks(query, 128, page.next);
  }
}

type PlacementSettings = Pick<HarnessSettings, 'steeringMode' | 'followUpMode' | 'canPlaceInput'>;

function queueModes(settings: PlacementSettings) {
  return {
    ...settings,
    steeringMode: settings.steeringMode ?? 'one-at-a-time',
    followUpMode: settings.followUpMode ?? 'one-at-a-time',
  } as const;
}

async function startRun(
  tx: Tx,
  conversationId: ConversationId,
  live: LiveState,
  inputs: SubmissionId[],
  first?: EntryId,
) {
  live.run = {
    runId: crypto.randomUUID(),
    taskId: await tx.createTask(GenerationTask, {}, { ownership: { kind: 'conversation' }, conversationId }),
    inputs,
    turns: 0,
    ...(first === undefined ? {} : { first }),
  };
  delete live.runFailure;
}

export async function stageCohortInput(
  tx: Tx,
  conversationId: ConversationId,
  runId: string,
  requestId: string,
  item: Omit<HeldInput, 'id' | 'cohort' | 'explicitQueue'>,
): Promise<SubmissionId> {
  const known = await tx.submissionByRequest(conversationId, requestId);
  if (known) {
    if (known.type !== 'input')
      throw new Error(`Request ${requestId} already identifies a submission of type ${known.type}`);
    return known.id;
  }
  const doc = await tx.doc(HeldQueueDoc);
  const record = JSON.parse(doc.json) as HeldQueue;
  const { id } = await tx.createSubmission({ conversationId, requestId, type: 'input', status: 'queued' });
  record.held.push({
    ...item,
    id: String(id),
    explicitQueue: false,
    cohort: { runId, conversationId, submissionId: id },
  });
  record.revision++;
  doc.json = JSON.stringify(record);
  return id;
}

/** Starts a complete batch, or runs older native inbox work first without moving any part of the batch. */
export async function admitCohort(
  tx: Tx,
  conversationId: ConversationId,
  modes: PlacementSettings,
  canAdmit: () => boolean,
  matchesSettings: (item: HeldInput) => boolean = (item) => !item.displayedRevisions,
): Promise<boolean> {
  const doc = await tx.doc(HeldQueueDoc);
  const record = JSON.parse(doc.json) as HeldQueue;
  const nextIndex = record.held.findIndex((q) => q.cohort?.conversationId === conversationId && matchesSettings(q));
  if (nextIndex === -1 || record.paused || record.abortOperationId || !canAdmit()) return false;
  const next = record.held[nextIndex]!.cohort!;
  const older = record.held.slice(0, nextIndex).find((q) => !q.cohort && matchesSettings(q));
  if (
    record.held.some(
      (q) => q.cohort?.conversationId === conversationId && q.cohort.runId === next.runId && !matchesSettings(q),
    )
  )
    return false;
  const live = await tx.doc(LiveDoc, conversationId);
  if (live.run || (await hasCompaction(tx, conversationId))) return false;
  const boundary = await prepareBoundary(tx, conversationId, queueModes(modes));
  // Guarded operator entries require the activation-local context supplied by runtime dispatch.
  if (older?.placementGuard?.startsWith('operator:')) return false;
  const olderId = older && heldRequestId(older.id);
  const olderReceipt = olderId === undefined ? undefined : await tx.submissionByRequest(conversationId, olderId);
  if (!canAdmit()) return false;
  const now = Date.now();
  const { users: inputs, first: inboxFirst } = await applyBoundary(tx, boundary, 'final', now);
  if (inputs.length) {
    await startRun(tx, conversationId, live, inputs, inboxFirst);
    return true;
  }
  let first = inboxFirst;
  const remaining: HeldInput[] = [];
  if (older) {
    // Keep explicit held inputs ahead too, without sending part of the batch to the native inbox.
    if (!olderReceipt) {
      const content =
        humanInputProjection(older.entry?.data)?.model ?? heldContent(older.message ?? older.text, older.images);
      const entry = await appendInput(tx, conversationId, content, older.entry, now, older.metadata);
      const { id } = await tx.createSubmission({
        conversationId,
        requestId: olderId,
        type: 'input',
        status: 'placed',
        entry: entry.id,
      });
      inputs.push(id);
      first ??= entry.id;
    }
    record.held = record.held.filter((q) => q !== older);
  }
  const startBatch = inputs.length === 0;
  for (const q of record.held) {
    if (!startBatch || q.cohort?.conversationId !== conversationId || q.cohort.runId !== next.runId) {
      remaining.push(q);
      continue;
    }
    if (q.placementGuard !== undefined && modes.canPlaceInput?.(q.placementGuard) !== true) {
      tx.settleSubmission(q.cohort.submissionId, { status: 'unanswered', reason: 'revoked' });
      continue;
    }
    const content =
      humanInputProjection(q.entry?.data)?.model ??
      (q.message?.role === 'custom' ? q.message.content : heldContent(q.message ?? q.text, q.images));
    const entry = await appendInput(tx, conversationId, content, q.entry, now, q.metadata);
    tx.placeSubmission(q.cohort.submissionId, entry.id);
    inputs.push(q.cohort.submissionId);
    first ??= entry.id;
  }
  record.held = remaining;
  if (inputs.length) await startRun(tx, conversationId, live, inputs, first);
  record.revision++;
  doc.json = JSON.stringify(record);
  return true;
}

// Native steers and follow-ups can wait in pi.inbox across a tool round.
// Keep the revision with their receipt, bounded by the live inbox, not the transcript.
export async function trackInboxSettings(
  tx: Tx,
  conversationId: ConversationId,
  record: HeldQueue,
  id: SubmissionId,
  revisions: Record<string, number>,
) {
  const live = new Set<string>((await tx.doc(InboxDoc, conversationId)).items.map((item) => String(item.id)));
  const pending = record.inboxRevisions ?? {};
  for (const key of Object.keys(pending)) if (!live.has(key)) delete pending[key];
  if (live.has(String(id))) pending[id] = revisions;
  if (Object.keys(pending).length) record.inboxRevisions = pending;
  else delete record.inboxRevisions;
}

/** Promotes one operator input, validating its target on the same Session mutation line. */
export async function admitSelected(
  tx: Tx,
  conversationId: ConversationId,
  selection: { id: string; operationId?: string },
  modes: PlacementSettings,
  replay: boolean,
  matchesSettings: (item: HeldInput) => boolean = (item) => !item.displayedRevisions,
): Promise<SubmissionId | 'not_found' | 'in_flight' | 'target_changed'> {
  const doc = await tx.doc(HeldQueueDoc);
  const record = JSON.parse(doc.json) as HeldQueue;
  const requestId = heldRequestId(selection.id);
  // An accepted request survives completion/replacement and a lost acknowledgement.
  const accepted = await tx.submissionByRequest(conversationId, requestId);
  if (accepted && accepted.type !== 'input')
    throw new Error(`Request ${requestId} already identifies a submission of type ${accepted.type}`);
  if (accepted && replay) return accepted.id;
  if (accepted) return accepted.status === 'queued' ? 'in_flight' : 'not_found';
  const index = record.held.findIndex((q) => q.id === selection.id && q.explicitQueue);
  if (index === -1) return 'not_found';
  const q = record.held[index]!;
  const live = await tx.doc(LiveDoc, conversationId);
  const task = live.run ? await tx.task(live.run.taskId) : undefined;
  if (
    (live.run && (!live.run.runId || live.run.afterRun || !task)) ||
    live.run?.runId !== selection.operationId ||
    task?.abortRequested ||
    (live.run && record.abortOperationId === selection.operationId)
  )
    return 'target_changed';
  if (!live.run && (await hasCompaction(tx, conversationId))) return 'target_changed';
  const content = humanInputProjection(q.entry?.data)?.model ?? heldContent(q.message ?? q.text, q.images);
  const boundary = await prepareBoundary(tx, conversationId, queueModes(modes));
  if (q.placementGuard?.startsWith('operator:') || q.cohort || !matchesSettings(q)) return 'target_changed';
  const inbox = boundary.inbox;
  const now = Date.now();
  let id: SubmissionId;
  if (!live.run && inbox.items.length === 0) {
    const entry = await appendInput(tx, conversationId, content, q.entry, now, q.metadata);
    id = (await tx.createSubmission({ conversationId, requestId, type: 'input', status: 'placed', entry: entry.id }))
      .id;
    await startRun(tx, conversationId, live, [id], entry.id);
  } else {
    id = (await tx.createSubmission({ conversationId, requestId, type: 'input', status: 'queued' })).id;
    inbox.items.push({
      id,
      mode: 'steer',
      content: JSON.parse(JSON.stringify(content)) as typeof content,
      // Strict JSON copies of the held values, as pi.inbox stores them.
      ...(q.entry ? { entry: JSON.parse(JSON.stringify(q.entry)) as JsonObject as never } : {}),
      ...(q.metadata ? { metadata: JSON.parse(JSON.stringify(q.metadata)) as JsonObject as never } : {}),
    });
    if (!live.run) {
      const { users: inputs, first } = await applyBoundary(tx, boundary, 'final', now);
      if (inputs.length) await startRun(tx, conversationId, live, inputs, first);
    }
  }
  if (q.displayedRevisions) await trackInboxSettings(tx, conversationId, record, id, q.displayedRevisions);
  record.held.splice(index, 1);
  record.revision++;
  doc.json = JSON.stringify(record);
  return id;
}

export const MAX_DELIVERY_RETENTION_MS = 24 * 60 * 60 * 1000;
export const MAX_DELIVERY_RECEIPTS = 256;

export interface DeliveryReceiptRecord {
  actorKey: string;
  intent: DeliveryIntent | 'steer';
  clientRequestId: string;
  payloadDigest: string;
  receiptId: string;
  admittedAt: number;
  expiresAt: number;
}

export interface DeliveryReceiptsLedger {
  receipts: DeliveryReceiptRecord[];
  evictedBefore?: number;
}

export function parseDeliveryReceiptsLedger(raw: string | undefined): DeliveryReceiptsLedger {
  if (raw === undefined) return { receipts: [] };
  const parsed = JSON.parse(raw) as Partial<DeliveryReceiptsLedger>;
  if (
    !Array.isArray(parsed.receipts) ||
    parsed.receipts.some(
      (item) =>
        !item ||
        typeof item.actorKey !== 'string' ||
        typeof item.clientRequestId !== 'string' ||
        typeof item.receiptId !== 'string' ||
        !item.receiptId ||
        !Number.isFinite(item.expiresAt) ||
        !Number.isFinite(item.admittedAt) ||
        typeof item.payloadDigest !== 'string' ||
        (item.intent !== 'next_run' && item.intent !== 'steer'),
    )
  )
    throw new Error('Invalid delivery receipts');
  return {
    receipts: parsed.receipts,
    ...(typeof parsed.evictedBefore === 'number' ? { evictedBefore: parsed.evictedBefore } : {}),
  };
}

/** Deduplicate before either admitting a targeted steer or appending a next-run item. */
export async function admitDeliveryTx(
  tx: Tx,
  params: {
    actorKey: string;
    intent: DeliveryIntent | 'steer';
    clientRequestId: string;
    payloadDigest: string;
    message: string;
    expiresAt: number;
    receiptId: string;
    steer?: () => Promise<void>;
    entry?: InputEntry;
    now: number;
  },
): Promise<{ response: SessionDeliverySubmitResponse; admittedNew: boolean }> {
  const { actorKey, intent, clientRequestId, payloadDigest, message, expiresAt, receiptId, entry, now } = params;
  requireDeliveryActorKey(actorKey);
  const boundedExpiresAt = Math.min(expiresAt, now + MAX_DELIVERY_RETENTION_MS);
  const receiptDoc = await tx.doc(DeliveryReceiptsDoc);
  const ledger = parseDeliveryReceiptsLedger(receiptDoc.json);
  const retained = ledger.receipts.filter((item) => item.expiresAt > now);
  const existing = retained.find((item) => item.actorKey === actorKey && item.clientRequestId === clientRequestId);
  if (existing !== undefined) {
    if (existing.intent !== intent || existing.payloadDigest !== payloadDigest) {
      return {
        response: {
          status: 'conflict',
          message: 'This clientRequestId was already admitted with a different payload.',
        },
        admittedNew: false,
      };
    }
    return {
      response: {
        status: 'admitted',
        receiptId: existing.receiptId,
        admittedAt: existing.admittedAt,
        expiresAt: existing.expiresAt,
      },
      admittedNew: false,
    };
  }
  if (!Number.isFinite(boundedExpiresAt) || boundedExpiresAt <= now) {
    return { response: { status: 'expired' }, admittedNew: false };
  }

  if (intent === 'steer') {
    if (!params.steer) throw new Error('Missing steer target');
    await params.steer();
  } else {
    const queueDoc = await tx.doc(HeldQueueDoc);
    const queue = JSON.parse(queueDoc.json) as HeldQueue;
    queue.held.push({
      id: receiptId,
      text: message,
      delivery: 'nextRun',
      scheduling: 'automatic',
      explicitQueue: true,
      ...(entry ? { entry } : {}),
    });
    queue.revision++;
    queueDoc.json = JSON.stringify(queue);
  }
  retained.push({
    actorKey,
    intent,
    clientRequestId,
    payloadDigest,
    receiptId,
    admittedAt: now,
    expiresAt: boundedExpiresAt,
  });
  let evictedBefore = ledger.evictedBefore;
  const collaboration = retained.filter((item) => item.actorKey.startsWith('collaboration:')).length;
  if (collaboration > MAX_DELIVERY_RECEIPTS) throw new Error('Delivery receipt capacity reached');
  while (retained.length - collaboration > MAX_DELIVERY_RECEIPTS) {
    // Live collaboration receipts cannot be evicted: a miss would permit replay.
    const index = retained.findIndex((item) => !item.actorKey.startsWith('collaboration:'));
    const evicted = retained.splice(index, 1)[0]!;
    evictedBefore = evictedBefore === undefined ? evicted.expiresAt : Math.max(evictedBefore, evicted.expiresAt);
  }
  receiptDoc.json = JSON.stringify({
    receipts: retained,
    ...(evictedBefore === undefined ? {} : { evictedBefore }),
  });
  return {
    response: {
      status: 'admitted',
      receiptId,
      admittedAt: now,
      expiresAt: boundedExpiresAt,
    },
    admittedNew: true,
  };
}

/** Looks up a durable receipt without admitting; returns not_seen only while retention is proven. */
export function lookupDeliveryReceipt(
  ledger: DeliveryReceiptsLedger,
  params: { actorKey: string; clientRequestId: string; expiresAt: number; now: number },
): SessionDeliveryLookupResponse {
  const { actorKey, clientRequestId, expiresAt, now } = params;
  requireDeliveryActorKey(actorKey);
  const existing = ledger.receipts.find(
    (item) => item.actorKey === actorKey && item.clientRequestId === clientRequestId,
  );
  if (existing !== undefined) {
    return {
      status: 'admitted',
      receiptId: existing.receiptId,
      admittedAt: existing.admittedAt,
      expiresAt: existing.expiresAt,
    };
  }
  if (!Number.isFinite(expiresAt) || expiresAt <= now) {
    return { status: 'expired' };
  }
  if (
    !actorKey.startsWith('collaboration:') &&
    ledger.evictedBefore !== undefined &&
    expiresAt <= ledger.evictedBefore
  ) {
    return { status: 'expired' };
  }
  return { status: 'not_seen' };
}

export type { PromptReceiptRequest, OrdinaryReceipt } from './promptReceipts';
