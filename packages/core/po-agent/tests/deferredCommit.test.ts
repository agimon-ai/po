import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { describe, expect, it } from 'vitest';

import { MemoryStorage, UsageDoc, createSession } from '../src/exports';
import { Writer } from '../src/services/session/writer';

const DEFERRED_COMMITS = 50;
const MAX_STORAGE_COMMITS = 3;

describe('deferred commits', () => {
  it('runs wait continuations between publications in one batch', async () => {
    const events: number[] = [];
    const writer = new Writer({
      commit: async () => {
        throw new Error('Held commits must not reach storage');
      },
      stored: () => {},
      publishing: (publish) => {
        publish();
        return undefined;
      },
      failure: () => undefined,
      fail: (error) => {
        throw error;
      },
      report: (error) => {
        throw error;
      },
    });
    // The first part starts the pump, so the next two share a batch.
    const parts = [0, 1, 2].map((index) =>
      writer.admit({
        index,
        context: BACKGROUND_CONTEXT,
        writes: undefined,
        keys: [],
        discard: () => {},
        publish: () => {
          events.push(index);
          return undefined;
        },
      }),
    );
    await parts[1]!.outcome;
    await Promise.resolve();
    expect(events).toEqual([0, 1]);
    await parts[2]!.outcome;
    expect(events).toEqual([0, 1, 2]);
  });

  it('group many deferred progress commits into few Storage.commit calls', async () => {
    const storage = new MemoryStorage();
    const commit = storage.commit.bind(storage);
    let calls = 0;
    storage.commit = (...args) => {
      calls++;
      return commit(...args);
    };
    const session = createSession(storage, { persistWithinMs: Number.POSITIVE_INFINITY });
    const conversation = await session.commit(
      (tx) => tx.createConversation({ ownership: { kind: 'ownerless' } }),
      BACKGROUND_CONTEXT,
    );
    await session.commit(async (tx) => {
      await tx.doc(UsageDoc, conversation.id);
    }, BACKGROUND_CONTEXT);
    const before = calls;
    for (let index = 0; index < DEFERRED_COMMITS; index++) {
      await session.commit(
        async (tx) => {
          const usage = await tx.doc(UsageDoc, conversation.id);
          usage.tools[`tool-${index}`] = { calls: index, input: 0, output: 0 } as never;
        },
        BACKGROUND_CONTEXT,
        { persistence: { kind: 'deferred' } },
      );
    }
    expect(calls).toBe(before);
    await session.close(BACKGROUND_CONTEXT);
    expect(calls - before).toBeLessThanOrEqual(MAX_STORAGE_COMMITS);
  });
});
