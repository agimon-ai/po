import { liveDesktopConsent } from '@agimon-ai/po-core/web';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  computerUse,
  computerUseChannel,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/computerUseStore';
import {
  computerUse as nativeStore,
  computerUseChannel as nativeChannel,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/computerUseStore.native';
import { useLiveDesktop } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/useLiveDesktop';

// Run the transport hook against the actual platform stores without mounting a device renderer.
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  useCallback: (fn: unknown) => fn,
  useSyncExternalStore: (_: unknown, snapshot: () => unknown) => snapshot(),
  useEffect: (effect: () => void) => effect(),
}));

const state = {
  sessionId: 's',
  phase: 'paused_takeover',
  revision: 1,
  wake: 1,
  requestId: 'request',
  epoch: 4,
  expiresAt: Date.now() + 600000,
  live: { control: true, retention: 'ephemeral', cursorSpeed: 'normal' },
};
const owner = {
  state,
  owner: true,
  liveEnabled: true,
  vision: { provider: 'private', billingSource: 'private', model: 'private' },
  targets: [{ windowTitle: 'Private' }],
};

describe.each([
  ['web', computerUse, computerUseChannel],
  ['native', nativeStore, nativeChannel],
] as const)('%s Live desktop controls', (_platform, store, channel) => {
  const send = vi.fn();
  const read = () => useLiveDesktop('s', send, store);
  afterEach(() => {
    store.reset();
    vi.useRealTimers();
    send.mockReset();
  });
  it('checks current ownership, request, phase and epoch before sending, then clears private consent on drop', () => {
    vi.useFakeTimers();
    channel.apply('s', owner);
    const before = read();
    expect(before.canResume).toBe(true);
    expect(liveDesktopConsent.store.state.s).toMatchObject({
      owner: true,
      vision: owner.vision,
      targets: owner.targets,
    });
    channel.apply('s', { state, targets: [] });
    before.resume();
    read().resume();
    expect(send).not.toHaveBeenCalled();
    expect(liveDesktopConsent.store.state.s).toBeUndefined();
    channel.apply('s', owner);
    read().resume();
    read().resume();
    expect(send).toHaveBeenCalledExactlyOnceWith('s', {
      type: 'computer_use_state',
      payload: { action: 'resume', expectedPhase: 'paused_takeover', expectedRequestId: 'request', expectedEpoch: 4 },
    });
    channel.apply('s', { ...owner, state: { ...state, phase: 'active', epoch: 5 } });
    expect(read().canSetSpeed).toBe(true);
    read().setSpeed('fast');
    expect(send).toHaveBeenLastCalledWith('s', {
      type: 'computer_use_state',
      payload: { action: 'set_cursor_speed', expectedEpoch: 5, expectedRequestId: 'request', cursorSpeed: 'fast' },
    });
    channel.drop('s');
    expect(liveDesktopConsent.store.state.s).toBeUndefined();
  });
  it('keeps Stop pending through stopping, warns after 10 seconds and only confirms on inactive', () => {
    vi.useFakeTimers();
    channel.apply('s', { state, targets: [] });
    read().stop();
    channel.apply('s', { state: { ...state, phase: 'stopping' }, targets: [] });
    expect(read().stopPending).toBe(true);
    vi.advanceTimersByTime(9999);
    expect(read().stopUnconfirmed).toBe(false);
    vi.advanceTimersByTime(1);
    expect(read().stopUnconfirmed).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    read().stop();
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenLastCalledWith('s', { type: 'computer_use_state', payload: { action: 'stop' } });
    channel.apply('s', { state: { ...state, phase: 'inactive', live: undefined, requestId: undefined }, targets: [] });
    expect(read().stopConfirmed).toBe(true);
    expect(read().stopPending).toBe(false);
  });
  it('declines expired resume and reports transport failure immediately', () => {
    channel.apply('s', { ...owner, state: { ...state, expiresAt: 1 } });
    expect(read().canResume).toBe(false);
    send.mockImplementationOnce(() => {
      throw new Error('offline');
    });
    read().stop();
    expect(read().stopFailed).toBe(true);
    expect(read().stopConfirmed).toBe(false);
  });
});
