import { expect, it, vi } from 'vitest';

import { CHECKPOINT_HEADINGS } from '../src/constants/autocompact';
import { incrementalSummary } from '../src/services/nativeAutocompact/incremental';

const prior = CHECKPOINT_HEADINGS.join('\n');
const tooLarge = Object.assign(new RangeError(), { code: 'SUMMARY_INPUT_TOO_LARGE' });
const messages = ['user', 'assistant', 'toolResult', 'toolResult', 'assistant', 'user'].map((role) => ({ role }));

it('rolls checkpoint deltas forward without separating parallel tool results', async () => {
  const summarize = vi
    .fn()
    .mockRejectedValueOnce(tooLarge)
    .mockResolvedValueOnce('<shouldCompact>true</shouldCompact>\n' + prior)
    .mockResolvedValueOnce('final');
  expect(await incrementalSummary({ messages, previousSummary: 'earlier' }, summarize)).toBe('final');
  expect(summarize.mock.calls.slice(1)).toEqual([
    [{ messages: messages.slice(0, 4), previousSummary: 'earlier' }],
    [{ messages: messages.slice(4), previousSummary: prior }],
  ]);
});
it('refuses an oversized atomic group', async () => {
  await expect(
    incrementalSummary({ messages: messages.slice(1, 4) }, async () => {
      throw tooLarge;
    }),
  ).rejects.toBe(tooLarge);
});
it('does not continue an incomplete checkpoint', async () => {
  const summarize = vi.fn().mockRejectedValueOnce(tooLarge).mockResolvedValueOnce('partial');
  await expect(incrementalSummary({ messages }, summarize)).rejects.toThrow('Incomplete');
  expect(summarize).toHaveBeenCalledTimes(2);
});
it('stops on cancellation', async () => {
  const controller = new AbortController();
  const summarize = vi
    .fn()
    .mockRejectedValueOnce(tooLarge)
    .mockImplementationOnce(async () => {
      controller.abort();
      return prior;
    });
  await expect(incrementalSummary({ messages, signal: controller.signal }, summarize)).rejects.toThrow();
  expect(summarize).toHaveBeenCalledTimes(2);
});
