import { poForbidden } from '@agimon-ai/po-contract';

import type { AssistantParticipationDoc, CollaborationAccess } from '../services/collaborationStores/contracts';
import type { DirectHarnessLifecycle } from '../types/server/directHarnessRuntime';

export interface ParticipationSnapshot extends AssistantParticipationDoc {
  readonly heldIds: readonly string[];
}

interface Persistence {
  read(): Promise<ParticipationSnapshot>;
  hold(ids: readonly string[]): Promise<ParticipationSnapshot>;
  finishDrain(revision: number): Promise<ParticipationSnapshot>;
  save(
    access: CollaborationAccess,
    expectedRevision: number,
    state: ParticipationSnapshot['state'],
    heldIds: readonly string[],
  ): Promise<ParticipationSnapshot>;
}

type Queue = Pick<DirectHarnessLifecycle, 'operation'> & { queue: readonly { id: string }[] };

/** One writer per leased session. Reads never acquire the harness commit lock. */
export async function openParticipation(store: Persistence) {
  let doc = await store.read();
  let writing = false;
  let uncertain = false;
  let tail = Promise.resolve();
  const listeners = new Set<() => void>();
  const state = () => ((writing || uncertain) && doc.state === 'on' ? ('pending-off' as const) : doc.state);
  const update = (work: () => Promise<ParticipationSnapshot>) => {
    const pending = tail.then(async () => {
      if (uncertain) {
        doc = await store.read();
        uncertain = false;
      }
      writing = true;
      try {
        doc = await work();
        return doc;
      } catch (error) {
        // A lost commit acknowledgement must not reopen admission on stale state.
        uncertain = true;
        try {
          doc = await store.read();
          uncertain = false;
        } catch (readError) {
          throw new AggregateError([error, readError], 'Participation state unavailable');
        }
        throw error instanceof Error ? error : new Error('Participation update failed', { cause: error });
      } finally {
        writing = false;
        for (const listener of listeners) listener();
      }
    });
    tail = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  };
  return {
    state,
    isEnabled: () => state() === 'on',
    async settle(lifecycle: () => Promise<Queue>) {
      // The last idle publish can precede acknowledgement of the pending-off commit.
      if (!writing && doc.state !== 'pending-off') return;
      await update(async () => {
        if (doc.state !== 'pending-off' || (await lifecycle()).operation) return doc;
        return store.finishDrain(doc.revision);
      });
    },
    onChange(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    canDispatch: (id: string) => state() === 'on' && !doc.heldIds.includes(id),
    hold: async (ids: readonly string[]) => {
      if (ids.length) await update(() => store.hold(ids));
    },
    set(
      access: CollaborationAccess,
      expectedRevision: number,
      target: 'on' | 'off',
      lifecycle: () => Promise<Queue>,
      authorize: () => Promise<boolean>,
    ) {
      return update(async () => {
        if (expectedRevision !== doc.revision) throw new Error('Participation revision changed');
        const { operation, queue } = await lifecycle();
        // Internal deliveries are not in the visible lifecycle. Only explicit reauthorization releases a hold.
        const held =
          target === 'off' || doc.state !== 'on'
            ? [...new Set([...doc.heldIds, ...queue.map((item) => item.id)])]
            : doc.heldIds;
        if (!(await authorize())) throw poForbidden('Session ownership required.');
        return store.save(access, expectedRevision, target === 'off' && operation ? 'pending-off' : target, held);
      });
    },
    reauthorize(
      access: CollaborationAccess,
      id: string,
      expectedRevision: number,
      ownsQueuedInput: () => Promise<boolean>,
    ) {
      return update(async () => {
        if (
          doc.state !== 'on' ||
          doc.revision !== expectedRevision ||
          !doc.heldIds.includes(id) ||
          !(await ownsQueuedInput())
        )
          throw poForbidden('Held input requires its author and current revision.');
        return store.save(
          access,
          expectedRevision,
          'on',
          doc.heldIds.filter((held) => held !== id),
        );
      });
    },
  };
}
