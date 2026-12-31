import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import {
  isPoProtocolError,
  type DeliveryIntent,
  type SessionDeliveryLookupRequest,
  type SessionDeliveryLookupResponse,
  type SessionDeliverySubmitRequest,
  type SessionDeliverySubmitResponse,
} from '@agimon-ai/po-core/sessionProtocol';
import { batch, Store } from '@tanstack/store';

import { dashboardLogger } from '../lib/dashboardLogger';
import {
  createComposerRequestId,
  offlineComposerBlockReason,
  sameComposerAccount,
  validComposerEnvelope,
  type ComposerEnvelope,
  type ComposerAccountKey,
} from './composerPersistence';
export * from './composerPersistence';
import { lookupReceipt } from '../lib/sessionProtocolCommands';
import { traceStore } from '../lib/uiTrace';
import { pendingReplacements, type Resolution } from './replacementConflict';

export const MAX_OUTBOX_ITEMS = 50;
export const MAX_OUTBOX_MESSAGE_BYTES = 64 * 1024;
export const DEFAULT_OUTBOX_TTL_MS = 24 * 60 * 60 * 1000;

export type OutboxItemStatus = 'queued' | 'draining' | 'uncertain' | 'paused';
export type OutboxPauseReason = 'reauth' | 'expired' | 'conflict' | 'revoked' | 'unsupported';

export type OutboxItem = OfflineOutboxItemV2;
export interface OfflineOutboxItemV2 extends ComposerEnvelope {
  readonly deliveryState:
    | 'pending'
    | 'reconciling'
    | 'paused_reauth'
    | 'paused_conflict'
    | 'quarantined'
    | 'terminal_revoked';
  readonly authority: string;
  readonly intent: DeliveryIntent;
  readonly message: string;
  readonly status: OutboxItemStatus;
  readonly dispatchedOnce: boolean;
  readonly pauseReason?: OutboxPauseReason;
}

export interface OutboxStorageAdapter {
  load(): Promise<readonly OutboxItem[]> | readonly OutboxItem[];
  save(items: readonly OutboxItem[]): Promise<void> | void;
}

export interface SessionDeliveryClient {
  /** Resolve a lazy sidecar before taking the last synchronous authority check. */
  prepare?(): Promise<SessionDeliveryClient>;
  submit(request: SessionDeliverySubmitRequest): Promise<SessionDeliverySubmitResponse>;
  lookupReceipt(request: SessionDeliveryLookupRequest): Promise<SessionDeliveryLookupResponse>;
}

interface DeliveryBinding {
  readonly authority: string;
  readonly sessionId: string;
  readonly client: SessionDeliveryClient;
  readonly canDrain: () => boolean;
}

export const offlineOutboxStore = traceStore('offlineOutbox', new Store<readonly OutboxItem[]>([]));

let storageAdapter: OutboxStorageAdapter | undefined;
let drainEnabled = true;
let pauseEpoch = 0;
const bindings = new Map<string, DeliveryBinding>();
const drainingPromises = new Map<string, Promise<void>>();
const rerunKeys = new Set<string>();
const encoder = new TextEncoder();

function bindingKey(authority: string, sessionId: string): string {
  return `${authority}\0${sessionId}`;
}

const epochs = new Map<string, { current: () => number; verified: number }>();
function owned(item: OutboxItem): boolean {
  const epoch = epochs.get(item.authority);
  return (
    !!epoch &&
    epoch.verified === (item.hostAuthOwnerEpoch ?? 0) &&
    epoch.current() === epoch.verified &&
    sameComposerAccount(accounts.get(item.authority), item.accountKey)
  );
}
const accounts = new Map<string, ComposerAccountKey | null>();
const revokedRooms = new Set<string>();
export const MAX_INACTIVE_OUTBOX_ROOMS = 256;
const rooms = new Map<
  string,
  Pick<ComposerEnvelope, 'workspaceId' | 'audienceRevision' | 'participationRevision'> & {
    stale?: boolean;
    onRevoke?: (id: string) => void;
  }
>();

function hasPendingRoomDelivery(key: string): boolean {
  if (drainingPromises.has(key) || rerunKeys.has(key)) return true;
  for (const item of offlineOutboxStore.state) {
    if (bindingKey(item.authority, item.sessionId) === key) return true;
  }
  for (const item of hidden) {
    if (bindingKey(item.authority, item.sessionId) === key) return true;
  }
  return false;
}

function pruneInactiveRooms(maxInactive = MAX_INACTIVE_OUTBOX_ROOMS): void {
  let inactive = 0;
  for (const key of rooms.keys()) {
    if (!bindings.has(key) && !hasPendingRoomDelivery(key)) inactive += 1;
  }
  if (inactive <= maxInactive) return;
  for (const key of rooms.keys()) {
    if (inactive <= maxInactive) break;
    if (bindings.has(key) || hasPendingRoomDelivery(key)) continue;
    rooms.delete(key);
    inactive -= 1;
  }
}

/** Read-only badge gate. A saved prompt alone never establishes its current room authority. */
export function verifiedOutboxDestination(item: OutboxItem): boolean {
  const room = rooms.get(bindingKey(item.authority, item.sessionId));
  return (
    item.pauseReason !== 'revoked' &&
    owned(item) &&
    item.hostAuthOwnerEpoch !== undefined &&
    !!room &&
    !room.stale &&
    room.workspaceId === item.workspaceId &&
    room.audienceRevision === item.audienceRevision &&
    room.participationRevision === item.participationRevision
  );
}

let hidden: OutboxItem[] = [];
let generation = 0;
let writes = Promise.resolve();
let mutations = Promise.resolve();
let outboxRev = 0;
function publish(items: readonly OutboxItem[]) {
  outboxRev++;
  offlineOutboxStore.setState(() => items);
}
// Serialize read-modify-write, not just saves. Privacy fences still take effect synchronously.
function mutate<T>(operation: () => Promise<T>): Promise<T> {
  const result = mutations.then(operation);
  mutations = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

function persist(next: readonly OutboxItem[]): Promise<void> {
  const adapter = storageAdapter;
  if (!adapter) return Promise.resolve();
  const snapshot = [...hidden, ...next];
  const write = writes.then(() => adapter.save(snapshot));
  // Recover the serialized write queue after a storage failure while preserving rejection for callers.
  writes = write.then(
    () => undefined,
    () => undefined,
  );
  return write;
}

function normalized(item: OutboxItem): OutboxItem {
  if (item.pauseReason === 'reauth') return { ...item, status: 'paused', deliveryState: 'paused_reauth' };
  if (item.pauseReason === 'revoked')
    return { ...item, status: 'paused', deliveryState: 'terminal_revoked', message: '' };
  return {
    ...item,
    deliveryState: item.status === 'paused' ? 'paused_conflict' : item.status === 'queued' ? 'pending' : 'reconciling',
  };
}

async function persistItems(next: readonly OutboxItem[]) {
  const stamp = generation;
  const items = next.map((item) => (offlineOutboxStore.state.includes(item) ? item : normalized(item)));
  await persist(items);
  if (stamp !== generation) throw new Error('Offline account changed.');
  publish(items);
  return items;
}

/** Only text-only next-run delivery is supported by po.session.delivery@1. */
function validStoredItem(item: OutboxItem): boolean {
  return (
    validComposerEnvelope(item) &&
    item.authority === item.hostId &&
    item.intent === 'next_run' &&
    item.destination === 'assistant' &&
    item.targetProfileId === null &&
    item.targetProfileVersion === null &&
    (item.status === 'paused' || item.deliveryState === 'pending' || item.deliveryState === 'reconciling') &&
    item.attachments.length === 0 &&
    (item.pauseReason === 'revoked' || (typeof item.message === 'string' && !offlineComposerBlockReason(item))) &&
    item.quotes.length === 0 &&
    typeof item.message === 'string' &&
    typeof item.dispatchedOnce === 'boolean' &&
    ['queued', 'paused', 'draining', 'uncertain'].includes(item.status) &&
    (item.pauseReason === 'revoked' || item.payloadDigest === sha256(JSON.stringify([item.intent, item.message])))
  );
}

function reveal(items: readonly OutboxItem[]) {
  hidden = items.filter((item) => !accounts.has(item.authority));
  const visible = items.filter(owned);
  publish(visible);
  return visible;
}

export function setOutboxAccount(
  authority: string,
  accountKey: ComposerAccountKey | null,
  current: () => number = () => 0,
): void {
  const verified = current();
  const priorEpoch = epochs.get(authority)?.verified;
  epochs.set(authority, { current, verified });
  const previous = accounts.get(authority);
  if (accountKey && priorEpoch === verified && sameComposerAccount(previous, accountKey)) return;
  if (previous || !accountKey) {
    generation++;
    for (const [key, binding] of bindings) if (binding.authority === authority) bindings.delete(key);
    for (const key of rooms.keys()) if (key.startsWith(authority + '\0')) rooms.delete(key);
  }
  accounts.set(authority, accountKey);
  const all = [...hidden, ...offlineOutboxStore.state];
  const visible = reveal(all);
  if (!accountKey || previous || all.length !== visible.length + hidden.length)
    void persist(visible).catch((error: unknown) => dashboardLogger.warn('Offline purge failed', { error }));
  for (const binding of bindings.values())
    if (binding.authority === authority) void drainSessionOutbox(authority, binding.sessionId);
}

export function setOutboxRoom(
  authority: string,
  sessionId: string,
  workspaceId: string | null,
  audienceRevision: number,
  participationRevision: number,
  onRevoke?: (id: string) => void,
) {
  const key = bindingKey(authority, sessionId);
  revokedRooms.delete(key);
  const previous = rooms.get(key);
  if (
    previous?.stale ||
    previous?.onRevoke !== onRevoke ||
    previous?.workspaceId !== workspaceId ||
    previous.audienceRevision !== audienceRevision ||
    previous.participationRevision !== participationRevision
  ) {
    rooms.delete(key);
    rooms.set(key, { workspaceId, audienceRevision, participationRevision, onRevoke });
    pruneInactiveRooms();
  }
  // Binding starts its own drain. Do not pin inactive rooms with no-op drain promises.
  if (bindings.has(key)) void drainSessionOutbox(authority, sessionId);
}

/** Keep v2 bodies private until the authoritative host confirms the active actor. */
export async function configureOfflineOutboxStorage(adapter: OutboxStorageAdapter | undefined): Promise<void> {
  const stamp = ++generation;
  storageAdapter = adapter;
  hidden = [];
  publish([]);
  if (!adapter) return;
  await writes;
  const loaded = await adapter.load();
  if (stamp !== generation) return;
  const items = loaded
    .filter(validStoredItem)
    .map((item) =>
      normalized(item.status === 'draining' ? { ...item, status: 'uncertain', dispatchedOnce: true } : item),
    );
  const visible = reveal(items);
  if (visible.length + hidden.length !== loaded.length) await persist(visible);
  for (const binding of bindings.values()) void drainSessionOutbox(binding.authority, binding.sessionId);
}

/** Independent rollback switch: disables draining without deleting pending or uncertain records. */
export function setOfflineOutboxDrainEnabled(enabled: boolean): void {
  if (!enabled) pauseEpoch++;
  drainEnabled = enabled;
  if (enabled) {
    for (const binding of bindings.values()) {
      void drainSessionOutbox(binding.authority, binding.sessionId);
    }
  }
}

export function isOfflineOutboxDrainEnabled(): boolean {
  return drainEnabled;
}

/**
 * Atomically persists a text-only ordinary next-run prompt to the offline outbox BEFORE returning ok.
 * Callers must keep the composer draft intact whenever this returns `{ ok: false }`.
 */
export async function enqueueOfflinePrompt(params: {
  authority: string;
  sessionId: string;
  message: string;
  clientRequestId?: string;
  now?: number;
  ttlMs?: number;
  workspaceId?: string;
  audienceRevision?: number;
  participationRevision?: number;
}): Promise<{ ok: true; item: OutboxItem } | { ok: false; error: string }> {
  const stamp = generation;
  return mutate(async () => {
    if (generation !== stamp) return { ok: false as const, error: 'Offline account changed.' };
    if (revokedRooms.has(bindingKey(params.authority, params.sessionId)))
      return { ok: false, error: 'Reconnect to verify you can send here.' };
    const blocked = offlineComposerBlockReason(params);
    if (blocked) return { ok: false as const, error: blocked };
    if (encoder.encode(params.message).byteLength > MAX_OUTBOX_MESSAGE_BYTES) {
      return { ok: false, error: 'Message exceeds the offline queue size limit.' };
    }
    const current = offlineOutboxStore.state;
    if (current.length + hidden.length >= MAX_OUTBOX_ITEMS) {
      return { ok: false, error: 'Offline queue is full. Wait for pending items to send or cancel older items.' };
    }
    const now = params.now ?? Date.now();
    const ttlMs = Math.min(Math.max(1_000, params.ttlMs ?? DEFAULT_OUTBOX_TTL_MS), DEFAULT_OUTBOX_TTL_MS);
    const accountKey = accounts.get(params.authority);
    if (!accountKey) return { ok: false, error: 'Verify your account before queuing.' };
    const room = rooms.get(bindingKey(params.authority, params.sessionId));
    const item: OutboxItem = {
      schemaVersion: 2,
      hostAuthOwnerEpoch: epochs.get(params.authority)?.verified ?? 0,
      accountKey,
      hostId: params.authority,
      workspaceId: params.workspaceId ?? room?.workspaceId ?? null,
      audienceRevision: params.audienceRevision ?? room?.audienceRevision ?? 0,
      participationRevision: params.participationRevision ?? room?.participationRevision ?? 0,
      destination: 'assistant',
      targetProfileId: null,
      targetProfileVersion: null,
      quotes: [],
      attachments: [],
      deliveryState: 'pending',
      payloadDigest: sha256(JSON.stringify(['next_run', params.message])),
      clientRequestId: params.clientRequestId ?? createComposerRequestId(),
      authority: params.authority,
      sessionId: params.sessionId,
      intent: 'next_run',
      message: params.message,
      createdAt: now,
      expiresAt: now + ttlMs,
      status: 'queued',
      dispatchedOnce: false,
    };
    if (
      !owned(item) ||
      !validStoredItem(item) ||
      [...current, ...hidden].some((other) => other.clientRequestId === item.clientRequestId)
    )
      return { ok: false, error: 'Invalid offline request.' };
    const next = [...current, item];
    try {
      await persistItems(next);
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : 'Failed to save offline queue item.',
      };
    }
    void drainSessionOutbox(params.authority, params.sessionId);
    return { ok: true, item };
  });
}

export interface OutboxComposer {
  read(item: OutboxItem): { draft: string; revision: number } | null;
  commit(draft: string): void;
}

export interface ReplacementRecord {
  originalEnvelope: OutboxItem;
  originalFifoSeq: number;
  originalRequestId: string;
  displacedDraft: string;
  composerRevAtReplace: number;
  outboxRevAtReplace: number;
}

function pausedForAuth(authority: string, sessionId: string) {
  return offlineOutboxStore.state.some(
    (item) => item.authority === authority && item.sessionId === sessionId && item.pauseReason === 'reauth',
  );
}

function eligibleForReplacement(item: OutboxItem) {
  return (
    item.expiresAt > Date.now() && verifiedOutboxDestination(item) && !pausedForAuth(item.authority, item.sessionId)
  );
}

export function canMoveToDraft(item: OutboxItem) {
  return item.status === 'queued' && !item.dispatchedOnce && eligibleForReplacement(item);
}

export function isCurrentReplacement(record: ReplacementRecord) {
  return (
    pendingReplacements.has(record) &&
    record.outboxRevAtReplace === outboxRev &&
    eligibleForReplacement(record.originalEnvelope)
  );
}

// No persisted write may commit over an intervening edit, account change or revocation.
async function exchange(
  item: OutboxItem,
  composer: OutboxComposer,
  revision: number,
  next: readonly OutboxItem[],
  draft: string | null,
) {
  const stamp = generation;
  const version = outboxRev;
  await persist(next);
  if (
    stamp !== generation ||
    version !== outboxRev ||
    !eligibleForReplacement(item) ||
    composer.read(item)?.revision !== revision
  ) {
    await persist(offlineOutboxStore.state);
    return false;
  }
  batch(() => {
    if (draft !== null) composer.commit(draft);
    publish(next);
  });
  return true;
}

export function replaceOutboxItem(id: string, composer: OutboxComposer): Promise<ReplacementRecord | null> {
  return mutate(async () => {
    const current = offlineOutboxStore.state;
    const index = current.findIndex((item) => item.clientRequestId === id);
    const item = current[index];
    if (!item || !canMoveToDraft(item)) return null;
    const previous = composer.read(item);
    if (!previous) return null;
    const next = current.filter((entry) => entry !== item);
    const record = Object.freeze({
      originalEnvelope: item,
      originalFifoSeq: index,
      originalRequestId: id,
      displacedDraft: previous.draft,
      composerRevAtReplace: previous.revision + 1,
      outboxRevAtReplace: outboxRev + 1,
    });
    if (!(await exchange(item, composer, previous.revision, next, item.message))) return null;
    pendingReplacements.set(record, (target, choice) => resolveReplacement(record, target, choice));
    return record;
  });
}

export function undoOutboxReplacement(record: ReplacementRecord, composer: OutboxComposer): Promise<boolean> {
  return pendingReplacements.get(record)?.(composer, 'undo') ?? Promise.resolve(false);
}

function resolveReplacement(record: ReplacementRecord, composer: OutboxComposer, choice: Resolution): Promise<boolean> {
  return mutate(async () => {
    const item = record.originalEnvelope;
    if (!isCurrentReplacement(record) || !validStoredItem(item)) return false;
    const state = composer.read(item);
    if (!state) return false;
    if (choice === 'undo') {
      if (state.revision !== record.composerRevAtReplace || state.draft !== item.message) return false;
    } else {
      if (state.revision <= record.composerRevAtReplace) return false;
      if (choice === 'keep-draft') return pendingReplacements.delete(record);
    }
    const next = [...offlineOutboxStore.state];
    next.splice(record.originalFifoSeq, 0, item);
    const draft = choice === 'undo' ? record.displacedDraft : null;
    const restored = await exchange(item, composer, state.revision, next, draft);
    if (restored) pendingReplacements.delete(record);
    return restored;
  });
}

/** Cancels a queued or paused item locally. Never silently cancels an actively draining item. */
export async function cancelOutboxItem(clientRequestId: string): Promise<boolean> {
  const stamp = generation;
  return mutate(async () => {
    if (stamp !== generation) return false;
    const current = offlineOutboxStore.state;
    const target = current.find((item) => item.clientRequestId === clientRequestId);
    if (target === undefined || target.status === 'draining') return false;
    const next = current.filter((item) => item.clientRequestId !== clientRequestId);
    await persistItems(next);
    return true;
  });
}

/** Quarantine only the revoked session, including any pending receipt or submit. */
export async function pauseRevokedOutbox(authority: string, sessionId: string): Promise<void> {
  const key = bindingKey(authority, sessionId);
  revokedRooms.add(key);
  bindings.delete(key);
  const current = offlineOutboxStore.state;
  const matches = (item: OutboxItem) => item.authority === authority && item.sessionId === sessionId;
  hidden = hidden.filter((item) => !matches(item));
  const onRevoke = rooms.get(key)?.onRevoke;
  rooms.delete(key);
  generation++;
  const next = current.map((item): OutboxItem =>
    matches(item) ? normalized({ ...item, status: 'paused', pauseReason: 'revoked' }) : item,
  );
  batch(() => {
    onRevoke?.(sessionId);
    publish(next);
  });
  await persist(next);
}

/** Purge fencing: drops all outbox items for a forgotten/revoked authority. */
export async function purgeOutboxForAuthority(authority: string): Promise<void> {
  const current = offlineOutboxStore.state;
  hidden = hidden.filter((item) => item.authority !== authority);
  generation++;
  const next = current.filter((item) => item.authority !== authority);
  publish(next);
  await persist(next);
}

/** Purge fencing: clears all outbox items on sign-out or reset. */
export async function purgeAllOutbox(): Promise<void> {
  generation++;
  hidden = [];
  bindings.clear();
  accounts.clear();
  epochs.clear();
  rooms.clear();
  revokedRooms.clear();
  publish([]);
  await persist([]);
}

/** Binds an authoritative po.session.delivery@1 sidecar for one (authority, sessionId) and triggers FIFO drain. */
export function bindSessionDelivery(
  sessionId: string,
  authority: string,
  client: SessionDeliveryClient,
  canDrain: () => boolean,
): () => void {
  const key = bindingKey(authority, sessionId);
  const binding: DeliveryBinding = { authority, sessionId, client, canDrain };
  bindings.set(key, binding);
  void drainSessionOutbox(authority, sessionId);
  return () => {
    if (bindings.get(key) === binding) {
      bindings.delete(key);
      // Offline enqueue needs the last scope, but replay needs a fresh room read.
      const room = rooms.get(key);
      if (room) {
        rooms.delete(key);
        rooms.set(key, { ...room, stale: true });
      }
      pruneInactiveRooms();
    }
  };
}

// Queued mutations must not affect a reloaded copy with the same request ID.
async function updateItem(expected: OutboxItem, patch: Partial<OutboxItem>) {
  return mutate(async () => {
    const current = offlineOutboxStore.state;
    const index = current.indexOf(expected);
    if (index < 0) return;
    const next = [...current];
    next[index] = { ...expected, ...patch };
    return (await persistItems(next))[index];
  });
}

async function removeItem(expected: OutboxItem): Promise<void> {
  return mutate(async () => {
    const current = offlineOutboxStore.state;
    const next = current.filter((item) => item !== expected);
    if (next.length !== current.length) await persistItems(next);
  });
}

/** Runs the single FIFO drain owner for (authority, sessionId). */
export function drainSessionOutbox(authority: string, sessionId: string, now: () => number = Date.now): Promise<void> {
  const key = bindingKey(authority, sessionId);
  const active = drainingPromises.get(key);
  if (active !== undefined) {
    rerunKeys.add(key);
    return active;
  }
  const run = Promise.resolve().then(async () => {
    try {
      for (;;) {
        rerunKeys.delete(key);
        if (!drainEnabled || revokedRooms.has(key) || pausedForAuth(authority, sessionId)) return;
        const binding = bindings.get(key);
        if (binding === undefined || !binding.canDrain()) return;

        const nextItem = offlineOutboxStore.state.find(
          (item) =>
            item.authority === authority &&
            item.sessionId === sessionId &&
            (item.status === 'queued' || item.status === 'uncertain'),
        );
        if (nextItem === undefined || !owned(nextItem)) return;

        const room = rooms.get(key);
        if (room?.stale) return;
        // The delivery sidecar may reconnect before this room's authority and revisions arrive.
        if (!room && (nextItem.workspaceId !== null || nextItem.audienceRevision || nextItem.participationRevision))
          return;
        if (
          room &&
          (nextItem.workspaceId !== room.workspaceId ||
            nextItem.audienceRevision !== room.audienceRevision ||
            nextItem.participationRevision !== room.participationRevision)
        ) {
          await updateItem(nextItem, { status: 'paused', pauseReason: 'conflict' });
          continue;
        }
        if (nextItem.expiresAt <= now()) {
          await updateItem(nextItem, { status: 'paused', pauseReason: 'expired' });
          continue;
        }

        const claimGeneration = generation;
        const claimPauseEpoch = pauseEpoch;
        let claim: OutboxItem | undefined;
        const leaseEnd = Math.min(nextItem.expiresAt, now() + 30_000);
        const active = () =>
          claimGeneration === generation &&
          claimPauseEpoch === pauseEpoch &&
          now() < leaseEnd &&
          owned(nextItem) &&
          drainEnabled &&
          bindings.get(key) === binding &&
          binding.canDrain() &&
          rooms.get(key) === room &&
          claim !== undefined &&
          offlineOutboxStore.state.includes(claim);
        const interrupted = async () => {
          if (claim) await updateItem(claim, { status: 'uncertain' });
        };
        try {
          claim = await updateItem(nextItem, { status: 'draining', dispatchedOnce: true });
          if (!claim || !active()) return await interrupted();
          if (nextItem.dispatchedOnce) {
            const receipt = await lookupReceipt(binding.client, {
              clientRequestId: nextItem.clientRequestId,
              expiresAt: nextItem.expiresAt,
            });
            if (!active()) return await interrupted();
            if (receipt.status === 'admitted') {
              await removeItem(claim);
              continue;
            }
            if (receipt.status === 'expired') {
              await updateItem(claim, { status: 'paused', pauseReason: 'expired' });
              continue;
            }
            if (receipt.status === 'auth_denied') {
              await updateItem(claim, { status: 'paused', pauseReason: 'reauth' });
              return;
            }
            // Only authoritative non-admission permits replay with the same clientRequestId.
            if (receipt.status !== 'not_seen') return await interrupted();
          }

          const delivery = binding.client.prepare ? await binding.client.prepare() : binding.client;
          if (!active()) return await interrupted();
          const result = await delivery.submit({
            clientRequestId: nextItem.clientRequestId,
            expiresAt: nextItem.expiresAt,
            intent: nextItem.intent,
            message: nextItem.message,
          });
          if (!active()) return await interrupted();
          if (result.status === 'admitted') {
            await removeItem(claim);
            continue;
          }
          if (result.status === 'expired') {
            await updateItem(claim, { status: 'paused', pauseReason: 'expired' });
            continue;
          }
          await updateItem(claim, { status: 'paused', pauseReason: 'conflict' });
        } catch (error) {
          if (!claim || !active()) return await interrupted();
          if (isPoProtocolError(error) && error.code === 'not_found') {
            // Host downgraded or mirror route: pause for user review; NEVER fall back to legacy po.session@1 send.
            await updateItem(claim, { status: 'paused', pauseReason: 'unsupported' });
            return;
          }
          if (isPoProtocolError(error) && error.code === 'unauthorized') {
            await updateItem(claim, { status: 'paused', pauseReason: 'reauth' });
            return;
          }
          if (isPoProtocolError(error) && error.code === 'forbidden') {
            await pauseRevokedOutbox(authority, sessionId);
            return;
          }
          // Ambiguous / dropped reply: mark uncertain and stop until reconnect triggers lookupReceipt first.
          await updateItem(claim, { status: 'uncertain', dispatchedOnce: true });
          return;
        }

        if (
          !rerunKeys.has(key) &&
          !offlineOutboxStore.state.some(
            (item) =>
              item.authority === authority &&
              item.sessionId === sessionId &&
              (item.status === 'queued' || item.status === 'uncertain'),
          )
        ) {
          return;
        }
      }
    } finally {
      drainingPromises.delete(key);
      pruneInactiveRooms();
    }
  });
  drainingPromises.set(key, run);
  return run;
}
