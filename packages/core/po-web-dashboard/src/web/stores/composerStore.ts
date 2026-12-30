import {
  contextFields,
  isCaptureShape,
  decodeCanonicalBase64,
  validCaptureDimensions,
  MAX_COMPOSER_IMAGE_BYTES,
  MAX_COMPOSER_TEXT_BYTES,
} from '../lib/composerCapture';
import { dashboardLogger } from '../lib/dashboardLogger';
export { validateComposerCapture, MAX_COMPOSER_IMAGE_BYTES, MAX_COMPOSER_TEXT_BYTES } from '../lib/composerCapture';
import type { ComposerCapture, TransientTab, WebPluginContextItem } from '@agimon-ai/po-core/web';
import { useStore } from '@tanstack/react-store';
import { shallow, Store } from '@tanstack/store';

import { accountRelayPartition, invalidateAccountRelays, onAccountRelayChange, splitHostId } from '../lib/hostIdentity';
import { formatQuotedDraft } from '../lib/quote';
import { traceStore } from '../lib/uiTrace';
import { accountStore } from './accountStore';
import {
  composerPayloadDigest,
  offlineComposerBlockReason,
  createComposerRequestId,
  sameComposerAccount,
  validComposerEnvelope,
  type ComposerQuote,
  type ComposerEnvelope,
  type ComposerAccountKey,
  type StagedComposerAttachment,
} from './composerPersistence';
import {
  type OutboxItem,
  type ReplacementRecord,
  replaceOutboxItem,
  undoOutboxReplacement,
  pauseRevokedOutbox,
  setOutboxAccount,
  setOutboxRoom,
  purgeAllOutbox,
} from './offlineOutboxStore';
import { resolveReplacementConflict } from './replacementConflict';
import {
  applySessionsSnapshot,
  applySessionInteractions,
  applySessionAssistantSettings,
  setActiveSession,
  markHostAuthOwnerChanged,
  sessionsStore,
} from './sessionsStore';

export interface ComposerImageAttachment {
  id: string;
  kind: 'image';
  name: string;
  size: number;
  dataUrl: string;
  data: string;
  mimeType: string;
  /** Where the host stored a copy, when the best-effort upload succeeded. */
  path?: string;
}

export interface ComposerTextAttachment {
  id: string;
  kind: 'text';
  name: string;
  size: number;
  content: string;
  /** Where the host stored a copy, when the best-effort upload succeeded. */
  path?: string;
}

/** Any other file: stored on the host and referenced by path, never inlined. */
export interface ComposerFileAttachment {
  id: string;
  kind: 'file';
  name: string;
  size: number;
  mimeType: string;
  path: string;
}

export interface ComposerContextAttachment {
  id: string;
  kind: 'context';
  name: string;
  size: number;
  content: string;
  source: string;
  contextId: string;
  contextKind: string;
  url?: string;
}

export type ComposerAttachment =
  | ComposerContextAttachment
  | ComposerFileAttachment
  | ComposerImageAttachment
  | ComposerTextAttachment;

export const MAX_COMPOSER_ATTACHMENTS = 8;
export const MAX_COMPOSER_TOTAL_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_COMPOSER_TOTAL_TEXT_BYTES = 200 * 1024;
/** The host's upload limit for one stored attachment. */
export const MAX_COMPOSER_UPLOAD_BYTES = 8 * 1024 * 1024;

/** Bytes counted against the inline text budget: stored files and images travel separately. */
export function inlineTextBytes(attachments: ComposerAttachment[]): number {
  return attachments.reduce(
    (total, attachment) => total + (attachment.kind === 'text' || attachment.kind === 'context' ? attachment.size : 0),
    0,
  );
}

// Track chosen spans, never resolving typed names or pasted text against the roster.
export function editMentions(
  state: DraftText,
  draft: string,
  pick?: { start: number; item: { recipientId?: string; insert: string } },
) {
  if (!state.mentions?.length && !pick?.item.recipientId) return undefined;
  const old = state.draft;
  let left = 0;
  while (left < old.length && old[left] === draft[left]) left++;
  let right = 0;
  while (right < Math.min(old.length, draft.length) - left && old.at(-1 - right) === draft.at(-1 - right)) right++;
  const mentions = (state.mentions ?? []).flatMap((m) => {
    const end = m.start + m.text.length;
    if (pick && end > pick.start && m.start < pick.start + pick.item.insert.length - (draft.length - old.length))
      return [];
    if (end <= left) return /^[\p{L}\p{N}_]/u.test(draft.slice(end)) ? [] : [m];
    if (m.start >= old.length - right) return [{ ...m, start: m.start + draft.length - old.length }];
    return [];
  });
  if (pick?.item.recipientId)
    mentions.push({ start: pick.start, text: pick.item.insert.trimEnd(), recipientId: pick.item.recipientId });
  return mentions.length ? mentions.sort((a, b) => a.start - b.start) : undefined;
}
interface DraftText {
  mentions?: ComposerEnvelope['mentions'];
  draft: string;
  caret: number;
  quotes?: ComposerQuote[];
}
export interface ComposerSessionState {
  mentions?: ComposerEnvelope['mentions'];
  destination?: ComposerEnvelope['destination'];
  audienceRevision?: number;
  participationRevision?: number;
  targetProfileId?: string;
  targetProfileVersion?: number;
  quotes?: ComposerQuote[];
  stagedAttachments?: StagedComposerAttachment[];
  inactive?: DraftText;
  draft: string;
  caret: number;
  dismissedToken: number | null;
  attachments: ComposerAttachment[];
  attachmentError: string;
  nextAttachmentId: number;
  /** File batches still being read or uploaded; sending waits until they are staged. */
  pendingAttachments: number;
}

type ComposerState = Partial<Record<string, ComposerSessionState>>;

const EMPTY_COMPOSER_SESSION: ComposerSessionState = {
  draft: '',
  caret: 0,
  dismissedToken: null,
  attachments: [],
  attachmentError: '',
  nextAttachmentId: 0,
  pendingAttachments: 0,
};

/** Browser-only composer state, retained independently for each live session. */
export const composerStore = traceStore('composer', new Store<ComposerState>({}));

function composerStateOf(state: ComposerState, sessionId: string | null): ComposerSessionState {
  return (sessionId === null ? undefined : state[sessionId]) ?? EMPTY_COMPOSER_SESSION;
}

export function useComposerState(sessionId: string | null): ComposerSessionState {
  return useStore(composerStore, (state) => composerStateOf(state, sessionId));
}

export function updateComposerState(
  sessionId: string | null,
  update: (state: ComposerSessionState) => ComposerSessionState,
): void {
  if (sessionId === null) return;
  if (revoked.has(sessionId)) return;
  composerStore.setState((state) => {
    const previous = composerStateOf(state, sessionId);
    const next = update(previous);
    if (previous.mentions && next.mentions === previous.mentions && next.draft !== previous.draft)
      next.mentions = editMentions(previous, next.draft);
    if (shallow(previous, next)) return state;
    if (composerAccess(sessionId).writeAuthority === 'unverified_offline' && !scratch.has(sessionId))
      scratch.set(sessionId, actors.get(authorityOf(sessionId)) ?? null);
    revisions.set(sessionId, (revisions.get(sessionId) ?? 0) + 1);
    return { ...state, [sessionId]: next };
  });
}

export function isProtectedComposerDraft(state: ComposerSessionState | undefined): boolean {
  return (
    !!state &&
    ((state.destination ?? 'assistant') !== 'assistant' ||
      !!state.quotes?.some((q) => q.sourceJournal === 'people_only') ||
      !!state.stagedAttachments?.some((a) => a.stagingScope === 'people_only'))
  );
}

/** Switch text buffers, never carrying an upload or a pending batch across the audience boundary. */
export function setComposerDestination(
  sessionId: string | null,
  destination: 'assistant' | 'people_only',
  audienceRevision: number,
  participationRevision: number,
): void {
  updateComposerState(sessionId, (state) => {
    const revisions = { destination, audienceRevision, participationRevision };
    if ((state.destination ?? 'assistant') === destination) return { ...state, ...revisions };
    if (state.destination === 'consult') return state;
    return {
      ...EMPTY_COMPOSER_SESSION,
      ...state.inactive,
      ...revisions,
      nextAttachmentId: state.nextAttachmentId,
      inactive: { mentions: state.mentions, draft: state.draft, caret: state.caret, quotes: state.quotes },
    };
  });
}

/** Appends non-empty text to the latest draft for one session. */
export function appendComposerDraft(sessionId: string | null, text: string, atCaret = false): void {
  const transcript = text.trim();
  if (sessionId === null || transcript === '') return;
  updateComposerState(sessionId, (state) => {
    if (isProtectedComposerDraft(state)) return state;
    if (atCaret && state.caret < state.draft.length) {
      const before = state.draft.slice(0, state.caret);
      const after = state.draft.slice(state.caret);
      const inserted = before + (/\S$/.test(before) ? ' ' : '') + transcript;
      const draft = inserted + (/^[\s.,!?;:]/.test(after) ? '' : ' ') + after;
      return { ...state, draft, caret: inserted.length, dismissedToken: null };
    }
    const separator = state.draft === '' || /\s$/.test(state.draft) ? '' : ' ';
    const draft = `${state.draft}${separator}${transcript}`;
    return { ...state, draft, caret: draft.length, dismissedToken: null };
  });
}

/** Empties one session's draft and returns what it held. */
export function takeComposerDraft(sessionId: string | null): string {
  if (sessionId === null) return '';
  const current = composerStateOf(composerStore.state, sessionId);
  if (scratch.has(sessionId) || current.mentions?.length || isProtectedComposerDraft(current)) return '';
  const { draft } = current;
  if (draft !== '')
    updateComposerState(sessionId, (state) => ({ ...state, draft: '', caret: 0, dismissedToken: null }));
  return draft;
}

/** The open tab's context for one message. Slash commands, invalid items and failing reads send without it. */
export function tabComposerContext(
  read: TransientTab['composerContext'],
  sessionId: string,
  draft: string,
): WebPluginContextItem | undefined {
  // A slash command is an action: appended text would become its arguments (builtinCommandFrame).
  if (read === undefined || draft.trim().startsWith('/')) return undefined;
  let item: WebPluginContextItem | undefined;
  try {
    item = read(sessionId);
  } catch {
    return undefined; // Documented fallback: a plugin bug must not block the user's message.
  }
  if (item === undefined) return undefined;
  const { name, content, valid } = contextFields(item);
  if (!valid || new TextEncoder().encode(content).byteLength > MAX_COMPOSER_TEXT_BYTES) return undefined;
  return { ...item, label: name, content };
}

/** Adds structured plugin context without changing the visible composer draft. */
export function attachComposerContext(sessionId: string | null, item: WebPluginContextItem): void {
  if (sessionId === null) return;
  const { name, content, valid } = contextFields(item);
  updateComposerState(sessionId, (state) => {
    if (isProtectedComposerDraft(state)) return state;
    if (!valid) {
      return { ...state, attachmentError: 'Context needs a source, id, label, and content.' };
    }
    if (state.attachments.length >= MAX_COMPOSER_ATTACHMENTS) {
      return { ...state, attachmentError: `Only ${String(MAX_COMPOSER_ATTACHMENTS)} attachments are allowed.` };
    }
    const size = new TextEncoder().encode(content).byteLength;
    if (size > MAX_COMPOSER_TEXT_BYTES) {
      return { ...state, attachmentError: `${name} exceeds the 100 KB context limit.` };
    }
    const textBytes = inlineTextBytes(state.attachments);
    if (textBytes + size > MAX_COMPOSER_TOTAL_TEXT_BYTES) {
      return { ...state, attachmentError: `${name} exceeds the 200 KB total text limit.` };
    }
    return {
      ...state,
      attachments: [
        ...state.attachments,
        {
          id: `context-${String(state.nextAttachmentId)}`,
          kind: 'context',
          name,
          size,
          content,
          source: item.source,
          contextId: item.id,
          contextKind: item.kind,
          ...(item.url === undefined ? {} : { url: item.url }),
        },
      ],
      attachmentError: '',
      nextAttachmentId: state.nextAttachmentId + 1,
    };
  });
}

/**
 * Stages a capture as one image and one context chip in a single store update.
 * Nothing is transported until the reader explicitly submits or queues it.
 */
export function attachComposerCapture(sessionId: string | null, capture: ComposerCapture): void {
  if (sessionId === null) return;
  updateComposerState(sessionId, (state) => {
    if (isProtectedComposerDraft(state)) return state;
    if (!isCaptureShape(capture)) {
      return { ...state, attachmentError: 'Capture needs a base64 PNG or JPEG image and valid context.' };
    }
    const { name, content, valid } = contextFields(capture.context);
    if (!valid) {
      return { ...state, attachmentError: 'Capture needs a base64 PNG or JPEG image and valid context.' };
    }
    if (capture.data.length > Math.ceil(MAX_COMPOSER_IMAGE_BYTES / 3) * 4) {
      return { ...state, attachmentError: `${name} exceeds the 10 MB image limit.` };
    }
    const decodedImage = decodeCanonicalBase64(capture.data);
    if (decodedImage === null || !validCaptureDimensions(decodedImage, capture.mimeType)) {
      return { ...state, attachmentError: 'Capture needs a base64 PNG or JPEG image and valid context.' };
    }
    const imageSize = decodedImage.length;
    if (state.attachments.length > MAX_COMPOSER_ATTACHMENTS - 2) {
      return { ...state, attachmentError: `Only ${String(MAX_COMPOSER_ATTACHMENTS)} attachments are allowed.` };
    }
    if (imageSize > MAX_COMPOSER_IMAGE_BYTES) {
      return { ...state, attachmentError: `${name} exceeds the 10 MB image limit.` };
    }
    const imageBytes = state.attachments.reduce(
      (total, attachment) => total + (attachment.kind === 'image' ? attachment.size : 0),
      0,
    );
    if (imageBytes + imageSize > MAX_COMPOSER_TOTAL_IMAGE_BYTES) {
      return { ...state, attachmentError: `${name} exceeds the 20 MB total image limit.` };
    }
    const contextSize = new TextEncoder().encode(content).byteLength;
    if (contextSize > MAX_COMPOSER_TEXT_BYTES) {
      return { ...state, attachmentError: `${name} exceeds the 100 KB context limit.` };
    }
    const textBytes = inlineTextBytes(state.attachments);
    if (textBytes + contextSize > MAX_COMPOSER_TOTAL_TEXT_BYTES) {
      return { ...state, attachmentError: `${name} exceeds the 200 KB total text limit.` };
    }

    const imageId = state.nextAttachmentId;
    const extension = capture.mimeType === 'image/png' ? 'png' : 'jpg';
    return {
      ...state,
      attachments: [
        ...state.attachments,
        {
          id: `capture-${String(imageId)}`,
          kind: 'image',
          name: `${name}.${extension}`,
          size: imageSize,
          dataUrl: `data:${capture.mimeType};base64,${capture.data}`,
          data: capture.data,
          mimeType: capture.mimeType,
        },
        {
          id: `context-${String(imageId + 1)}`,
          kind: 'context',
          name,
          size: contextSize,
          content,
          source: capture.context.source,
          contextId: capture.context.id,
          contextKind: capture.context.kind,
          ...(capture.context.url === undefined ? {} : { url: capture.context.url }),
        },
      ],
      attachmentError: '',
      nextAttachmentId: imageId + 2,
    };
  });
}
/** Adds message text as a Markdown blockquote and leaves the caret ready for an instruction. */
export function appendComposerQuote(sessionId: string | null, text: string, quote?: ComposerQuote): number | null {
  const transcript = text.trim().replace(/\r\n?/g, '\n');
  if (sessionId === null || transcript === '') return null;
  let caret = 0;
  updateComposerState(sessionId, (state) => {
    const draft = formatQuotedDraft(state.draft, transcript);
    caret = draft.length;
    return {
      ...state,
      draft,
      caret,
      dismissedToken: null,
      ...(quote ? { quotes: [...(state.quotes ?? []), quote] } : {}),
    };
  });
  return caret;
}

/** Empties the composer but keeps the id counter and pending batches, so a batch still uploading lands with a fresh id. */
export function clearComposerState(sessionId: string | null): void {
  if (sessionId === null) return;
  updateComposerState(
    sessionId,
    ({ nextAttachmentId, pendingAttachments, inactive, destination, audienceRevision, participationRevision }) => ({
      inactive,
      destination,
      audienceRevision,
      participationRevision,
      ...EMPTY_COMPOSER_SESSION,
      nextAttachmentId,
      pendingAttachments,
    }),
  );
}

/** A session that left takes its unfinished composer state with it. */
export function dropComposerState(sessionId: string): void {
  scratch.delete(sessionId);
  revisions.delete(sessionId);
  pending.delete(sessionId);
  verifiedRooms.delete(sessionId);
  composerStore.setState((state) => {
    if (!(sessionId in state)) return state;
    const next = { ...state };
    delete next[sessionId];
    return next;
  });
}

const DRAFT_STORAGE_KEY = 'po:composer-drafts';

export interface StoredComposerDraftV2 extends ComposerEnvelope, DraftText {
  quotes: ComposerQuote[];
  hostAuthOwnerEpoch: number;
  deliveryState: 'draft';
  active: boolean;
}

const actors = new Map<string, ComposerAccountKey>();
const verifiedRooms = new Map<
  string,
  Pick<StoredComposerDraftV2, 'workspaceId' | 'hostAuthOwnerEpoch' | 'audienceRevision' | 'participationRevision'>
>();
const scratch = new Map<string, ComposerAccountKey | null>();
const revoked = new Set<string>();
const revisions = new Map<string, number>();
const epochOf = (id: string) => sessionsStore.state.hostAuthOwnerEpochs?.[splitHostId(id)?.hostId ?? 'default'] ?? 0;
const pending = new Map<string, StoredComposerDraftV2[]>();
const authorityOf = (id: string) => splitHostId(id)?.hostId ?? 'local';
const workspaceOf = (id: string) => sessionsStore.state.byId[id]?.summary.workspaceId ?? null;

/** Only a live room read can establish the actor. A socket ID or a cached display name cannot. */
export function bindComposerActor(
  sessionId: string,
  actorId: string | null,
  audienceRevision = 0,
  participationRevision = 0,
): void {
  const hostId = authorityOf(sessionId);
  const relayPartition = accountRelayPartition(hostId);
  const accountKey =
    actorId && relayPartition !== null
      ? {
          userId: actorId,
          orgId: accountStore.state.account?.org ?? null,
          issuer: accountStore.state.account?.issuer,
          relayPartition,
        }
      : null;
  const previous = actors.get(hostId);
  if (!accountKey || (previous && !sameComposerAccount(previous, accountKey))) {
    actors.delete(hostId);
    for (const id of verifiedRooms.keys()) if (authorityOf(id) === hostId) verifiedRooms.delete(id);
    for (const id of [...Object.keys(composerStore.state), ...pending.keys()])
      if (authorityOf(id) === hostId) {
        pending.delete(id);
        dropComposerState(id);
      }
  }
  // A relay never resumes executable offline work from a previous admission.
  setOutboxAccount(hostId, relayPartition === undefined ? accountKey : null, () => epochOf(sessionId));
  if (!accountKey) return;
  revoked.delete(sessionId);
  if (scratch.has(sessionId) && !sameComposerAccount(scratch.get(sessionId), accountKey)) dropComposerState(sessionId);
  scratch.delete(sessionId);
  if (!previous && relayPartition) restorePartition(relayPartition);
  actors.set(hostId, accountKey);
  verifiedRooms.set(sessionId, {
    workspaceId: workspaceOf(sessionId),
    hostAuthOwnerEpoch: epochOf(sessionId),
    audienceRevision,
    participationRevision,
  });
  setOutboxRoom(hostId, sessionId, workspaceOf(sessionId), audienceRevision, participationRevision, redactComposer);
  restoreBoundDraft(sessionId, accountKey);
}

onAccountRelayChange((hostId) => {
  if (actors.get(hostId)?.relayPartition) saveComposerDrafts();
  markHostAuthOwnerChanged(hostId);
  if (splitHostId(sessionsStore.state.activeId ?? '')?.hostId === hostId) setActiveSession(null);
  applySessionInteractions({}, hostId);
  applySessionsSnapshot({ sessions: [] }, hostId);
  applySessionAssistantSettings({}, hostId);
  actors.delete(hostId);
  setOutboxAccount(hostId, null);
});

// A host owner can change without changing the dashboard account.
let epochs = sessionsStore.state.hostAuthOwnerEpochs;
sessionsStore.subscribe(() => {
  const next = sessionsStore.state.hostAuthOwnerEpochs;
  if (next === epochs) return;
  const previous = epochs;
  epochs = next;
  const ids = new Set([...verifiedRooms.keys(), ...pending.keys(), ...Object.keys(composerStore.state)]);
  for (const id of ids) {
    const host = splitHostId(id)?.hostId ?? 'default';
    if ((previous?.[host] ?? 0) === epochOf(id)) continue;
    if (actors.delete(authorityOf(id))) setOutboxAccount(authorityOf(id), null);
    dropComposerState(id);
  }
});

let owner = accountStore.state.draftOwnerKey;
accountStore.subscribe(() => {
  const next = accountStore.state.draftOwnerKey;
  if (owner === next) return;
  if (owner && next) saveComposerDrafts();
  invalidateAccountRelays();
  for (const host of actors.keys()) setOutboxAccount(host, null);
  actors.clear();
  verifiedRooms.clear();
  resetComposerStore();
  void purgeAllOutbox().catch((error: unknown) => dashboardLogger.warn('Offline purge failed', { error }));
  if (!next) {
    try {
      window.sessionStorage.removeItem(draftStorageKey());
    } catch {
      dashboardLogger.warn('Could not clear session drafts after an account change');
    }
  }
  owner = next;
  if (owner) restorePartition();
});

function draftStorageKey(partition?: string) {
  if (partition) return DRAFT_STORAGE_KEY + ':' + partition;
  return owner ? DRAFT_STORAGE_KEY + ':direct:' + owner : DRAFT_STORAGE_KEY;
}

// Keep the envelope ID stable only for the exact revision dispatched by this tab.
export const submittedDraftIds = new WeakMap<ComposerSessionState, string>();
export function promptStorageKey(id: string) {
  return (
    draftStorageKey(accountRelayPartition(authorityOf(id)) ?? undefined) +
    ':submit:' +
    JSON.stringify([authorityOf(id), epochOf(id), workspaceOf(id), id])
  );
}

export function acknowledgeRestoredDraft(id: string, request: string) {
  const draft = composerStore.state[id];
  if (draft && submittedDraftIds.get(draft) === request) clearComposerState(id);
  const stored = pending.get(id);
  if (stored)
    pending.set(
      id,
      stored.filter((entry) => entry.clientRequestId !== request),
    );
}

function storedDraft(
  sessionId: string,
  accountKey: ComposerAccountKey,
  state: ComposerSessionState,
  text: DraftText,
  active: boolean,
): StoredComposerDraftV2 {
  const createdAt = Date.now();
  const destination = state.destination ?? 'assistant';
  const entry: Omit<StoredComposerDraftV2, 'payloadDigest'> = {
    schemaVersion: 2,
    accountKey,
    hostId: authorityOf(sessionId),
    hostAuthOwnerEpoch: epochOf(sessionId),
    workspaceId: workspaceOf(sessionId),
    sessionId,
    destination: active ? destination : destination === 'assistant' ? 'people_only' : 'assistant',
    targetProfileId: state.targetProfileId ?? null,
    targetProfileVersion: state.targetProfileVersion ?? null,
    audienceRevision: state.audienceRevision ?? verifiedRooms.get(sessionId)?.audienceRevision ?? 0,
    participationRevision: state.participationRevision ?? verifiedRooms.get(sessionId)?.participationRevision ?? 0,
    mentions: text.mentions,
    quotes: text.quotes ?? [],
    attachments: active ? (state.stagedAttachments ?? []) : [],
    clientRequestId: (active && submittedDraftIds.get(state)) || createComposerRequestId(),
    createdAt,
    expiresAt: createdAt + 86_400_000,
    deliveryState: 'draft',
    draft: text.draft,
    caret: text.caret,
    active,
  };
  return { ...entry, payloadDigest: composerPayloadDigest(entry, text.draft) };
}

/** Only text, provenance and opaque staging references survive a reload, never base64 or local paths. */
export function saveComposerDrafts(): void {
  try {
    const drafts = [...pending.values()].flat();
    for (const [id, state] of Object.entries(composerStore.state)) {
      const accountKey = actors.get(authorityOf(id));
      if (!state || !accountKey || !verifiedRoom(id) || scratch.has(id)) continue;
      if (state.draft || state.stagedAttachments?.length || state.inactive?.draft)
        drafts.push(storedDraft(id, accountKey, state, state, true));
      if (state.inactive?.draft) drafts.push(storedDraft(id, accountKey, state, state.inactive, false));
    }
    const partitions = new Set([undefined, ...Array.from(actors.values(), (actor) => actor.relayPartition)]);
    for (const partition of partitions) {
      const key = draftStorageKey(partition);
      const entries = drafts.filter((entry) => entry.accountKey.relayPartition === partition);
      if (!entries.length) window.sessionStorage.removeItem(key);
      else window.sessionStorage.setItem(key, JSON.stringify(entries));
    }
  } catch {
    // Allow required reloads without logging potentially sensitive draft content.
    dashboardLogger.warn(
      'Could not update session storage for composer drafts. Drafts may be stale or missing after reload.',
    );
  }
}

function restoreBoundDraft(id: string, accountKey: ComposerAccountKey) {
  const stored = pending.get(id);
  const room = verifiedRoom(id);
  if (!stored || !room) return;
  pending.delete(id);
  const entries = stored.filter(
    (entry) =>
      sameComposerAccount(accountKey, entry.accountKey) &&
      (accountKey.relayPartition !== undefined || entry.hostAuthOwnerEpoch === room.hostAuthOwnerEpoch) &&
      entry.workspaceId === room.workspaceId &&
      entry.audienceRevision === room.audienceRevision &&
      entry.participationRevision === room.participationRevision &&
      entry.expiresAt > Date.now(),
  );
  const active = entries.find((entry) => entry.active);
  if (!active || composerStore.state[id]?.draft) return;
  const other = entries.find(
    (entry) => !entry.active && entry.destination !== active.destination && entry.destination !== 'consult',
  );
  const text = (entry: StoredComposerDraftV2) => ({
    draft: entry.draft,
    caret: Math.max(0, Math.min(entry.caret, entry.draft.length)),
    mentions: entry.mentions,
    quotes: entry.quotes,
  });
  updateComposerState(id, (state) => {
    const restored = {
      ...state,
      ...text(active),
      inactive: other && text(other),
      destination: active.destination,
      targetProfileId: active.targetProfileId ?? undefined,
      targetProfileVersion: active.targetProfileVersion ?? undefined,
      audienceRevision: active.audienceRevision,
      participationRevision: active.participationRevision,
      stagedAttachments: active.attachments.filter((a) => a.expiresAt > Date.now()),
    };
    submittedDraftIds.set(restored, active.clientRequestId);
    return restored;
  });
}

export function restoreComposerDrafts(): void {
  restorePartition();
  for (const account of actors.values()) if (account.relayPartition) restorePartition(account.relayPartition);
}

function restorePartition(partition?: string) {
  try {
    const key = draftStorageKey(partition);
    const raw = window.sessionStorage.getItem(key);
    window.sessionStorage.removeItem(key);
    if (!raw) return;
    const entries: unknown = JSON.parse(raw);
    // v1 is keyed only by session; never expose or copy an unverifiable body.
    if (!Array.isArray(entries)) return;
    for (const entry of entries as StoredComposerDraftV2[]) {
      if (
        !validComposerEnvelope(entry) ||
        entry.hostId !== authorityOf(entry.sessionId) ||
        entry.accountKey.relayPartition !== partition ||
        accountRelayPartition(entry.hostId) !== partition ||
        (!partition && entry.hostAuthOwnerEpoch !== epochOf(entry.sessionId)) ||
        revoked.has(entry.sessionId) ||
        entry.deliveryState !== 'draft' ||
        typeof entry.draft !== 'string' ||
        entry.mentions?.some((m) => !entry.draft.startsWith(m.text, m.start)) ||
        !Number.isSafeInteger(entry.caret) ||
        typeof entry.active !== 'boolean' ||
        entry.payloadDigest !== composerPayloadDigest(entry, entry.draft)
      )
        continue;
      pending.set(entry.sessionId, [...(pending.get(entry.sessionId) ?? []), entry]);
    }
    for (const id of pending.keys()) {
      const accountKey = actors.get(authorityOf(id));
      if (accountKey) restoreBoundDraft(id, accountKey);
    }
  } catch {
    /* Ignore malformed or unavailable storage. */
  }
}

/** Test seam. */
export function resetComposerStore(): void {
  composerStore.setState(() => ({}));
  scratch.clear();
  revoked.clear();
  revisions.clear();
  pending.clear();
}

function verifiedRoom(id: string) {
  const room = verifiedRooms.get(id);
  return room && room.workspaceId === workspaceOf(id) && room.hostAuthOwnerEpoch === epochOf(id) ? room : undefined;
}

export interface ComposerAccess {
  readAccess: 'readable' | 'redacted_revoked' | 'unknown';
  writeAuthority: 'interactive' | 'cached_authorized' | 'read_only' | 'unverified_offline' | 'auth_denied' | 'revoked';
  transportFreshness: 'live' | 'stale' | 'offline';
}

export function composerAccess(id: string): ComposerAccess {
  const meta = sessionsStore.state.byId[id];
  const transportFreshness = meta?.attach === 'attached' ? 'live' : meta?.attach === 'offline' ? 'offline' : 'stale';
  if (revoked.has(id) || accountRelayPartition(authorityOf(id)) === null)
    return { readAccess: 'redacted_revoked', writeAuthority: 'revoked', transportFreshness };
  const room = verifiedRoom(id);
  const projected = sessionsStore.state.interactions?.[id] !== undefined;
  const readAccess = room || transportFreshness === 'live' || (meta && projected) ? 'readable' : 'unknown';
  let writeAuthority: ComposerAccess['writeAuthority'];
  if (meta?.attach === 'refused') writeAuthority = 'auth_denied';
  else if (scratch.has(id) || (transportFreshness === 'offline' && !room && !projected))
    writeAuthority = 'unverified_offline';
  else if (!meta?.canInteract || meta.summary.dormant) writeAuthority = 'read_only';
  // A projected session can accept a hub prompt before its protocol binds. Text
  // entered here belongs to the current owner, not anonymous offline scratch.
  else if (projected && !room && (meta.attach === 'connecting' || meta.attach === 'detached'))
    writeAuthority = 'read_only';
  else if (transportFreshness === 'live') writeAuthority = 'interactive';
  else writeAuthority = room ? 'cached_authorized' : 'unverified_offline';
  return { readAccess, writeAuthority, transportFreshness };
}

function redactComposer(id: string) {
  if (revoked.has(id)) return;
  revoked.add(id);
  dropComposerState(id);
}

/** Only a confirmed revocation redacts the session. A viewer projection is not a revocation. */
export function revokeComposerAccess(id: string): Promise<void> {
  redactComposer(id);
  return pauseRevokedOutbox(authorityOf(id), id);
}

export function offlineDraftBlockReason(
  id: string,
  context?: { hasContext?: boolean; collaborative?: boolean },
): string | null {
  const draft = composerStore.state[id];
  if (!verifiedRoom(id) || composerAccess(id).writeAuthority !== 'cached_authorized')
    return 'Reconnect to verify you can send here.';
  return offlineComposerBlockReason({ ...draft, ...context, message: draft?.draft ?? '' });
}

export function outboxComposer(id: string) {
  return {
    read(item: OutboxItem) {
      const room = verifiedRoom(id);
      const draft = composerStore.state[id];
      const { writeAuthority } = composerAccess(id);
      if (
        !room ||
        (writeAuthority !== 'interactive' && writeAuthority !== 'cached_authorized') ||
        item.sessionId !== id ||
        item.authority !== item.hostId ||
        item.hostId !== authorityOf(id) ||
        !sameComposerAccount(actors.get(item.hostId), item.accountKey) ||
        item.hostAuthOwnerEpoch !== room.hostAuthOwnerEpoch ||
        item.workspaceId !== room.workspaceId ||
        item.audienceRevision !== room.audienceRevision ||
        item.participationRevision !== room.participationRevision ||
        offlineComposerBlockReason(item) ||
        offlineComposerBlockReason({ ...draft, message: item.message })
      )
        return null;
      return { draft: draft?.draft ?? '', revision: revisions.get(id) ?? 0 };
    },
    commit(draft: string) {
      const revision = revisions.get(id) ?? 0;
      updateComposerState(id, (state) => ({ ...state, draft, caret: draft.length, dismissedToken: null }));
      // A same-text replacement still consumes the current revision.
      if ((revisions.get(id) ?? 0) === revision) revisions.set(id, revision + 1);
    },
  };
}

export function replaceComposerFromOutbox(sessionId: string, requestId: string) {
  return replaceOutboxItem(requestId, outboxComposer(sessionId));
}

export function undoComposerReplacement(sessionId: string, record: ReplacementRecord) {
  return undoOutboxReplacement(record, outboxComposer(sessionId));
}

export function resolveComposerReplacementConflict(
  sessionId: string,
  record: ReplacementRecord,
  choice: 'restore-original' | 'keep-draft',
) {
  return resolveReplacementConflict(record, outboxComposer(sessionId), choice);
}
