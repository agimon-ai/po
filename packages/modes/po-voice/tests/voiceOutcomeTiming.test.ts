import { expect, it, vi } from 'vitest';

import { VoiceTurnFallbackNarrator } from '../src/services/fallbackNarration';
import { VoiceReceipts } from '../src/services/voiceServer/receipts';
import { VOICE_RECEIPT_TYPE } from '../src/types/voiceReceipt';
import { testMediaRegistration } from './support';
import { warmP95 } from './warmP95';

const details = 'The report lists the individual checks and their durations. '.repeat(8);
it.each([
  ['conclusion', 'The build passed. See [results](https://example.org/report).', 'The build passed. See results.'],
  [
    'warning and action',
    'The backup failed. Do not deploy until you retry it.',
    'The backup failed. Do not deploy until you retry it.',
  ],
  [
    'decision',
    'I kept the old configuration. See /tmp/config/log for details.',
    'I kept the old configuration. See a file path for details.',
  ],
  [
    'unresolved question',
    'Two checks failed. ' + details + 'Should I retry them?',
    'Two checks failed. Should I retry them?',
  ],
  [
    'word overflow',
    'Deployment is blocked. ' + 'More notes. '.repeat(18),
    'Deployment is blocked. Please see the written response for the remaining details.',
  ],
])('keeps the spoken fallback concise: %s', async (_, written, expected) => {
  const result = await new VoiceTurnFallbackNarrator().create(written, new AbortController().signal);
  expect(result.text).toBe(expected);
  expect(result.text.split(/\s+/u).length).toBeLessThanOrEqual(35);
  expect(Array.from(result.text).length).toBeLessThanOrEqual(320);
});

it('publishes warm waiting receipts within 250 ms on the local fixture bus', async () => {
  const registration = testMediaRegistration('alice');
  const publish = vi.fn();
  const receipts = new VoiceReceipts('session', { publish, subscribe: () => () => {}, close() {} });
  receipts.select({
    mediaRegistration: registration,
    sourceRegistration: registration,
    activation: 1,
    lease: new AbortController().signal,
  });
  try {
    const p95 = await warmP95('observe to local publication', async (index) => {
      publish.mockClear();
      const requestId = String(index);
      const start = performance.now();
      await receipts.observe(
        { registration, requestId, text: 'Check status', requestedDelivery: 'steer' },
        async () => ({
          requestId,
          requestedDelivery: 'steer',
          reason: 'waiting_for_tool',
          admissionKind: 'harness_submission',
          submissionId: requestId,
        }),
      );
      const elapsed = performance.now() - start;
      expect(publish).toHaveBeenLastCalledWith(
        VOICE_RECEIPT_TYPE,
        'session',
        expect.objectContaining({ kind: 'waiting_for_tool' }),
      );
      return elapsed;
    });
    expect(p95).toBeLessThan(250);
  } finally {
    receipts.close();
  }
});
