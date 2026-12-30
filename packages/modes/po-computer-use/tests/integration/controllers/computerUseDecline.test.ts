import { PO_API_CALLER_LOCALITY_HEADER, PO_API_CALLER_STEP_UP_HEADER } from '@agimon-ai/po-core/packageApi';
import { describe, expect, it, vi } from 'vitest';

import { createComputerUseApi } from '../../../src/services/computerUseApi';

describe('computer-use activation without an approval', () => {
  it('cannot be activated over HTTP, with caller stamps or forged Desktop markers', async () => {
    const publish = vi.fn();
    const broker = createComputerUseApi({
      sessionId: 'session',
      hubToken: 'hub',
      directEvents: { publish, subscribe: () => () => undefined, close: () => undefined },
    });
    try {
      for (const headers of [
        { [PO_API_CALLER_LOCALITY_HEADER]: 'local', [PO_API_CALLER_STEP_UP_HEADER]: 'not-required' },
        { 'x-po-desktop': 'forged', [PO_API_CALLER_LOCALITY_HEADER]: 'local' },
      ]) {
        const response = await broker.fetch(
          new Request('http://host/activate', {
            method: 'POST',
            headers,
            body: JSON.stringify({
              confirmed: true,
              target: { windowId: 'window', bundleId: 'fixture.app' },
              durationMs: 300_000,
            }),
          }),
        );
        expect(response.status).toBe(404);
        expect(broker.state()).toMatchObject({ phase: 'inactive', revision: 0 });
      }
      expect(publish).not.toHaveBeenCalled();
      expect(() =>
        broker.activateApproved('approval', { windowId: 'window', bundleId: 'fixture.app' }, ['see'], false),
      ).toThrow(/Desktop computer use is unavailable/u);
      await expect(broker.sessionClient().observe()).rejects.toThrow(/Desktop computer use is unavailable/u);
    } finally {
      broker.close();
    }
  });
});
