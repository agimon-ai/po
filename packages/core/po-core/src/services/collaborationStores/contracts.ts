import { Context, type Effect } from 'effect';

import type { CollaborationStoreError } from '../../dataTypes/collaborationStoreErrors';

/** Host-verified identity, never populated from a client-supplied author. Providers
 * must recheck the epoch and grant at the transaction boundary for each operation. */
export interface CollaborationAccess {
  readonly sessionId: string;
  readonly actorId: string;
  readonly accessEpoch: number;
}

type Result<A> = Effect.Effect<A, CollaborationStoreError>;

export interface AccessEpochGuardShape {
  readonly current: (sessionId: string, actorId: string) => Result<number>;
  readonly check: (access: CollaborationAccess) => Result<void>;
  /** Invalidate outstanding grants for this actor in this session. */
  readonly advance: (sessionId: string, actorId: string) => Result<number>;
}
export class AccessEpochGuard extends Context.Service<AccessEpochGuard, AccessEpochGuardShape>()(
  '@agimon-ai/po-core/AccessEpochGuard',
) {}

export interface PeopleJournalEvent {
  readonly sessionId: string;
  readonly eventId: string;
  readonly actorId: string;
  readonly sequence: number;
  readonly body: string;
  readonly createdAt: number;
  readonly attachmentIds: readonly string[];
  readonly clientRequestId: string;
  readonly payloadDigest: string;
}

export interface PeopleJournalStoreShape {
  /** Append and promote only unexpired stages bound to this author, session and
   * destination, atomically. A reused request ID with a different digest conflicts. */
  readonly append: (
    access: CollaborationAccess,
    message: Pick<PeopleJournalEvent, 'body' | 'clientRequestId' | 'payloadDigest'> & {
      readonly stagedIds: readonly string[];
      readonly expiresAt: number;
    },
  ) => Result<PeopleJournalEvent>;
  readonly page: (
    access: CollaborationAccess,
    options: { readonly beforeSequence?: number; readonly limit: number },
  ) => Result<readonly PeopleJournalEvent[]>;
  readonly get: (access: CollaborationAccess, eventId: string) => Result<PeopleJournalEvent>;
}
export class PeopleJournalStore extends Context.Service<PeopleJournalStore, PeopleJournalStoreShape>()(
  '@agimon-ai/po-core/PeopleJournalStore',
) {}

export interface HumanAttachmentMetadata {
  readonly fileName: string;
  readonly mediaType: string;
  readonly byteLength: number;
}

export interface StagedHumanAttachment extends HumanAttachmentMetadata {
  readonly stagedId: string;
  readonly destination: 'people_only';
  readonly expiresAt: number;
}

export interface HumanAttachmentStagingShape {
  /** Keep storage keys private. Return an opaque handle, not a workspace path. */
  readonly stage: (
    access: CollaborationAccess,
    upload: Pick<StagedHumanAttachment, 'destination' | 'fileName' | 'mediaType'> & { readonly bytes: Uint8Array },
  ) => Result<StagedHumanAttachment>;
  readonly cancel: (access: CollaborationAccess, stagedId: string) => Result<void>;
  readonly purgeExpired: (sessionId: string, now: number) => Result<number>;
}
export class HumanAttachmentStaging extends Context.Service<HumanAttachmentStaging, HumanAttachmentStagingShape>()(
  '@agimon-ai/po-core/HumanAttachmentStaging',
) {}

export interface HumanAttachment extends HumanAttachmentMetadata {
  readonly attachmentId: string;
  readonly actorId: string;
  readonly eventId: string;
}

/** Only journal append can publish a staged upload. */
export interface HumanAttachmentStoreShape {
  readonly list: (access: CollaborationAccess, eventId: string) => Result<readonly HumanAttachment[]>;
  readonly read: (
    access: CollaborationAccess,
    attachmentId: string,
  ) => Result<HumanAttachment & { readonly bytes: Uint8Array }>;
}
export class HumanAttachmentStore extends Context.Service<HumanAttachmentStore, HumanAttachmentStoreShape>()(
  '@agimon-ai/po-core/HumanAttachmentStore',
) {}

export interface AssistantParticipationDoc {
  readonly state: 'on' | 'pending-off' | 'off';
  readonly revision: number;
}

export interface ParticipationStoreShape {
  readonly read: (access: CollaborationAccess) => Result<AssistantParticipationDoc>;
  readonly compareAndSet: (
    access: CollaborationAccess,
    expectedRevision: number,
    state: AssistantParticipationDoc['state'],
  ) => Result<AssistantParticipationDoc>;
}
export class ParticipationStore extends Context.Service<ParticipationStore, ParticipationStoreShape>()(
  '@agimon-ai/po-core/ParticipationStore',
) {}

export interface AttentionTarget {
  readonly journal: 'people_only' | 'assistant';
  readonly eventId: string;
}
export interface AttentionItem {
  readonly kind: 'mention' | 'reply';
  readonly messageId: string;
  readonly mentionId: string;
  readonly createdAt: number;
}
export interface AttentionStoreShape {
  readonly record: (
    access: CollaborationAccess,
    target: AttentionTarget & { readonly recipientId: string; readonly kind: AttentionItem['kind'] },
  ) => Result<void>;
  readonly author: (access: CollaborationAccess, target: AttentionTarget) => Result<string>;
  readonly list: (access: CollaborationAccess) => Result<readonly AttentionItem[]>;
  readonly ackMention: (access: CollaborationAccess, args: { readonly mentionId: string }) => Result<{ ok: true }>;
  readonly updateReadWatermark: (
    access: CollaborationAccess,
    args: { readonly journal: AttentionTarget['journal']; readonly sequence: number },
  ) => Result<{ ok: true }>;
  readonly lookupMessageWindow: (
    access: CollaborationAccess,
    args: AttentionTarget & { readonly limit: number },
  ) => Result<{ journal: AttentionTarget['journal']; eventIds: string[] }>;
}
export class AttentionStore extends Context.Service<AttentionStore, AttentionStoreShape>()(
  '@agimon-ai/po-core/AttentionStore',
) {}
