import { encodePoClientMetadata, PO_CLIENT_METADATA_HEADER } from '@agimon-ai/po-core/clientMetadata';
import type { PoDirectEventBus, PoHubMediaRegistration } from '@agimon-ai/po-core/hubChannel';

import { createVoiceMediaApi, type VoiceMediaApiOptions } from '../src/services/clientMediaApi';
import { createVoiceSessionApi, type VoiceSessionApiOptions } from '../src/services/voiceSessionApi';

export function testClientMetadataHeaders(instanceId: string, deviceId = 'test-device'): Record<string, string> {
  return {
    [PO_CLIENT_METADATA_HEADER]: encodePoClientMetadata({
      version: 1,
      deviceId,
      instanceId,
      clientKind: 'web',
      deviceName: 'Test device',
      nameUpdatedAt: 0,
    }),
  };
}

export const testDirectEvents: PoDirectEventBus = {
  publish: () => undefined,
  subscribe: () => () => undefined,
  close: () => undefined,
};

type TestMediaOptions = Omit<VoiceMediaApiOptions, 'directEvents'> & { directEvents?: PoDirectEventBus };
type TestSessionOptions = Omit<VoiceSessionApiOptions, 'directEvents'> & { directEvents?: PoDirectEventBus };

export function createTestVoiceMediaApi(options: TestMediaOptions = {}) {
  return createVoiceMediaApi({ ...options, directEvents: options.directEvents ?? testDirectEvents });
}

export function createTestVoiceSessionApi(options: TestSessionOptions) {
  return createVoiceSessionApi({ ...options, directEvents: options.directEvents ?? testDirectEvents });
}

export function testMediaRegistration(
  verifiedPrincipal: string,
  overrides: Partial<PoHubMediaRegistration> = {},
): PoHubMediaRegistration {
  return {
    verifiedPrincipal,
    originHostId: 'host-a',
    logicalDeviceId: 'test-device',
    instanceId: 'tab',
    hubConnectionId: 'hub-link',
    mediaConnectionId: 'link',
    registrationId: 'registration',
    registrationGeneration: 1,
    ...overrides,
  };
}
