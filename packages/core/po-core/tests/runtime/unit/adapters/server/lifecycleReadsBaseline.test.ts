import { expect, it } from 'vitest';

import { createReadLifecycle } from '../../../../../src/server/directHarnessRuntimeLifecycle';

/**
 * Phase 0 metric baseline: storage reads per lifecycle projection. A backend without the bulk `submissions` port costs
 * one `submission` read per non-write inbox item (N+1); with it (SQLite), one bulk read. Both keep the same projection.
 */
async function project(items: number, bulk = false) {
  const reads = { record: 0, snapshot: 0, submission: 0, submissions: 0, execution: 0 };
  const inbox = {
    items: [
      { id: 0, mode: 'write', content: 'ignored' },
      ...Array.from({ length: items }, (_, index) => ({ id: index + 1, mode: 'steer', content: `steer ${index}` })),
    ],
  };
  const scope = {
    conversation: { id: 1 },
    context: undefined,
    internalDeliveries: new Set<string>(),
    readRecord: async () => (reads.record++, { revision: 3, paused: false, held: [] }),
    harness: { snapshot: async () => (reads.snapshot++, inbox) },
    storage: {
      storage: {
        submission: async (id: number) => (reads.submission++, { requestId: `request-${id}` }),
        ...(bulk
          ? {
              submissions: async (ids: number[]) => (
                reads.submissions++,
                ids.map((id) => ({ requestId: `request-${id}` }))
              ),
            }
          : {}),
      },
    },
    execution: async () => (reads.execution++, null),
  };
  const lifecycle = await createReadLifecycle(scope as never)();
  return { reads, lifecycle };
}

it.each([0, 1, 10])('reads one submission per non-write inbox item (%i steers)', async (items) => {
  const { reads, lifecycle } = await project(items);
  expect(reads).toEqual({ record: 1, snapshot: 1, submission: items, submissions: 0, execution: 1 });
  expect(lifecycle.steers?.map(({ id }) => id) ?? []).toEqual(Array.from({ length: items }, (_, i) => String(i + 1)));
  expect(lifecycle).toMatchObject({ revision: 3, paused: false, queue: [], operation: null });
});

it.each([0, 1, 10])('reads submissions in one bulk call when the backend offers it (%i steers)', async (items) => {
  const { reads, lifecycle } = await project(items, true);
  expect(reads).toEqual({ record: 1, snapshot: 1, submission: 0, submissions: 1, execution: 1 });
  expect(lifecycle).toEqual((await project(items)).lifecycle);
});
