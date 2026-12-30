// @vitest-environment jsdom
import { createRequire } from 'node:module';

import { encodePoClientMetadata } from '@agimon-ai/po-core/clientMetadata';
import { bindClientMetadata } from '@agimon-ai/po-web-security/browser';
import { act, createElement, type ReactNode } from 'react';
import { expect, it, vi } from 'vitest';

import { useVoiceHandoff } from '../src/extensions/workspaces/sessions/(frontend)/_lib/useVoiceHandoff';
import {
  moveRequest,
  transferControls,
  type VoiceHandoff,
} from '../src/extensions/workspaces/sessions/(frontend)/_lib/voiceHandoff';
import {
  voiceOwnershipChannel,
  voiceDeviceSelection,
  voiceOwnershipFrame,
  activeVoiceSession,
} from '../src/extensions/workspaces/sessions/(frontend)/_lib/voiceMediaWakeStore';
import { VOICE_OWNERSHIP_PROTOCOL_VERSION, type VoiceTransferEnvelope } from '../src/types/voiceOwnership';

const device = {
  logicalDeviceId: 'phone',
  registrationId: 'one',
  registrationGeneration: 2,
  label: 'Phone',
  deviceCatalogRevision: 'r2',
};
const catalog = { revision: 'r1', devices: [device], targets: [{ sessionId: 'target', order: 3, label: 'Target' }] };
const control = vi.hoisted(() => vi.fn());
const session = vi.hoisted(() => vi.fn(() => ({ control })));
vi.mock('../generated/client', () => ({ voice: { session } }));
const waiting: VoiceTransferEnvelope = {
  transferId: 'id',
  mode: 'dailyWork',
  phase: 'waiting',
  sourceSessionId: 'source',
  targetSessionId: 'target',
  targetDeviceId: 'phone',
  deadlineMs: 10000,
  heldCount: 1,
  terminalOutcome: null,
};

it('requires exact catalog registrations and never silently falls back to another device', () => {
  expect(moveRequest(catalog, 'missing', device)).toBeUndefined();
  expect(moveRequest(catalog, 'target', { ...device, registrationGeneration: 1 })).toBeUndefined();
  expect(moveRequest(catalog, 'target', { ...device, deviceCatalogRevision: 'old' })).toBeUndefined();
  expect(moveRequest(catalog, 'target')).toEqual({ action: 'transfer', target: 3, revision: 'r1' });
});

it('only supersedes waiting Daily Work; Live cancellation ends at the route fence', () => {
  expect(transferControls(waiting, 'web', 1)?.moveNow).toEqual({ action: 'moveNow', transferId: 'id' });
  expect(transferControls(waiting, 'web', 10000)).toBeUndefined();
  const held = { ...waiting, mode: 'live', phase: 'held' } as const;
  expect(transferControls(held, 'web', 1)).toBeUndefined();
  expect(transferControls(held, 'phone', 1)).toEqual({ cancel: { action: 'cancelTransfer', transferId: 'id' } });
  expect(transferControls({ ...held, phase: 'rebinding' }, 'phone', 1)).toBeUndefined();
});

it('browses without moving, then sends explicit commands to the authenticated source only', async () => {
  const { createRoot } = createRequire(import.meta.url)('react-dom/client') as {
    createRoot(element: unknown): { render(node: ReactNode): void; unmount(): void };
  };
  const root = createRoot(
    (globalThis as unknown as { document: { createElement(tag: string): unknown } }).document.createElement('div'),
  );
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const unbind = bindClientMetadata(() =>
    encodePoClientMetadata({
      version: 1,
      deviceId: 'web',
      instanceId: 'tab',
      clientKind: 'web',
      deviceName: 'Web',
      nameUpdatedAt: 0,
    }),
  );
  control.mockResolvedValue({ ok: true, data: { mode: 'legacy', muted: true, catalog } });
  let state!: VoiceHandoff;
  function Probe() {
    state = useVoiceHandoff('target');
    return null;
  }
  const frame = {
    type: 'browser-media-session',
    version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
    deviceId: 'web',
    activeSessionId: 'source',
  } as const;
  try {
    voiceOwnershipChannel.apply('source', { ...frame, deviceId: 'other' });
    await act(async () => root.render(createElement(Probe)));
    expect(control).not.toHaveBeenCalled();
    await act(async () => voiceOwnershipChannel.apply('source', frame));
    expect(state.muted).toBe(true);
    await act(async () => state.select(device));
    expect(control.mock.calls).toEqual([[{ body: { action: 'status' } }]]);
    await act(async () => state.move?.());
    expect(control).toHaveBeenLastCalledWith({
      body: {
        action: 'transfer',
        target: 3,
        revision: 'r1',
        targetDeviceId: 'phone',
        registrationId: 'one',
        deviceCatalogRevision: 'r2',
      },
    });
    await act(async () =>
      voiceOwnershipChannel.apply('source', { ...frame, transfer: { ...waiting, deadlineMs: Date.now() + 5000 } }),
    );
    await act(async () => state.moveNow?.());
    expect(control).toHaveBeenLastCalledWith({ body: { action: 'moveNow', transferId: 'id' } });
    await act(async () => voiceOwnershipChannel.apply('source', frame));
    let finish!: (result: unknown) => void;
    control.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    await act(async () => state.move?.());
    expect(state.pending).toBe(true);
    await act(async () =>
      voiceOwnershipChannel.apply('source', {
        ...frame,
        transfer: { ...waiting, mode: 'live', phase: 'held', targetDeviceId: 'web', deadlineMs: Date.now() + 5000 },
      }),
    );
    expect(state.pending).toBe(false);
    await act(async () => state.cancel?.());
    expect(control).toHaveBeenLastCalledWith({ body: { action: 'cancelTransfer', transferId: 'id' } });
    await act(async () => finish({ ok: false, error: 'cancelled' }));
    expect(state.error).toBeUndefined();
    expect(session.mock.calls.every((args) => args.join() === 'source')).toBe(true);
  } finally {
    await act(async () => root.unmount());
    unbind();
    voiceOwnershipFrame.reset();
    voiceDeviceSelection.reset();
    activeVoiceSession.reset();
    vi.unstubAllGlobals();
  }
});
