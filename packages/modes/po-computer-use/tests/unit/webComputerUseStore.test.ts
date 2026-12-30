import { describe, expect, it, vi } from 'vitest';

import {
  computerUse,
  computerUseChannel,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/computerUseStore';
import {
  computerUse as nativeComputerUse,
  computerUseChannel as nativeComputerUseChannel,
  updateComputerUseState,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/computerUseStore.native';

const payload = (sessionId: string, phase: 'inactive' | 'active') => ({
  state: { sessionId, revision: 1, wake: 1, phase },
  targets: [{ windowId: 'w1', applicationName: 'Fixture' }],
});

describe('computer-use web store channel', () => {
  it('keeps state session scoped and rejects malformed payloads', () => {
    computerUse.reset();
    computerUseChannel.apply('s1', computerUseChannel.parse(payload('s1', 'active'))!);
    computerUseChannel.apply('s2', computerUseChannel.parse(payload('s2', 'inactive'))!);
    expect(computerUse.select(computerUse.store.state, 's1').state.phase).toBe('active');
    expect(computerUse.select(computerUse.store.state, 's2').state.phase).toBe('inactive');
    expect(computerUseChannel.parse({ state: {}, targets: [] })).toBeNull();
    computerUseChannel.drop('s1');
    expect(computerUse.store.state.s1).toBeUndefined();
  });
});

describe('native computer-use status updates', () => {
  it('hydrates revision zero once, ignores stale/equal polls and preserves channel metadata', () => {
    nativeComputerUse.reset();
    const listener = vi.fn();
    const subscription = nativeComputerUse.store.subscribe(listener);
    try {
      const state = { sessionId: 's1', revision: 0, wake: 0, phase: 'inactive' as const };
      updateComputerUseState('s1', state);
      expect(nativeComputerUse.select(nativeComputerUse.store.state, 's1').state).toBe(state);
      const hydrated = nativeComputerUse.store.state;
      listener.mockClear();
      updateComputerUseState('s1', { ...state });
      expect(nativeComputerUse.store.state).toBe(hydrated);
      expect(listener).not.toHaveBeenCalled();
      const channel = { ...payload('s1', 'active'), busy: true as const };
      nativeComputerUseChannel.apply('s1', channel);
      updateComputerUseState('s1', { ...state, revision: 2 });
      const current = nativeComputerUse.select(nativeComputerUse.store.state, 's1');
      expect(current).toMatchObject({ busy: true, state: { revision: 2 } });
      expect(current.targets).toBe(channel.targets);
      listener.mockClear();
      updateComputerUseState('s1', state);
      updateComputerUseState('s1', { ...state, revision: 2 });
      expect(nativeComputerUse.select(nativeComputerUse.store.state, 's1')).toBe(current);
      expect(listener).not.toHaveBeenCalled();
      updateComputerUseState('s2', { ...state, sessionId: 's2' });
      expect(nativeComputerUse.select(nativeComputerUse.store.state, 's2').state.revision).toBe(0);
      nativeComputerUseChannel.drop('s1');
      updateComputerUseState('s1', state);
      expect(nativeComputerUse.select(nativeComputerUse.store.state, 's1').state).toBe(state);
    } finally {
      subscription.unsubscribe();
      nativeComputerUse.reset();
    }
  });
});
