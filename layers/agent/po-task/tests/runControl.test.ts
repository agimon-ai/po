import { expect, it, vi } from 'vitest';

import {
  subagentRunControl,
  canControlRun,
} from '../src/extensions/workspaces/sessions/(frontend)/fill/_lib/subagentRunControl';

it('prefers exact controls in either fill order and preserves v1 on old installations', () => {
  const v1 = { version: 1, steer: vi.fn(), stop: vi.fn() };
  const v2 = { version: 2, resolveTarget: vi.fn(), steerWithOutcome: vi.fn(), stopWithOutcome: vi.fn() };
  const resolve = (...values: unknown[]) =>
    subagentRunControl({
      sessionId: 's',
      slotData: ({ parse }) =>
        values.flatMap((value) => {
          const data = parse?.(value);
          return data ? [{ pluginId: 'subagents', order: 1, id: 'team', data }] : [];
        }),
    });
  expect(resolve(v1, v2)).toBe(v2);
  expect(resolve(v2, v1)).toBe(v2);
  expect(resolve(v1)).toBe(v1);
  expect(resolve({ ...v2, stopWithOutcome: null })).toBeUndefined();
  expect(v1.steer).not.toHaveBeenCalled();
});
it('never enables writes from an explicit stale, cached or read-only status', () => {
  const ownerLiveStatus = {
    authorization: 'interactive',
    authGeneration: 'a',
    connection: 'connected',
    freshness: 'live',
  } as const;
  expect(canControlRun({ ownerLiveStatus })).toBe(false);
  for (const authorization of ['unknown', 'denied', 'read-only', 'cached-authorized'] as const)
    expect(canControlRun({ canInteract: true, ownerLiveStatus: { ...ownerLiveStatus, authorization } })).toBe(false);
  expect(canControlRun({ canInteract: true, ownerLiveStatus: { ...ownerLiveStatus, freshness: 'stale' } })).toBe(false);
  expect(canControlRun({ canInteract: true, ownerLiveStatus })).toBe(true);
});
