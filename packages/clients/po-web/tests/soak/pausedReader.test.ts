import { expect, it } from 'vitest';

import { measureRelaySlowReader } from './relayBaseline';

// Established connections use the directional buffer budget, not the pre-open queue.
const directionalBudget = 8 * 1024 * 1024;

const pauseBeforeBurstMs = process.env.PO_WEB_PAUSED_READER_30M === '1' ? 30 * 60_000 : 100;

it(
  'keeps listeners stable for a paused reader and sheds congestion with 1013',
  async () => {
    const metric = await measureRelaySlowReader({
      direction: 'upstream-to-client',
      pauseBeforeBurstMs,
      highWaterReferenceBytes: directionalBudget,
    });
    expect(metric.durationMs).toBeGreaterThanOrEqual(pauseBeforeBurstMs);
    expect(metric.framesReceivedWhilePaused).toBe(0);
    expect(metric.closedByRelay).toBe(true);
    expect(metric.closeCode).toBe(1013);
    expect(metric.peakRelayBufferedAmountBytes).toBeLessThanOrEqual(directionalBudget);
  },
  pauseBeforeBurstMs + 15_000,
);
