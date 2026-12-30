import { AsyncLocalStorage } from 'node:async_hooks';

import {
  PO_POSITION_BLOCKERS_CONTRACT,
  PO_POSITION_RESULTS_CONTRACT,
  PO_POSITIONS_CONTRACT,
  type PoPosition,
  type PoPositionResultsService,
} from '@agimon-ai/po-core/hubChannel';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import { afterEach, expect, it, vi } from 'vitest';

import { OBJECTIVE_BOOK_ADMIN_CONTRACT, openObjectiveBook } from '../../src/services/objectiveBook/open';
import type { ObjectiveBook, ObjectiveKey } from '../../src/services/objectiveBook/type';
import { objectiveBookDatabase } from '../objectiveBookDatabase';

const key: ObjectiveKey = { ownerType: 'position', ownerId: 'rep', objectiveId: 'calls' };
const rep: PoPosition = {
  id: 'rep',
  title: 'Rep',
  workspaceId: 'sales',
  role: 'member',
  tenure: 1,
  tenureOpen: true,
  revision: 1,
};

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const close of cleanup.splice(0).reverse()) await close();
});

/** Like the host: a finished request can resolve nothing, and a follower never runs inside a request. */
function hostScope(connection: Awaited<ReturnType<typeof objectiveBookDatabase>>) {
  const requests = new AsyncLocalStorage<{ active: boolean } | undefined>();
  const services = new Map<unknown, unknown>();
  const followers = new Map<unknown, Set<() => void>>();
  const owned: (() => unknown)[] = [];
  const set = (contract: unknown, value: unknown) => {
    if (value === undefined) services.delete(contract);
    else services.set(contract, value);
    for (const sync of followers.get(contract) ?? []) requests.run(undefined, sync);
  };
  const scope = {
    resolve(contract: unknown) {
      if (requests.getStore()?.active === false) throw new Error('Stale request context cannot resolve.');
      return services.get(contract);
    },
    follow(contract: unknown, attach: (value: unknown) => (() => void) | void) {
      let detach: (() => void) | void;
      const sync = () => {
        detach?.();
        detach = services.has(contract) ? attach(services.get(contract)) : undefined;
      };
      if ((contract as { name: string }).name === 'po/db-scoped') set(contract, Promise.resolve(connection));
      const all = followers.get(contract) ?? new Set();
      followers.set(contract, all.add(sync));
      requests.run(undefined, sync);
      return () => {
        all.delete(sync);
        detach?.();
        detach = undefined;
      };
    },
    async provide(contract: unknown, value: unknown) {
      set(contract, value);
      return async () => set(contract, undefined);
    },
    own: (release: () => unknown) => void owned.push(release),
  } as unknown as PoServerScopeService;
  const request = async <T>(work: () => Promise<T>): Promise<T> => {
    const caller = { active: true };
    try {
      return await requests.run(caller, work);
    } finally {
      caller.active = false;
    }
  };
  return { scope, set, request, close: () => Promise.all(owned.map((release) => release())) };
}

it('keeps its background work going after the request that caused it has ended', async () => {
  const connection = await objectiveBookDatabase();
  cleanup.push(() => connection.close());
  const { scope, set, request, close } = hostScope(connection);
  const chart = (positions: readonly PoPosition[]) => ({
    list: () => positions,
    route: () => ({ steps: [], skipped: [] }),
    onChanged: () => () => {},
    registerInboxSource: () => ({ changed() {}, dispose() {} }),
  });
  set(PO_POSITIONS_CONTRACT, chart([rep]));
  set(PO_POSITION_BLOCKERS_CONTRACT, {
    open: async () => [],
    closeObjective: async () => 0,
    onChanged: () => () => {},
  });

  // Fake timers forget which request set them. Real ones, a thousand times faster, keep it.
  const later = globalThis.setTimeout;
  vi.stubGlobal('setTimeout', (run: () => void, delay = 0) => later(run, delay / 1_000));
  const notices: string[] = [];
  const stop = openObjectiveBook(scope, (message) => notices.push(message));
  cleanup.push(close, stop);
  await vi.waitFor(() => expect(scope.resolve(PO_POSITION_RESULTS_CONTRACT)).toBeDefined());
  const book = scope.resolve(OBJECTIVE_BOOK_ADMIN_CONTRACT) as ObjectiveBook;
  const results = scope.resolve(PO_POSITION_RESULTS_CONTRACT) as PoPositionResultsService;
  await results.read();

  await request(async () => {
    await book.apply(
      [
        {
          kind: 'create',
          key,
          draft: {
            measure: 'Calls',
            unit: 'calls',
            kind: 'count',
            startValue: 0,
            target: 10,
            doneCondition: 'The customer replied.',
            requiredEvidence: 'Call record',
            numberSource: 'own',
            window: { period: 'daily', timeZone: 'UTC' },
          },
        },
      ],
      { reason: 'Agreed with the owner.', approvedBy: 'owner' },
    );
  });
  // Long enough for the chart, the reports and the daily reviews to look again.
  await new Promise((resolve) => later(resolve, 150));

  expect(await results.read()).toMatchObject([{ positionId: 'rep', objective: { measure: 'Calls', target: 10 } }]);
  expect(notices).toEqual([]);

  // A reloaded org chart replaces the one it was reading.
  set(PO_POSITIONS_CONTRACT, chart([]));
  await new Promise((resolve) => later(resolve, 50));
  expect(await results.read()).toEqual([]);
  expect(notices).toEqual([]);
});
