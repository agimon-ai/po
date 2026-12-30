import { describe, expect, it } from 'vitest';

import {
  DEFAULT_RELAY_FRAME_BYTES,
  DEFAULT_RELAY_FRAME_COUNT,
  measureRelayPreOpenBound,
  measureRelaySlowReader,
  RELAY_MAX_PENDING_BYTES,
} from './relayBaseline';

describe('relayDevProxySocket backpressure (Phase 1B)', () => {
  it('closes congested upstream-to-client relays cleanly with 1013', async () => {
    const metric = await measureRelaySlowReader({
      direction: 'upstream-to-client',
      frameBytes: DEFAULT_RELAY_FRAME_BYTES,
      frameCount: DEFAULT_RELAY_FRAME_COUNT,
      highWaterReferenceBytes: RELAY_MAX_PENDING_BYTES,
    });

    console.info(JSON.stringify({ event: 'po_web.soak.relay_backpressure', ...metric }));

    expect(metric.owner).toBe('relay');
    expect(metric.closedByRelay).toBe(true);
    expect(metric.closeCode).toBe(1013);
    expect(metric.bytesReceivedWhilePaused).toBeLessThan(metric.bytesSent);
  });

  it('closes congested client-to-upstream relays cleanly with 1013', async () => {
    const metric = await measureRelaySlowReader({
      direction: 'client-to-upstream',
      frameBytes: DEFAULT_RELAY_FRAME_BYTES,
      frameCount: DEFAULT_RELAY_FRAME_COUNT,
      highWaterReferenceBytes: RELAY_MAX_PENDING_BYTES,
    });

    console.info(JSON.stringify({ event: 'po_web.soak.relay_backpressure', ...metric }));

    expect(metric.owner).toBe('relay');
    expect(metric.closedByRelay).toBe(true);
    expect(metric.closeCode).toBe(1013);
    expect(metric.bytesReceivedWhilePaused).toBeLessThan(metric.bytesSent);
  });

  it('confirms the pre-open pending queue remains bounded at MAX_PENDING_BYTES', async () => {
    const metric = await measureRelayPreOpenBound({
      frameBytes: DEFAULT_RELAY_FRAME_BYTES,
      maxFrames: 64,
    });

    console.info(JSON.stringify({ event: 'po_web.soak.relay_backpressure', ...metric }));

    expect(metric.owner).toBe('relay');
    expect(metric.closedByRelay).toBe(true);
    expect(metric.closeCode).toBe(1011);
    expect(metric.bytesSentBeforeClose).toBeGreaterThanOrEqual(RELAY_MAX_PENDING_BYTES);
  });
});
