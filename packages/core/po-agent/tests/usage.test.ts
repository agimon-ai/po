import { BACKGROUND_CONTEXT as context } from '@agimon-ai/po-contract/context';
import { expect, it } from 'vitest';

import { MemoryStorage, createSession, UsageDoc } from '../src/exports';
import { recordUsage } from '../src/services/harness/usage';

it('counts only ACP work in the ledger without altering occupancy or other providers', async () => {
  const session = createSession(new MemoryStorage());
  const key = 'antigravity-bridge/gemini-4-neon';
  const usage = {
    input: 2166,
    output: 6,
    reasoning: 4,
    cacheRead: 9204,
    cacheWrite: 0,
    totalTokens: 1500,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  try {
    await session.commit(async (tx) => {
      const lane = await tx.createConversation({ ownership: { kind: 'ownerless' } });
      await recordUsage(tx, lane.id, 'models', key, {
        ...usage,
        input: 0,
        output: 0,
        reasoning: 0,
        cacheRead: 0,
        totalTokens: 1200,
      });
      await recordUsage(tx, lane.id, 'models', key, usage);
      await recordUsage(tx, lane.id, 'models', 'other/model', usage);
      const totals = (await tx.doc(UsageDoc, lane.id)).models;
      expect(totals[key]?.totalTokens).toBe(11376);
      expect(totals[key]?.reasoning).toBe(4);
      expect(totals['other/model']?.totalTokens).toBe(1500);
    }, context);
    expect(usage.totalTokens).toBe(1500);
  } finally {
    await session.close(context);
  }
});
