import { afterEach, describe, expect, it, vi } from 'vitest';

import { createFeedbackRoot } from '../../src/services/feedbackRoot';
import { createFeedbackStore } from '../../src/services/feedbackStore';
import { database } from './feedbackDatabase';

const params = {
  questions: [
    {
      question: 'Proceed?',
      header: 'Next',
      options: [
        { label: 'Yes', description: 'Go' },
        { label: 'No', description: 'Stop' },
      ],
    },
  ],
};
const answers = [{ questionIndex: 0, kind: 'option', answer: 'Yes' }];
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
async function setup(extra: Partial<Parameters<typeof createFeedbackRoot>[0]> = {}) {
  const store = await createFeedbackStore({ database: await database() });
  cleanups.push(() => store.close());
  const onError = vi.fn();
  const root = await createFeedbackRoot({ store, onError, ...extra });
  cleanups.push(() => root.dispose());
  return { root, store, onError };
}

describe('feedback root lifecycle touchpoints', () => {
  it('retries a failed delivery with a stable request id', async () => {
    const { root } = await setup();
    const receipt = await root.ask('s1', 'call-1', params);
    const deliver = vi.fn().mockRejectedValueOnce(new Error('busy')).mockResolvedValue(undefined);
    root.attach('s1', deliver);
    const card = (await root.cards('s1'))[0];
    await root.answer('s1', receipt.id, card?.revision ?? 0, answers);
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(2));
    const ids = deliver.mock.calls.map((call) => call[2]?.requestId);
    expect(ids[0]).toBe(`feedback:${receipt.id}:answered`);
    expect(ids[1]).toBe(ids[0]);
  });

  it('records an answer for a held session and delivers it as held', async () => {
    const holdState = vi.fn();
    const revive = vi.fn();
    const { root } = await setup({
      lifecycle: { holdState },
      sessions: { isLive: () => false, dormant: () => [{ sessionId: 's1', name: 'x' }], revive } as never,
    });
    const receipt = await root.ask('s1', 'call-1', params);
    const card = (await root.cards('s1'))[0];
    await root.answer('s1', receipt.id, card?.revision ?? 0, answers);
    expect(holdState).toHaveBeenCalledWith('s1');
    expect(revive).not.toHaveBeenCalled();
    const deliver = vi.fn().mockResolvedValue(undefined);
    root.attach('s1', deliver);
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
    expect(deliver.mock.calls[0]?.[2]).toEqual({ requestId: `feedback:${receipt.id}:answered`, held: true });
  });
});
