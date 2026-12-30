import { DEV_PROXY_TARGETS_ROUTE } from '../../../types/devProxy';
import { REMOTE_API_ROUTE, type RemoteAccessStateView } from '../../../types/remoteAccess';
import { devProxyStore, type DevProxyState } from '../_lib/devProxyStore';
import { remoteAccessStore, type RemoteAccessState } from '../_lib/remoteAccessStore';
import { mockStoryRequests } from './Story.fixture';

export const remoteView: RemoteAccessStateView = {
  status: 'off',
  transport: 'tunnel',
  devices: [
    {
      id: 'story-device',
      label: 'A paired phone with a long descriptive name',
      userAgent: 'Example mobile browser on a personal phone',
      createdAt: '2026-09-01T10:00:00.000Z',
      lastSeenAt: '2026-09-01T10:00:00.000Z',
      self: false,
    },
  ],
  pending: [],
  trustedDevices: [
    {
      id: 'story-trusted-phone',
      label: 'A trusted phone with a long descriptive name',
      platform: 'ios',
      createdAt: '2026-09-01T10:00:00.000Z',
      lastSeenAt: '2026-09-01T10:00:00.000Z',
      self: false,
    },
  ],
  settings: {
    autoCloseEnabled: true,
    autoCloseMinutes: 30,
    sessionExpiryEnabled: true,
    idleMinutes: 15,
    absoluteHours: 24,
    tunnel: { kind: 'quick' },
  },
};

export function seedRemoteStory(patch: Partial<RemoteAccessState> = {}, proxyPatch: Partial<DevProxyState> = {}): void {
  const proxy: DevProxyState = {
    targets: [{ name: 'component-preview', port: 3000, createdAt: 0 }],
    canRegister: true,
    busy: false,
    ...proxyPatch,
  };
  mockStoryRequests({
    [`GET ${DEV_PROXY_TARGETS_ROUTE}`]: { targets: proxy.targets, canRegister: proxy.canRegister },
    [`GET ${REMOTE_API_ROUTE}`]: { state: patch.view ?? remoteView },
  });
  devProxyStore.setState(() => proxy);
  remoteAccessStore.setState(() => ({
    step: 'options',
    busy: false,
    view: remoteView,
    pairUrl: 'https://example.invalid/pair#story-only',
    pairCode: 'STORY-CODE',
    pairFingerprint: '0123456789abcdef0123456789abcdef',
    pairRevision: 1,
    passkeys: { supported: true, count: 0, credentials: [] },
    ...patch,
  }));
}
