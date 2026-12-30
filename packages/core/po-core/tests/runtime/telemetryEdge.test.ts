import { describe, expect, it, vi } from 'vitest';

import { createPoTelemetry } from '../../src/services/poTelemetry/index.edge';

describe('edge telemetry', () => {
  it('never starts an exporter but still publishes records to observers', async () => {
    const onRecord = vi.fn();
    const warn = vi.fn();
    const telemetry = createPoTelemetry({ serviceName: 'po-edge', env: {}, onRecord, warn });
    await telemetry.recordEvent('po_edge.started');
    await telemetry.flush();
    await telemetry.shutdown();
    expect(onRecord).toHaveBeenCalledWith(expect.objectContaining({ event: 'po_edge.started' }));
    expect(warn).not.toHaveBeenCalled();
  });
});
