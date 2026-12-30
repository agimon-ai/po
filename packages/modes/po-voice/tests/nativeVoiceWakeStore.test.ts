import { encodePoClientMetadata } from '@agimon-ai/po-core/clientMetadata';
import { bindClientMetadata } from '@agimon-ai/po-web-security/browser';
import { afterEach, expect, it } from 'vitest';

import {
  applyNativeVoiceStatus,
  beginNativeVoiceIntent,
  bindNativeVoiceNegotiation,
  followNativeDailyHandoff,
  clearNativeVoiceLiveCaption,
  nativeVoiceControlState,
  nativeVoiceLiveCaption,
  setNativeVoiceLiveCaption,
  nativeVoiceMediaWakeChannel,
  nativeVoiceOwnershipChannel,
  type NativeDailyHandoff,
} from '../src/extensions/workspaces/sessions/(frontend)/_lib/nativeVoiceWakeStore.native';
import {
  applyRealtimeCaptionEvent,
  selectVoiceLiveCaption,
} from '../src/extensions/workspaces/sessions/(frontend)/_lib/voiceLiveCaption';
import { VOICE_OWNERSHIP_PROTOCOL_VERSION } from '../src/types/voiceOwnership';

const capabilities = {
  controlV2: true,
  releaseRecovery: true,
  switchRequestCorrelation: true,
  outputSuppressionControl: true,
};
const state = () => nativeVoiceControlState.select(nativeVoiceControlState.store.state, 's');
afterEach(() => nativeVoiceMediaWakeChannel.drop('s'));

it('preserves only correlated pending outcomes across registration rotation', () => {
  const intent = { action: 'switch', mode: 'live', requestId: 'r' } as const;
  expect(beginNativeVoiceIntent('s', intent)).toBe(false);
  const negotiation = { registrationGeneration: 1, capabilities, acquisitionToken: 'private' };
  const unbind = bindNativeVoiceNegotiation('s', negotiation);
  expect(state()).not.toHaveProperty('acquisitionToken');
  expect(beginNativeVoiceIntent('s', intent)).toBe(true);
  const status = {
    capabilities,
    outputSuppressed: true,
    obligations: [{ retirementGeneration: 1, obligations: ['device' as const] }],
  };
  const outcome = { id: 'batch', status: 'joined', failedAxes: [], collapsed: false } as const;
  const switchOutcome = { ...outcome, failedAxes: [] };
  applyNativeVoiceStatus('s', { ...status, requestId: 'r', switchOutcome }, 1);
  expect(state()).toMatchObject({ ...status, pending: { ...intent, outcome } });
  const dispose = bindNativeVoiceNegotiation('s', { capabilities, registrationGeneration: 2 });
  unbind();
  const terminal = {
    ...status,
    requestId: 'r',
    switchOutcome: { ...switchOutcome, terminalPhase: 'failed' as const, failedAxes: ['voice'] },
  };
  applyNativeVoiceStatus('s', terminal, 1);
  applyNativeVoiceStatus('s', { ...terminal, requestId: 'other' }, 2);
  applyNativeVoiceStatus('s', { ...terminal, switchOutcome: { ...terminal.switchOutcome, id: 'other' } }, 2);
  expect(state()).toMatchObject({ registrationGeneration: 2, pending: { outcome } });
  applyNativeVoiceStatus('s', terminal, 2);
  expect(state().pending).toBeUndefined();
  expect(state().lastSwitch?.outcome).toEqual(terminal.switchOutcome);
  applyNativeVoiceStatus('s', { capabilities, obligations: [], outputSuppressed: false }, 2);
  expect(state()).toMatchObject({ obligations: [], outputSuppressed: false });
  dispose();
  expect(state().registrationGeneration).toBeUndefined();
});

it('dispatches local and paired rebinds once and cancels superseded, cleared and stopped work', () => {
  const unbind = bindClientMetadata(() =>
    encodePoClientMetadata({
      version: 1,
      deviceId: 'phone',
      instanceId: 'native-run',
      clientKind: 'ios',
      deviceName: 'Phone',
      nameUpdatedAt: 0,
    }),
  );
  const calls: NativeDailyHandoff[] = [];
  const stop = followNativeDailyHandoff((h) => calls.push(h));
  function send(id: string, targetSessionId = 'b', phase = 'rebinding', deviceId = 'phone', targetDeviceId = deviceId) {
    const frame = nativeVoiceOwnershipChannel.parse({
      version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
      type: 'browser-media-session',
      deviceId,
      activeSessionId: null,
      ...(id && {
        transfer: {
          transferId: id,
          sourceSessionId: 's',
          targetSessionId,
          targetDeviceId,
          mode: 'dailyWork',
          phase,
          heldCount: 0,
          deadlineMs: Date.now() + 10000,
          terminalOutcome: null,
        },
      }),
      ...(id && { handoff: { id, phase, sourceSessionId: 's', targetSessionId } }),
    });
    expect(frame).not.toBeNull();
    nativeVoiceOwnershipChannel.apply('s', frame!);
  }
  try {
    send('one', 'b', 'preparing');
    send('one', 'b', 'rebinding', 'other');
    send('one', 'b', 'rebinding', 'phone', 'other');
    expect(calls).toHaveLength(0);
    send('one');
    send('one');
    expect(calls).toHaveLength(1);
    send('two', 'peer/host/session');
    expect(calls[0].signal.aborted).toBe(true);
    expect(calls[1].generation).toBeGreaterThan(calls[0].generation);
    expect(calls[1].targetSessionId).toBe('peer/host/session');
    send('');
    expect(calls[1].signal.aborted).toBe(true);
    send('three');
    nativeVoiceOwnershipChannel.drop('b');
    expect(calls[2].signal.aborted).toBe(true);
    send('four');
    stop();
    expect(calls[3].signal.aborted).toBe(true);
  } finally {
    stop();
    unbind();
    nativeVoiceOwnershipChannel.drop('s');
  }
});

it('keeps native live captions owner-scoped, bounded, and cleared on reset', () => {
  try {
    const delegated = applyRealtimeCaptionEvent(
      JSON.stringify({ type: 'delegation.created', item: { type: 'delegation', target: 'client' } }),
      's-a',
      undefined,
    );
    expect(delegated).toEqual({ ownerSessionId: 's-a', delegation: 'awaiting-transcript' });
    const turn = applyRealtimeCaptionEvent(
      JSON.stringify({ type: 'turn.done', turn: { role: 'user', transcript: '  check   native   tests  ' } }),
      's-a',
      delegated,
    );
    setNativeVoiceLiveCaption(turn);
    expect(selectVoiceLiveCaption('s-a', 's-a', nativeVoiceLiveCaption.store.state)).toEqual({
      ownerSessionId: 's-a',
      caption: 'check native tests',
      speaker: 'user',
      delegation: 'awaiting-transcript',
    });
    expect(selectVoiceLiveCaption('s-b', 's-a', nativeVoiceLiveCaption.store.state)).toBeUndefined();
    clearNativeVoiceLiveCaption();
    expect(nativeVoiceLiveCaption.store.state).toBeUndefined();
  } finally {
    clearNativeVoiceLiveCaption();
  }
});
