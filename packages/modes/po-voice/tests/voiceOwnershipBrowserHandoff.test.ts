import { encodePoClientMetadata } from '@agimon-ai/po-core/clientMetadata';
import { bindClientMetadata } from '@agimon-ai/po-web-security/browser';
import { afterEach, beforeEach, expect, it } from 'vitest';

import {
  activeVoiceSession,
  voiceMediaHandoff,
  voiceOwnershipChannel,
  voiceMediaWakeChannel,
  voiceMediaWakes,
  parseVoiceMediaWakePayload,
} from '../src/extensions/workspaces/sessions/(frontend)/_lib/voiceMediaWakeStore';
import { VOICE_OWNERSHIP_PROTOCOL_VERSION, parseBrowserVoiceOwnershipPayload } from '../src/types/voiceOwnership';

let unbindMetadata: (() => void) | undefined;
beforeEach(() => {
  unbindMetadata = bindClientMetadata(() =>
    encodePoClientMetadata({
      version: 1,
      deviceId: 'device-a',
      instanceId: 'tab-a',
      clientKind: 'web',
      deviceName: 'A',
      nameUpdatedAt: 0,
    }),
  );
});

afterEach(() => {
  unbindMetadata?.();
  activeVoiceSession.reset();
  voiceMediaWakes.reset();
  voiceMediaHandoff.reset();
});

it('keeps staged ownership distinct from explicit stop and rejects malformed handoffs', () => {
  const preparing = {
    type: 'browser-media-session',
    deviceId: 'device-a',
    version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
    activeSessionId: 'source',
    handoff: { id: 'tx-1', phase: 'preparing', sourceSessionId: 'source', targetSessionId: 'target' },
  } as const;
  expect(parseBrowserVoiceOwnershipPayload({ ...preparing, version: 3 })).toBeUndefined();
  expect(
    parseBrowserVoiceOwnershipPayload({
      ...preparing,
      handoff: { id: 'tx-1', phase: 'rebinding', sourceSessionId: 'source' },
    }),
  ).toBeUndefined();
  const parsed = voiceOwnershipChannel.parse(preparing);
  expect(parsed).not.toBeNull();
  voiceOwnershipChannel.apply('source', parsed!);
  expect(activeVoiceSession.store.state).toBe('source');
  expect(voiceMediaHandoff.store.state?.phase).toBe('preparing');

  voiceOwnershipChannel.apply('source', {
    ...preparing,
    activeSessionId: null,
    handoff: { ...preparing.handoff, phase: 'failed' },
  });
  voiceOwnershipChannel.drop('source');
  expect(voiceMediaHandoff.store.state?.id).toBe('tx-1');
  voiceOwnershipChannel.apply('source', {
    type: 'browser-media-session',
    deviceId: 'device-a',
    version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
    activeSessionId: null,
  });
  expect(voiceMediaHandoff.store.state).toBeUndefined();
  expect(activeVoiceSession.store.state).toBeNull();
});

it('ignores ownership frames for another device or an anonymous page', () => {
  const payload = {
    type: 'browser-media-session',
    version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
    deviceId: 'device-b',
    activeSessionId: 'other',
  } as const;
  voiceOwnershipChannel.apply('source', payload);
  expect(activeVoiceSession.store.state).toBeNull();
  unbindMetadata?.();
  voiceOwnershipChannel.apply('source', { ...payload, deviceId: 'device-a' });
  expect(activeVoiceSession.store.state).toBeNull();
  expect(voiceMediaHandoff.store.state).toBeUndefined();
});

it('filters device wake frames without disallowing ownerless polling payloads', () => {
  const wake = { eventEpoch: 'epoch', sequence: 1, deviceId: 'device-a' };
  expect(parseVoiceMediaWakePayload(wake)).toEqual(wake);
  expect(parseVoiceMediaWakePayload({ eventEpoch: 'epoch', sequence: 0 })).toEqual({
    eventEpoch: 'epoch',
    sequence: 0,
  });
  for (const deviceId of ['', 'bad device', 'x'.repeat(65), null])
    expect(parseVoiceMediaWakePayload({ ...wake, deviceId })).toBeNull();
  voiceMediaWakeChannel.apply('source', wake);
  voiceMediaWakeChannel.apply('source', { ...wake, sequence: 2, deviceId: 'device-b' });
  voiceMediaWakeChannel.apply('source', { eventEpoch: 'epoch', sequence: 3 });
  expect(voiceMediaWakes.select(voiceMediaWakes.store.state, 'source')).toEqual(wake);
  unbindMetadata?.();
  voiceMediaWakeChannel.apply('source', { ...wake, sequence: 4 });
  expect(voiceMediaWakes.select(voiceMediaWakes.store.state, 'source')).toEqual(wake);
});
