import { describe, it, expect, vi } from 'vitest';

import { blockerReader, decision, presentation } from '../../src/extensions/(frontend)/fill/_lib/useBlockers';
import type { HomeBlocker } from '../../src/schemas/homeBlocker';
const item: HomeBlocker = {
  id: 'shared',
  action: 'Build paused',
  impact: 'Registry timeout',
  category: 'technical',
  createdAt: 0,
  state: 'recovering',
  owner: 'Polo',
  affectedCount: 3,
  revision: 8,
  canResolve: true,
  canRetry: true,
};
const snapshot = { coverage: 'complete', items: [item] };
describe('web and native blocker cards', () => {
  it('routes only actionable decisions to attention and shows authorized impact once', () => {
    expect(decision(item)).toBe(false);
    expect(decision({ ...item, category: 'decision', canResolve: false })).toBe(false);
    expect(decision({ ...item, category: 'decision' })).toBe(true);
    expect(presentation(item)).toMatchObject({
      heading: 'Recovering · Build paused',
      impact: 'Registry timeout blocks 3 sessions.',
    });
  });
  it('reads details at the displayed revision, then refreshes on retry conflict', async () => {
    const invoke = vi
      .fn()
      .mockResolvedValueOnce(snapshot)
      .mockResolvedValueOnce({ status: 'accepted', events: [{ type: 'attempt', timestamp: 0 }] })
      .mockResolvedValueOnce({ status: 'conflict' })
      .mockResolvedValueOnce({ ...snapshot, items: [{ ...item, revision: 9 }] });
    const reader = blockerReader(invoke);
    await reader.refresh();
    await reader.act(item, 'details');
    expect(reader.read().details?.lines[0]).toContain('attempt');
    await reader.act(item, 'retryNow');
    expect(invoke).toHaveBeenNthCalledWith(3, {
      mount: { scope: 'host' },
      service: 'blockers.home',
      method: 'retryNow',
      input: { blockerId: 'shared', expectedRevision: 8 },
    });
    expect(reader.read().notice).toContain('changed');
    expect(reader.read().details).toBeUndefined();
    expect(reader.read().snapshot?.items[0]?.revision).toBe(9);
    await reader.act(item, 'resolve');
    expect(invoke).toHaveBeenCalledTimes(4);
  });
  it('does not assume success or send twice during resolution', async () => {
    const invoke = vi
      .fn()
      .mockResolvedValueOnce(snapshot)
      .mockResolvedValueOnce({ status: 'accepted' })
      .mockResolvedValueOnce({ ...snapshot, items: [] });
    const reader = blockerReader(invoke);
    await reader.refresh();
    const result = reader.act(item, 'resolve');
    void reader.act(item, 'resolve');
    expect(reader.read().snapshot).toEqual(snapshot);
    await result;
    expect(reader.read().snapshot?.items).toEqual([]);
    expect(invoke.mock.calls.map(([call]) => call.method)).toEqual(['snapshot', 'resolve', 'snapshot']);
  });
  it('drops obsolete replies after losing access and refuses unavailable actions', async () => {
    const restricted = { ...item, canResolve: false, canRetry: false };
    const invoke = vi
      .fn()
      .mockResolvedValueOnce({ ...snapshot, items: [restricted] })
      .mockResolvedValueOnce(snapshot)
      .mockRejectedValueOnce(new Error('disconnected'));
    const reader = blockerReader(invoke);
    await reader.refresh();
    await reader.act(restricted, 'retryNow');
    await reader.act(restricted, 'resolve');
    expect(invoke).toHaveBeenCalledTimes(1);
    await Promise.all([reader.refresh(), reader.refresh()]);
    expect(reader.read().snapshot).toEqual({ coverage: 'unavailable', items: [] });
  });
});
