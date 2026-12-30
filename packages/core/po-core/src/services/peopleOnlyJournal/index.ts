import { Clock, Effect } from 'effect';
import type { Static } from 'typebox';

import { CollaborationStoreError } from '../../dataTypes/collaborationStoreErrors';
import type { PoSessionCollaborationDeliveryContract } from '../../schemas/protocolSessionDeliveryContract';
import {
  AccessEpochGuard,
  ParticipationStore,
  PeopleJournalStore,
  type CollaborationAccess,
  type PeopleJournalEvent,
} from '../collaborationStores';
import { sha256 } from '../runtimeIdentity';

type Delivery = typeof PoSessionCollaborationDeliveryContract.spec.methods;
type Post = Static<Delivery['postHumanMessage']['args']>;
type Share = Static<Delivery['shareHumanMessageWithAssistant']['args']>;
type Quote = Post['quotes'][number];
type Source = Pick<PeopleJournalEvent, 'sessionId' | 'eventId' | 'actorId' | 'body'>;
/** Must resolve exclusively against the authorized assistant transcript, never a merged timeline. */
export type ResolveAssistantQuote = (
  access: CollaborationAccess,
  eventId: string,
) => Effect.Effect<Source | undefined, CollaborationStoreError>;

/** Fixed field order, independent of transport object key order. Arrays retain display order. */
export function peoplePayloadDigest(
  sessionId: string,
  args: Omit<Post, 'payloadDigest'> | Omit<Share, 'payloadDigest'>,
) {
  const content =
    'message' in args
      ? [
          'people_only',
          args.message,
          args.stagedIds,
          args.quotes.map((q) => [q.sourceJournal, q.sourceEventId, q.sourceAuthorId, q.excerptDigest]),
        ]
      : ['share', args.sourceEventId, args.excerptDigest];
  return sha256(
    JSON.stringify([
      sessionId,
      args.clientRequestId,
      args.expiresAt,
      args.audienceRevision,
      args.participationRevision,
      ...content,
      ...('recipientIds' in args
        ? ['addressed', args.recipientIds, 'replyTo' in args ? (args.replyTo ?? null) : null]
        : []),
    ]),
  );
}

function reject(code: CollaborationStoreError['code']) {
  return Effect.fail(new CollaborationStoreError({ code }));
}

function checkSubmission(access: CollaborationAccess, args: Post | Share) {
  return Effect.gen(function* () {
    yield* (yield* AccessEpochGuard).check(access);
    if ((yield* Clock.currentTimeMillis) >= args.expiresAt) return yield* reject('expired');
    if (peoplePayloadDigest(access.sessionId, args) !== args.payloadDigest.toLowerCase())
      return yield* reject('conflict');
  });
}

// The private store has one opaque body column. Keep provenance across restarts without
// copying quoted text or attachment locations into a new message.
function decode(body: string) {
  return Effect.try({
    try: () => {
      const record = JSON.parse(body);
      if (typeof record?.message !== 'string' || !Array.isArray(record.quotes))
        throw new Error('Invalid journal entry');
      return { message: record.message as string, quoted: record.quotes.length > 0 };
    },
    catch: () => new CollaborationStoreError({ code: 'unavailable' }),
  });
}

function matches(access: CollaborationAccess, quote: Quote, source: Source | undefined) {
  return (
    source?.sessionId === access.sessionId &&
    source.eventId === quote.sourceEventId &&
    source.actorId === quote.sourceAuthorId &&
    sha256(source.body) === quote.excerptDigest.toLowerCase()
  );
}

export function checkAssistantQuotes(
  access: CollaborationAccess,
  quotes: readonly Quote[],
  resolveAssistant?: ResolveAssistantQuote,
) {
  return Effect.gen(function* () {
    yield* (yield* AccessEpochGuard).check(access);
    for (const quote of quotes) {
      if (quote.sourceJournal !== 'assistant' || !resolveAssistant) return yield* reject('forbidden');
      const source = yield* resolveAssistant(access, quote.sourceEventId);
      if (!matches(access, quote, source)) return yield* reject('forbidden');
    }
  });
}

export function postHumanMessage(access: CollaborationAccess, args: Post, resolveAssistant?: ResolveAssistantQuote) {
  return Effect.gen(function* () {
    yield* checkSubmission(access, args);
    const journal = yield* PeopleJournalStore;
    for (const quote of args.quotes) {
      if (quote.sourceJournal !== 'people_only') {
        yield* checkAssistantQuotes(access, [quote], resolveAssistant);
        continue;
      }
      const source = yield* journal.get(access, quote.sourceEventId);
      const { message } = yield* decode(source.body);
      if (!matches(access, quote, { ...source, body: message })) return yield* reject('forbidden');
    }
    const { message, quotes, clientRequestId, stagedIds } = args;
    const event = yield* journal.append(access, {
      body: JSON.stringify({ message, quotes }),
      clientRequestId,
      stagedIds,
      payloadDigest: args.payloadDigest.toLowerCase(),
      expiresAt: args.expiresAt,
    });
    return { status: 'admitted' as const, eventId: event.eventId, expiresAt: args.expiresAt };
  });
}

export function readPeopleJournalPage(
  access: CollaborationAccess,
  options: { beforeSequence?: number; limit: number },
) {
  return Effect.gen(function* () {
    yield* (yield* AccessEpochGuard).check(access);
    const page = yield* (yield* PeopleJournalStore).page(access, options);
    const events = [];
    for (const { sessionId, eventId, actorId, sequence, body, createdAt, attachmentIds } of page) {
      if (sessionId !== access.sessionId) return yield* reject('forbidden');
      const { message } = yield* decode(body);
      events.push({ eventId, actorId, sequence, body: message, createdAt, attachmentIds: [...attachmentIds] });
    }
    return { events };
  });
}

/** Explicit share only. Caller must still arbitrate and fence delivery at commit and dispatch. */
export function prepareHumanShare(access: CollaborationAccess, args: Share) {
  return Effect.gen(function* () {
    yield* checkSubmission(access, args);
    const participation = yield* (yield* ParticipationStore).read(access);
    if (participation.state !== 'on' || participation.revision !== args.participationRevision)
      return yield* reject('conflict');
    const source = yield* (yield* PeopleJournalStore).get(access, args.sourceEventId);
    if (
      source.sessionId !== access.sessionId ||
      source.eventId !== args.sourceEventId ||
      source.actorId !== access.actorId
    )
      return yield* reject('forbidden');
    const { message, quoted } = yield* decode(source.body);
    if (quoted || sha256(message) !== args.excerptDigest.toLowerCase()) return yield* reject('forbidden');
    return message.replaceAll(/@session:/gi, '@session :');
  });
}
