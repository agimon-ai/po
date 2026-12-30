import { Effect } from 'effect';
import { expect, it } from 'vitest';

import { CollaborationStoreError } from '../../src/dataTypes/collaborationStoreErrors';
import * as node from '../../src/services/collaborationStores';
import * as edge from '../../src/services/collaborationStores/index.edge';

it('shares five distinct host service identities across Node and Worker entries', () => {
  expect(edge).toEqual(node);
  const services = [
    node.PeopleJournalStore,
    node.HumanAttachmentStaging,
    node.HumanAttachmentStore,
    node.ParticipationStore,
    node.AccessEpochGuard,
  ];
  expect(new Set(services.map((service) => service.key)).size).toBe(5);
  for (const service of services) expect(service.key).toBe('@agimon-ai/po-core/' + service.name);
});

it('propagates an injected guard failure before reading the private journal', async () => {
  const access = { sessionId: 'session', actorId: 'author', accessEpoch: 1 };
  const revoked = new CollaborationStoreError({ code: 'access_revoked' });
  const read = Effect.gen(function* () {
    const guard = yield* node.AccessEpochGuard;
    yield* guard.check(access);
    const journal = yield* node.PeopleJournalStore;
    return yield* journal.page(access, { limit: 10 });
  }).pipe(
    Effect.provideService(edge.AccessEpochGuard, {
      current: () => Effect.succeed(2),
      check: () => Effect.fail(revoked),
      advance: () => Effect.die('unexpected advance'),
    }),
    Effect.provideService(edge.PeopleJournalStore, {
      append: () => Effect.die('unexpected append'),
      page: () => Effect.die('unexpected page'),
      get: () => Effect.die('unexpected get'),
    }),
    Effect.flip,
  );
  expect(await Effect.runPromise(read)).toBe(revoked);
});
