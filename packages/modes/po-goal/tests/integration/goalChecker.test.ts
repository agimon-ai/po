import { describe, expect, it } from 'vitest';

import { cumulativeAssistantTokens, cumulativeAssistantTokensNewestFirst } from '../../src/models/accounting';
async function* newest(entries: readonly unknown[]) {
  for (let index = entries.length - 1; index >= 0; index -= 1) yield entries[index];
}

describe('historical Goal checker usage', () => {
  it('streams usage across checkpoints with discarded checks and saturates totals', async () => {
    const entries = [
      { type: 'message', message: { role: 'assistant', usage: { input: 3, output: 4, cacheRead: 5, cacheWrite: 6 } } },
      { type: 'compaction', summary: 'does not reset accounting' },
      { type: 'custom', customType: 'goal-check', data: { discarded: true, usage: { totalTokens: 7 } } },
      { type: 'message', message: { role: 'user', usage: { totalTokens: 999 } } },
      { type: 'custom', customType: 'goal-state', data: { usage: { totalTokens: 999 } } },
    ];
    expect(await cumulativeAssistantTokensNewestFirst(newest(entries))).toBe(25);
    expect(
      await cumulativeAssistantTokensNewestFirst(
        newest([
          ...entries,
          { type: 'message', message: { role: 'assistant', usage: { totalTokens: Number.MAX_SAFE_INTEGER } } },
        ]),
      ),
    ).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('includes checker usage, including discarded checks, in the Goal token budget', () => {
    expect(
      cumulativeAssistantTokens([
        { type: 'message', message: { role: 'assistant', usage: { totalTokens: 20 } } },
        { type: 'custom', customType: 'goal-check', data: { usage: { totalTokens: 7 }, discarded: true } },
        { type: 'custom', customType: 'goal-state', data: { usage: { totalTokens: 999 } } },
      ]),
    ).toBe(27);
  });
});
