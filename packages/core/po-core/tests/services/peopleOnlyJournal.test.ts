import { Effect } from 'effect';
import { expect, it, vi } from 'vitest';

import { CollaborationStoreError } from '../../src/dataTypes/collaborationStoreErrors';
import { SESSION_MENTION } from '../../src/server/headlessHubHelpers';
import {
  AccessEpochGuard,
  ParticipationStore,
  PeopleJournalStore,
  type AssistantParticipationDoc,
  type PeopleJournalEvent,
  type PeopleJournalStoreShape,
} from '../../src/services/collaborationStores';
import {
  checkAssistantQuotes,
  peoplePayloadDigest,
  postHumanMessage,
  prepareHumanShare,
  readPeopleJournalPage,
} from '../../src/services/peopleOnlyJournal';
import { sha256 } from '../../src/services/runtimeIdentity';

const access = { sessionId: 's', actorId: 'alice', accessEpoch: 1 };
const key = {
  clientRequestId: '018f1160-0060-7000-8000-000000000001',
  expiresAt: 4102444800000,
  audienceRevision: 2,
  participationRevision: 3,
};
const post = { ...key, message: 'SENTINEL @session:private\n@session:second', quotes: [], stagedIds: ['stage'] };
const share = { ...key, sourceEventId: '1', excerptDigest: sha256(post.message) };
const quote = {
  sourceJournal: 'people_only' as const,
  sourceAuthorId: 'alice',
  sourceEventId: '1',
  excerptDigest: share.excerptDigest,
};
function signed<T extends Parameters<typeof peoplePayloadDigest>[1]>(request: T) {
  return { ...request, payloadDigest: peoplePayloadDigest(access.sessionId, request) };
}

function fixture(state: AssistantParticipationDoc['state'] = 'on') {
  const rows: PeopleJournalEvent[] = [];
  const journal: PeopleJournalStoreShape = {
    append: ({ sessionId, actorId }, { body, clientRequestId, payloadDigest, stagedIds }) => {
      const sequence = rows.length + 1;
      const event = {
        sessionId,
        actorId,
        eventId: String(sequence),
        sequence,
        body,
        attachmentIds: stagedIds,
        clientRequestId,
        payloadDigest,
        createdAt: 1,
      };
      rows.push(event);
      return Effect.succeed(event);
    },
    page: () => Effect.succeed(rows),
    get: (_, id) => Effect.succeed(rows[Number(id) - 1]!),
  };
  const read = vi.fn(() => Effect.succeed({ state, revision: 3 }));
  function run<A, E>(task: Effect.Effect<A, E, AccessEpochGuard | PeopleJournalStore | ParticipationStore>) {
    return Effect.runPromise(
      task.pipe(
        Effect.provideService(PeopleJournalStore, journal),
        Effect.provideService(ParticipationStore, { read, compareAndSet: () => Effect.die('unexpected update') }),
        Effect.provideService(AccessEpochGuard, {
          current: () => Effect.succeed(1),
          advance: () => Effect.die('unexpected advance'),
          check: (a) =>
            a.accessEpoch === 1 ? Effect.void : Effect.fail(new CollaborationStoreError({ code: 'access_revoked' })),
        }),
      ),
    );
  }
  return { run, rows, read };
}

it.each(['on', 'pending-off', 'off'] as const)('keeps posts isolated while %s', async (state) => {
  const { run, read } = fixture(state);
  const resolve = vi.fn(() => Effect.succeed(undefined));
  const receipt = await run(postHumanMessage(access, signed(post), resolve));
  expect(receipt).toEqual({ status: 'admitted', eventId: '1', expiresAt: key.expiresAt });
  const page = await run(readPeopleJournalPage(access, { limit: 1 }));
  expect(page.events).toEqual([
    { eventId: '1', actorId: 'alice', sequence: 1, createdAt: 1, body: post.message, attachmentIds: ['stage'] },
  ]);
  expect(read).not.toHaveBeenCalled();
  expect(resolve).not.toHaveBeenCalled();
  if (state === 'on') {
    const text = await run(prepareHumanShare(access, signed(share)));
    expect(text).toBe('SENTINEL @session :private\n@session :second');
    expect(text.match(SESSION_MENTION)).toBeNull();
  } else expect((await run(Effect.flip(prepareHumanShare(access, signed(share))))).code).toBe('conflict');
});

it('denies widened private quotes, including laundering via a new author', async () => {
  const { run } = fixture();
  const other = { ...access, actorId: 'bob' };
  await run(postHumanMessage(access, signed(post)));
  expect((await run(Effect.flip(prepareHumanShare(other, signed(share))))).code).toBe('forbidden');
  expect(
    (await run(Effect.flip(prepareHumanShare(access, signed({ ...share, excerptDigest: sha256('fake') }))))).code,
  ).toBe('forbidden');
  expect((await run(Effect.flip(checkAssistantQuotes(access, [quote])))).code).toBe('forbidden');
  const reply = { ...post, message: 'reply', quotes: [quote], stagedIds: [] };
  await run(postHumanMessage(other, signed(reply)));
  expect(
    (
      await run(
        Effect.flip(prepareHumanShare(other, signed({ ...share, sourceEventId: '2', excerptDigest: sha256('reply') }))),
      )
    ).code,
  ).toBe('forbidden');
});

it('validates author, session, event and full excerpt against the authorized assistant transcript', async () => {
  const { run, rows } = fixture();
  const assistant = { ...quote, sourceJournal: 'assistant' as const };
  const resolve = () => Effect.succeed({ ...access, eventId: '1', body: post.message });
  await run(checkAssistantQuotes(access, [assistant], resolve));
  for (const forged of [{ sourceEventId: 'wrong' }, { sourceAuthorId: 'other' }, { excerptDigest: sha256('wrong') }]) {
    const request = signed({ ...post, quotes: [{ ...assistant, ...forged }] });
    expect((await run(Effect.flip(postHumanMessage(access, request, resolve)))).code).toBe('forbidden');
  }
  expect(
    (await run(Effect.flip(checkAssistantQuotes({ ...access, sessionId: 'other' }, [assistant], resolve)))).code,
  ).toBe('forbidden');
  expect(
    (await run(Effect.flip(checkAssistantQuotes(access, [assistant], () => Effect.succeed(undefined))))).code,
  ).toBe('forbidden');
  expect(rows).toHaveLength(0);
});

it('rejects stale grants, expired submissions and replay with altered semantic fields before append', async () => {
  const { run, rows } = fixture();
  for (const change of [
    { message: 'other' },
    { stagedIds: ['new'] },
    { quotes: [quote] },
    { audienceRevision: 3 },
    { participationRevision: 5 },
  ]) {
    expect((await run(Effect.flip(postHumanMessage(access, { ...signed(post), ...change })))).code).toBe('conflict');
  }
  expect((await run(Effect.flip(postHumanMessage(access, signed({ ...post, expiresAt: 1 }))))).code).toBe('expired');
  expect((await run(Effect.flip(postHumanMessage({ ...access, accessEpoch: 0 }, signed(post))))).code).toBe(
    'access_revoked',
  );
  expect(rows).toHaveLength(0);
});
