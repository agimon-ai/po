import { encodePoClientMetadata } from '@agimon-ai/po-core/clientMetadata';
import { bindClientMetadata } from '@agimon-ai/po-web-security/browser';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  liveOwner: undefined as string | undefined,
}));

vi.mock('@agimon-ai/po-native-components', () => ({
  MicIcon: () => null,
}));

vi.mock('../src/extensions/workspaces/sessions/(frontend)/_lib/nativeVoiceController.native', async (original) => {
  const actual =
    await original<
      typeof import('../src/extensions/workspaces/sessions/(frontend)/_lib/nativeVoiceController.native')
    >();
  return {
    ...actual,
    activeNativeLiveSession: () => mocks.liveOwner,
  };
});

import { nativeVoice } from '../src/extensions/workspaces/sessions/(frontend)/_lib/nativeVoiceController.native';
import { nativeVoiceOwnership } from '../src/extensions/workspaces/sessions/(frontend)/_lib/nativeVoiceWakeStore.native';
import voiceGroup from '../src/extensions/workspaces/sessions/(frontend)/activity-group/voice.native';
import { VOICE_OWNERSHIP_PROTOCOL_VERSION } from '../src/types/voiceOwnership';

function makeOwnershipFrame(
  deviceId: string,
  activeSessionId: string | null,
  terminalOutcome: 'committed' | null = null,
  withTransfer = false,
) {
  return {
    type: 'browser-media-session' as const,
    version: VOICE_OWNERSHIP_PROTOCOL_VERSION as typeof VOICE_OWNERSHIP_PROTOCOL_VERSION,
    deviceId,
    activeSessionId,
    ...(withTransfer
      ? {
          transfer: {
            transferId: 't-1',
            mode: 'live' as const,
            phase: terminalOutcome === 'committed' ? ('committed' as const) : ('held' as const),
            sourceSessionId: 'session-a',
            targetSessionId: 'session-b',
            heldCount: 1,
            targetDeviceId: deviceId,
            deadlineMs: Date.now() + 10_000,
            terminalOutcome,
          },
        }
      : {}),
  };
}

describe('voice.native activity group', () => {
  let unbindMetadata: (() => void) | undefined;

  beforeEach(() => {
    mocks.liveOwner = undefined;
    nativeVoiceOwnership.update(() => undefined);
    nativeVoice.drop('session-a');
    nativeVoice.drop('session-b');
    unbindMetadata = bindClientMetadata(() =>
      encodePoClientMetadata({
        version: 1,
        deviceId: 'phone-1',
        instanceId: 'native-run',
        clientKind: 'ios',
        deviceName: 'iPhone',
        nameUpdatedAt: 0,
      }),
    );
  });

  afterEach(() => {
    mocks.liveOwner = undefined;
    nativeVoiceOwnership.update(() => undefined);
    nativeVoice.drop('session-a');
    nativeVoice.drop('session-b');
    unbindMetadata?.();
    unbindMetadata = undefined;
  });

  it('stays hidden when idle or without a sessionId', () => {
    expect(voiceGroup.activeSource?.isActive(null)).toBe(false);
    expect(voiceGroup.activeSource?.isActive('session-a')).toBe(false);
  });

  it('is active when viewing a session with local Live or conflict', () => {
    nativeVoice.update('session-a', (state) => ({ ...state, active: true, live: 'connecting' }));
    expect(voiceGroup.activeSource?.isActive('session-a')).toBe(true);
    expect(voiceGroup.activeSource?.isActive('session-b')).toBe(false);

    nativeVoice.drop('session-a');
    nativeVoice.update('session-a', (state) => ({
      ...state,
      ownershipConflict: {
        code: 'VOICE_OWNERSHIP_CONFLICT',
        owner: {
          deviceId: 'laptop-1',
          deviceName: 'Laptop',
          instanceId: 'web',
          connectionId: 'connection-1',
          generation: 1,
        },
      },
    }));
    expect(voiceGroup.activeSource?.isActive('session-a')).toBe(true);
  });

  it('is active cross-session when this phone owns Live on another session', () => {
    mocks.liveOwner = 'session-a';
    expect(voiceGroup.activeSource?.isActive('session-b')).toBe(true);
    expect(voiceGroup.activeSource?.isActive('session-a')).toBe(false);
  });

  it('is active cross-session when ownership frame reports this device owns another session', () => {
    nativeVoiceOwnership.update(() => makeOwnershipFrame('phone-1', 'session-a'));
    expect(voiceGroup.activeSource?.isActive('session-b')).toBe(true);
    expect(voiceGroup.activeSource?.isActive('session-a')).toBe(false);
  });

  it('ignores ownership frames from another device', () => {
    nativeVoiceOwnership.update(() => makeOwnershipFrame('laptop-1', 'session-a'));
    expect(voiceGroup.activeSource?.isActive('session-b')).toBe(false);
  });

  it('stays hidden on non-owning sessions during a non-terminal transfer', () => {
    mocks.liveOwner = 'session-a';
    nativeVoiceOwnership.update(() => makeOwnershipFrame('phone-1', 'session-a', null, true));
    expect(voiceGroup.activeSource?.isActive('session-b')).toBe(false);

    nativeVoiceOwnership.update(() => makeOwnershipFrame('phone-1', 'session-a', 'committed', true));
    expect(voiceGroup.activeSource?.isActive('session-b')).toBe(true);
  });

  it('subscribes to both nativeVoice and nativeVoiceOwnership stores', () => {
    const listener = vi.fn();
    const unsubscribe = voiceGroup.activeSource?.subscribe(listener);
    expect(unsubscribe).toBeTypeOf('function');

    nativeVoice.update('session-a', (state) => ({ ...state, active: true, live: 'connected' }));
    expect(listener).toHaveBeenCalledTimes(1);

    nativeVoiceOwnership.update(() => makeOwnershipFrame('phone-1', 'session-a'));
    expect(listener).toHaveBeenCalledTimes(2);

    unsubscribe?.();
    nativeVoiceOwnership.update(() => undefined);
    expect(listener).toHaveBeenCalledTimes(2);
  });
});
