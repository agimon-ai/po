import { PoProtocolError, RELOADING } from '@agimon-ai/po-contract';
import type { PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import { describe, expect, it, vi } from 'vitest';

import { createServerLifecycle } from '../../src/services/serverRuntime/lifecycle';

async function settleStartup(error: Error) {
  const notify = vi.fn();
  const lifecycle = createServerLifecycle({
    host: { context: { client: { notify } } } as unknown as PoHeadlessHostService,
    reportFailure: () => undefined,
  });
  lifecycle.startReadiness(() => Promise.reject(error));
  await vi.waitFor(() => expect(lifecycle.getReady()?.snapshot().state).not.toBe('pending'));
  return notify;
}

describe('workflow startup readiness', () => {
  it('stays quiet when its plugin instance is replaced during startup', async () => {
    const notify = await settleStartup(
      new PoProtocolError({ code: RELOADING, message: "The plugin '@agimon-ai/po-workflow' is reloading. Try again." }),
    );

    expect(notify).not.toHaveBeenCalled();
  });

  it('still reports a real startup failure', async () => {
    const notify = await settleStartup(new Error('history unreadable'));

    await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
  });
});
