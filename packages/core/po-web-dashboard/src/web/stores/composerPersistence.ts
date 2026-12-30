import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';

import { splitHostId } from '../lib/hostIdentity';

export interface ComposerAccountKey {
  readonly issuer?: string;
  readonly relayPartition?: string;
  readonly userId: string;
  readonly orgId: string | null;
}

export interface ComposerQuote {
  sourceJournal: 'assistant' | 'people_only';
  sourceEventId: string;
  sourceAuthorId: string;
  excerptDigest: string;
}

export interface StagedComposerAttachment {
  stagedId: string;
  stagingScope: 'assistant' | 'people_only';
  expiresAt: number;
}

export interface SelectedMention {
  start: number;
  text: string;
  recipientId: string;
}
export function recipientIds(mentions?: SelectedMention[]) {
  return [...new Set(mentions?.map((m) => m.recipientId))];
}
export interface ComposerEnvelope {
  mentions?: SelectedMention[];
  readonly schemaVersion: 2;
  readonly accountKey: ComposerAccountKey;
  readonly hostId: string;
  readonly hostAuthOwnerEpoch?: number;
  readonly workspaceId: string | null;
  readonly sessionId: string;
  readonly destination: 'assistant' | 'people_only' | 'consult';
  readonly targetProfileId: string | null;
  readonly targetProfileVersion: number | null;
  readonly audienceRevision: number;
  readonly participationRevision: number;
  readonly quotes: ComposerQuote[];
  readonly attachments: StagedComposerAttachment[];
  readonly clientRequestId: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly payloadDigest: string;
}

export function createComposerRequestId(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const view = new DataView(bytes.buffer);
  view.setBigUint64(0, (BigInt(Date.now()) << 16n) | BigInt(view.getUint16(6)));
  bytes[6] = (bytes[6]! & 15) | 112;
  bytes[8] = (bytes[8]! & 63) | 128;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

export function sameComposerAccount(left: ComposerAccountKey | null | undefined, right: ComposerAccountKey): boolean {
  return (
    left?.userId === right.userId &&
    left.orgId === right.orgId &&
    left.issuer === right.issuer &&
    left.relayPartition === right.relayPartition
  );
}

/** Match peoplePayloadDigest and assistantPayloadDigest on the authoritative host. */
export function composerPayloadDigest(entry: Omit<ComposerEnvelope, 'payloadDigest'>, message: string): string {
  return sha256(
    JSON.stringify([
      splitHostId(entry.sessionId)?.localId ?? entry.sessionId,
      entry.clientRequestId,
      entry.expiresAt,
      entry.audienceRevision,
      entry.participationRevision,
      entry.destination,
      ...(entry.destination === 'assistant'
        ? ['next_run', null]
        : entry.destination === 'consult'
          ? [entry.targetProfileId, entry.targetProfileVersion]
          : []),
      message,
      entry.attachments.map((a) => a.stagedId),
      entry.quotes.map((q) => [q.sourceJournal, q.sourceEventId, q.sourceAuthorId, q.excerptDigest]),
      ...(entry.mentions?.length ? ['addressed', recipientIds(entry.mentions), null] : []),
    ]),
  );
}

export function validComposerEnvelope(entry: ComposerEnvelope): boolean {
  return (
    entry?.schemaVersion === 2 &&
    typeof entry.accountKey?.userId === 'string' &&
    !!entry.accountKey.userId &&
    (entry.accountKey.issuer === undefined || typeof entry.accountKey.issuer === 'string') &&
    (entry.accountKey.relayPartition === undefined || typeof entry.accountKey.relayPartition === 'string') &&
    (entry.accountKey.orgId === null || typeof entry.accountKey.orgId === 'string') &&
    typeof entry.hostId === 'string' &&
    (entry.hostAuthOwnerEpoch === undefined ||
      (Number.isSafeInteger(entry.hostAuthOwnerEpoch) && entry.hostAuthOwnerEpoch >= 0)) &&
    typeof entry.sessionId === 'string' &&
    (splitHostId(entry.sessionId)?.hostId ?? entry.hostId) === entry.hostId &&
    (entry.workspaceId === null || typeof entry.workspaceId === 'string') &&
    ['assistant', 'people_only', 'consult'].includes(entry.destination) &&
    Number.isSafeInteger(entry.audienceRevision) &&
    Number.isSafeInteger(entry.participationRevision) &&
    entry.audienceRevision >= 0 &&
    entry.participationRevision >= 0 &&
    (entry.targetProfileId === null || typeof entry.targetProfileId === 'string') &&
    (entry.targetProfileVersion === null || Number.isSafeInteger(entry.targetProfileVersion)) &&
    Number.isSafeInteger(entry.createdAt) &&
    Number.isSafeInteger(entry.expiresAt) &&
    entry.expiresAt > entry.createdAt &&
    entry.expiresAt - entry.createdAt <= 86_400_000 &&
    typeof entry.clientRequestId === 'string' &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu.test(entry.clientRequestId) &&
    (entry.mentions === undefined ||
      (Array.isArray(entry.mentions) &&
        entry.mentions.every(
          (m) =>
            Number.isSafeInteger(m?.start) &&
            m.start >= 0 &&
            typeof m.text === 'string' &&
            m.text.startsWith('@') &&
            typeof m.recipientId === 'string' &&
            !!m.recipientId,
        ))) &&
    Array.isArray(entry.quotes) &&
    entry.quotes.every(
      (q) =>
        (q?.sourceJournal === 'assistant' || q?.sourceJournal === 'people_only') &&
        typeof q.sourceEventId === 'string' &&
        typeof q.sourceAuthorId === 'string' &&
        /^[a-f0-9]{64}$/iu.test(q.excerptDigest),
    ) &&
    Array.isArray(entry.attachments) &&
    entry.attachments.every(
      (a) =>
        a?.stagingScope === entry.destination && typeof a.stagedId === 'string' && Number.isSafeInteger(a.expiresAt),
    )
  );
}

/** Inspect the original composition before formatting it into plain text. */
export function offlineComposerBlockReason(input: {
  message: string;
  delivery?: string;
  intent?: string;
  destination?: string;
  attachments?: readonly unknown[];
  stagedAttachments?: readonly unknown[];
  pendingAttachments?: number;
  quotes?: readonly unknown[];
  mentions?: readonly unknown[];
  targetProfileId?: string | null;
  targetProfileVersion?: number | null;
  targetOperationId?: string | null;
  hasContext?: boolean;
  collaborative?: boolean;
}): string | null {
  if (
    (input.intent !== undefined && input.intent !== 'next_run') ||
    (input.delivery !== undefined && input.delivery !== 'next_run') ||
    input.targetOperationId != null
  )
    return 'Reconnect to send anything other than a new message.';
  if (
    (input.destination !== undefined && input.destination !== 'assistant') ||
    input.collaborative ||
    input.mentions?.length ||
    input.targetProfileId != null ||
    input.targetProfileVersion != null
  )
    return 'Reconnect to send to people or another assistant.';
  if (
    input.attachments?.length ||
    input.stagedAttachments?.length ||
    input.pendingAttachments ||
    input.hasContext ||
    input.quotes?.length ||
    /^> /mu.test(input.message)
  )
    return 'Reconnect to send attachments, quotes or context.';
  if (!input.message.trim()) return 'Type a message first.';
  return input.message.trimStart().startsWith('/') ? 'Reconnect to run commands.' : null;
}
