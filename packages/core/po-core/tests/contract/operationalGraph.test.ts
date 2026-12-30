import { Effect, Scope } from 'effect';
import { expect, it } from 'vitest';

import {
  createOperationalGraphSources,
  operationalGraphKey,
  type PoOperationalGraphSource,
} from '../../src/schemas/operationalGraph';

it('isolates local task ids by partition, workspace and session without delimiter collisions', () => {
  const task = { kind: 'task', authorityPartition: 'a', workspaceId: 'b:c', sessionId: 'd', taskId: 1 } as const;
  const keys = [
    task,
    { ...task, authorityPartition: 'z' },
    { ...task, workspaceId: 'b' },
    { ...task, sessionId: 'c:d' },
    { ...task, workspaceId: 'b', sessionId: 'c:d' },
  ].map(operationalGraphKey);
  expect(new Set(keys).size).toBe(keys.length);
});

it('keys objectives by owner independently of observation revision', () => {
  const objective = {
    kind: 'objective',
    authorityPartition: 'a',
    ownerType: 'position',
    ownerId: 'p',
    objectiveId: 'o',
    revision: 1,
  } as const;
  const key = operationalGraphKey(objective);
  expect(operationalGraphKey({ ...objective, revision: 2 })).toBe(key);
  expect(operationalGraphKey({ ...objective, ownerType: 'workspace' })).not.toBe(key);
  expect(operationalGraphKey({ ...objective, ownerId: 'q' })).not.toBe(key);
});

const source: PoOperationalGraphSource = {
  sourceId: 'tasks',
  async snapshot() {
    return { coverage: { sourceId: 'tasks', state: 'ready', sourceRevision: 0 }, records: [] };
  },
  async delta({ afterRevision }) {
    return {
      coverage: { sourceId: 'tasks', state: 'partial', sourceRevision: afterRevision },
      records: [],
      nextCursor: 'more',
    };
  },
};
const request = { authorityPartition: 'a', limit: 1 };
const signal = new AbortController().signal;

it('disposes only the owning generation and distinguishes missing from known empty and partial', async () => {
  const registry = createOperationalGraphSources();
  const read = () => registry.read('tasks', request, signal);
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const outer = yield* Effect.scope;
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* registry.register(source);
            yield* Effect.provideService(registry.register(source), Scope.Scope, outer);
          }),
        );
        expect((yield* Effect.promise(read)).coverage).toEqual({
          sourceId: 'tasks',
          state: 'ready',
          sourceRevision: 0,
        });
        expect(
          yield* Effect.promise(() => registry.read('tasks', { ...request, afterRevision: 0 }, signal)),
        ).toMatchObject({ coverage: { state: 'partial', sourceRevision: 0 }, nextCursor: 'more' });
      }),
    ),
  );
  expect((await read()).coverage).toEqual({ sourceId: 'tasks', state: 'missingSource', sourceRevision: null });
});

it('rejects unbounded reads before adapter access', async () => {
  const registry = createOperationalGraphSources();
  for (const limit of [0, 501, 1.5])
    await expect(registry.read('tasks', { ...request, limit }, signal)).rejects.toThrow(RangeError);
});

const local = { kind: 'task', authorityPartition: 'a', workspaceId: 'w', sessionId: 's', taskId: 1 } as const;
const foreign = { ...local, authorityPartition: 'b' };
const provenance = { confidence: 'confirmed', sourceId: 'tasks', sourceRevision: 1, observedAt: 1 } as const;
const edge = { ...provenance, kind: 'edge', relation: 'requires', approved: true } as const;
it.each([
  { ...provenance, kind: 'node', entity: foreign },
  { ...provenance, kind: 'node', entity: local, sourceId: 'other' },
  { ...edge, from: foreign, to: local },
  { ...edge, from: local, to: foreign },
] as const)('withholds mismatched source or partition %#', async (record) => {
  const registry = createOperationalGraphSources();
  const page = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* registry.register({
          ...source,
          async snapshot() {
            return { coverage: { sourceId: 'tasks', state: 'ready', sourceRevision: 1 }, records: [record] };
          },
        });
        return yield* Effect.promise(() => registry.read('tasks', request, signal));
      }),
    ),
  );
  expect(page).toEqual({ coverage: { sourceId: 'tasks', state: 'unavailable', sourceRevision: null }, records: [] });
});
