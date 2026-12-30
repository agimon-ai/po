import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import { describe, expect, it, vi } from 'vitest';

import { createNetworkNamespace } from '../../src/services/networkNamespace';

describe('network namespace fork-readonly projection', () => {
  it('binds only authorized read members, omits mutations, and keeps child callers blocked', async () => {
    const send = vi.fn(async () => ({ to: 'peer' }));
    const ask = vi.fn(async () => ({ requestId: 'r1' }));
    const reply = vi.fn(async () => ({ requestId: 'r1' }));
    const log = vi.fn(async () => ({ to: [], queued: false }));
    const markRead = vi.fn(async () => ({ marked: 1 }));
    let available = true;

    const ns = createNetworkNamespace({
      sessionId: 's1',
      assertAvailable: () => {
        if (!available) throw new Error('revoked');
      },
      operations: {
        list: vi.fn(async () => [{ name: 'peer', sessionId: 's2' }]),
        send,
        ask,
        reply,
        pending: vi.fn(async () => [{ requestId: 'req-1', from: 'peer' }]),
        receipt: vi.fn(async () => ({ deliveryId: 'd1', kind: 'message', state: 'queued' })),
        log,
        communications: vi.fn(async () => []),
        logbook: vi.fn(async () => ({ entries: [], total: 0 })),
        markRead,
      } as never,
    });

    const childBound = ns.bind({
      sessionId: 's1',
      caller: 'child',
      signal: new AbortController().signal,
      onDispose: () => undefined,
    }) as Record<string, () => Promise<unknown>>;
    await expect(childBound.list()).rejects.toThrow('main agent');

    let dispose: (() => void) | undefined;
    const bound = ns.bind({
      sessionId: 's1',
      caller: 'fork-readonly',
      signal: new AbortController().signal,
      onDispose(fn: () => void | Promise<void>) {
        dispose = () => {
          void fn();
        };
      },
    } as unknown as Parameters<PoCodemodeNamespace['bind']>[0]) as Record<string, unknown>;

    expect(Object.keys(bound).sort()).toEqual(['communications', 'list', 'logbook', 'pending', 'receipt']);
    expect(bound.send).toBeUndefined();
    expect(bound.ask).toBeUndefined();
    expect(bound.reply).toBeUndefined();
    expect(bound.log).toBeUndefined();
    expect(bound.markRead).toBeUndefined();

    expect(await (bound.list as () => Promise<unknown>)()).toEqual([{ name: 'peer', sessionId: 's2' }]);
    expect(await (bound.pending as () => Promise<unknown>)()).toEqual([{ requestId: 'req-1', from: 'peer' }]);
    expect(await (bound.receipt as (input: unknown) => Promise<unknown>)({ deliveryId: 'd1' })).toEqual({
      deliveryId: 'd1',
      kind: 'message',
      state: 'queued',
    });
    expect(await (bound.communications as () => Promise<unknown>)()).toEqual([]);
    expect(await (bound.logbook as () => Promise<unknown>)()).toEqual({ entries: [], total: 0 });
    expect(send).not.toHaveBeenCalled();
    expect(ask).not.toHaveBeenCalled();
    expect(reply).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
    expect(markRead).not.toHaveBeenCalled();

    available = false;
    await expect((bound.list as () => Promise<unknown>)()).rejects.toThrow('revoked');
    available = true;
    dispose?.();
    await expect((bound.list as () => Promise<unknown>)()).rejects.toThrow('disposed');
  });
});
