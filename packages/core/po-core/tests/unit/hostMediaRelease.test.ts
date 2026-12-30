import { createNodePlatform } from '@agimon-ai/po-host-node';
import { describe, expect, it, vi } from 'vitest';

import {
  PO_DESKTOP_REVOCATION_CONTRACT,
  PO_HOST_MEDIA_RELEASE_CONTRACT,
  PO_HOST_SERVICE_CONTRACTS,
} from '../../src/schemas/hostServiceContracts';
import { createHeadlessHub } from '../../src/server/headlessHub';
import { PoServerScope } from '../../src/server/serverScope';
import { createDesktopRevocationCoordinator } from '../../src/services/desktopRevocation';
import { createHostMediaReleaseStore, hasHostMediaObligations } from '../../src/services/hostMediaRelease';
import { forceUncertain } from '../../src/services/hostMediaRelease/shared';
import { createPoServerHost } from '../../src/services/serverHost';
import { scopePlugin } from '../support/effectPlugin';

const sessionId = 'one';
const provenance = {
  verifiedPrincipal: 'owner',
  originHostId: 'host',
  logicalDeviceId: 'phone',
  hubConnectionId: 'hub',
  mediaConnectionId: 'media',
  registrationId: 'reg',
  registrationGeneration: 1,
  instanceId: 'instance',
};
const proof = { sessionId, provenance, acquisitionToken: 'current', hardwareReleased: true };
const target = { sessionId, activationAttemptId: 'attempt', grantId: 'grant' };

describe('host media release', () => {
  it('requires the exact rotating acquisition and keeps client peer close independent of device reset', async () => {
    const store = createHostMediaReleaseStore();
    const retirementGeneration = store.begin({ ...proof, acquisitionToken: 'previous' });
    const key = { sessionId, retirementGeneration };
    store.require({ ...key, obligation: 'device' });
    store.updateAcquisition({ ...proof, ...key });
    store.require({ ...key, obligation: 'provider', terminationMode: 'client_peer_close' });
    store.end(key);
    expect(hasHostMediaObligations(store)).toBe(true);
    expect(store.blocked({ sessionId: 'other', provenance })).toBe(true);
    expect(store.blocked({ sessionId: 'other', provenance: { ...provenance, logicalDeviceId: 'other' } })).toBe(false);
    expect(store.status(sessionId)).toEqual([{ ...key, obligations: ['device', 'provider'] }]);
    const device = { ...proof, ...key, obligation: 'device' as const };
    for (const field of Object.keys(provenance))
      expect(await store.recover({ ...device, provenance: { ...provenance, [field]: 'other' } })).toBe(false);
    for (const invalid of [
      { acquisitionToken: 'previous' },
      { hardwareReleased: false },
      { teardownError: 'failed' },
      { retirementGeneration: 0 },
      { sessionId: 'other' },
    ])
      expect(await store.recover({ ...device, ...invalid })).toBe(false);
    expect(await store.recover({ ...key, obligation: 'device', ownerAuthorized: true })).toBe(false);
    expect(await store.recover({ ...key, obligation: 'device', ownerAuthorized: true, confirmLocalReset: true })).toBe(
      true,
    );
    const provider = { ...device, obligation: 'provider' as const };
    expect(await store.recover({ ...provider, ownerAuthorized: true, confirmLocalReset: true })).toBe(false);
    expect(await store.recover({ ...provider, peerClosed: true })).toBe(true);
    expect(store.status(sessionId)).toEqual([]);
    expect(hasHostMediaObligations(store)).toBe(false);
  });
  it('coalesces only in-flight cleanup, retaining independent obligations and never substituting peer proof for server hangup', async () => {
    const store = createHostMediaReleaseStore();
    const key = { ...proof, retirementGeneration: store.begin(proof) };
    const cleanup = vi.fn(async () => true).mockRejectedValueOnce(new Error('offline'));
    store.require({ ...key, obligation: 'provider', terminationMode: 'server_hangup', cleanup });
    store.require({ ...key, obligation: 'desktop', desktopTarget: target, cleanup: async () => true });
    store.require({ ...key, obligation: 'sessionRevocation', cleanup: async () => true });
    store.require({ ...key, obligation: 'device' });
    const hangup = { ...key, obligation: 'provider' as const, peerClosed: true };
    expect(await Promise.all([store.recover(hangup), store.recover(hangup)])).toEqual([false, false]);
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(await store.recover(hangup)).toBe(true);
    expect(await store.recover({ ...key, obligation: 'desktop' })).toBe(false);
    expect(await store.recover({ ...key, obligation: 'sessionRevocation' })).toBe(true);
    expect(await store.recover({ ...key, obligation: 'device' })).toBe(true);
    expect(store.status(sessionId)[0]?.obligations).toEqual(['desktop']);
  });
  it('keeps both services private, inherited and stable across owner rebinds but isolated across physical hosts', async () => {
    const arbitration = { available: () => true, register: () => () => undefined };
    const serve = async (mediaArbitration?: typeof arbitration, mediaReleaseOwner?: object) => {
      const scope = await PoServerScope.open('host');
      const host = createPoServerHost({ scope: 'host', context: { scope: 'host', mediaArbitration, onNotice() {} } });
      await scope.serve({ host, platform: createNodePlatform(), mediaReleaseOwner });
      const child = await PoServerScope.open('session', scope);
      const release = scope.resolve(PO_HOST_MEDIA_RELEASE_CONTRACT)!;
      const desktop = scope.resolve(PO_DESKTOP_REVOCATION_CONTRACT)!;
      expect(child.resolve(PO_HOST_MEDIA_RELEASE_CONTRACT)).toBe(release);
      expect(child.resolve(PO_DESKTOP_REVOCATION_CONTRACT)).toBe(desktop);
      return {
        release,
        desktop,
        async close() {
          await scope.dispose();
          host.dispose();
        },
      };
    };
    expect(PO_HOST_SERVICE_CONTRACTS).not.toContain(PO_HOST_MEDIA_RELEASE_CONTRACT);
    expect(PO_HOST_SERVICE_CONTRACTS).not.toContain(PO_DESKTOP_REVOCATION_CONTRACT);
    const owner = {};
    for (const raw of [arbitration, undefined]) {
      const first = await serve(raw, owner);
      first.release.require({ sessionId, retirementGeneration: first.release.begin(proof), obligation: 'device' });
      await first.close();
      const next = await serve(raw, raw ? {} : owner);
      const other = await serve();
      try {
        expect(next.release.blocked({ sessionId })).toBe(true);
        expect(next.desktop).toBe(first.desktop);
        expect(other.release.blocked({ sessionId })).toBe(false);
        expect(other.desktop).not.toBe(next.desktop);
      } finally {
        await next.close();
        await other.close();
      }
    }
  });
  it('keeps obligations through a hub rebuild and exposes scoped Desktop operations only to Computer Use', async () => {
    const owner = {};
    const bridge = {
      available: true,
      request: async () => undefined,
      stopGrant: vi.fn(async () => true),
      verifyRevoked: async () => true,
    };
    const create = () =>
      createHeadlessHub({
        manager: { closeSession: vi.fn() } as never,
        platform: createNodePlatform(),
        computerUse: bridge,
        mediaReleaseOwner: owner,
      });
    const hub = create();
    try {
      let scoped: ((value: typeof target) => Promise<boolean>) | undefined;
      let unrelated: ((value: typeof target) => Promise<boolean>) | undefined;
      await hub.serveScope(undefined, [
        scopePlugin(
          '@agimon-ai/po-computer-use',
          (_, host) => {
            for (const frameType of ['computer_use_state', 'other'])
              host.registerChannel({
                frameType,
                start(context) {
                  if (frameType === 'computer_use_state') scoped = context.computerUse?.stopGrant;
                  else unrelated = context.computerUse?.stopGrant;
                  return { payloadFor: () => undefined, close: () => undefined };
                },
              });
          },
          { level: 'host' },
        ),
      ]);
      expect(unrelated).toBeUndefined();
      expect(await scoped?.(target)).toBe(false);
      expect(bridge.stopGrant).not.toHaveBeenCalled();
      const scope = await hub.sessionParentScope(undefined);
      const release = scope.resolve(PO_HOST_MEDIA_RELEASE_CONTRACT)!;
      release.require({ sessionId, retirementGeneration: release.begin(proof), obligation: 'device' });
      expect(await scope.resolve(PO_DESKTOP_REVOCATION_CONTRACT)!.stopGrant(target)).toBe(true);
    } finally {
      await hub.close();
    }
    const replacement = create();
    try {
      await replacement.serveScope();
      const scope = await replacement.sessionParentScope(undefined);
      expect(scope.resolve(PO_HOST_MEDIA_RELEASE_CONTRACT)!.blocked({ sessionId })).toBe(true);
    } finally {
      await replacement.close();
    }
  });
  it('uses the host bridge for exact Desktop retries even after retirement', async () => {
    const desktop = {
      stopGrant: vi.fn(async () => true),
      verifyRevoked: vi.fn(async () => true).mockResolvedValueOnce(false),
    };
    const store = createHostMediaReleaseStore(desktop);
    const key = { sessionId, retirementGeneration: store.begin(proof), obligation: 'desktop' as const };
    expect(() => store.require({ ...key, desktopTarget: { ...target, sessionId: '' } })).toThrow();
    const desktopTarget = { ...target, sessionId: 'work' };
    store.require({ ...key, desktopTarget });
    expect(() => store.require({ ...key, desktopTarget: { ...desktopTarget, grantId: 'other' } })).toThrow();
    store.end(key);
    expect(await store.recover({ ...key, provenance })).toBe(false);
    expect(await store.recover({ ...key, ownerAuthorized: true })).toBe(true);
    expect(desktop.stopGrant).toHaveBeenCalledWith(desktopTarget);
    expect(desktop.verifyRevoked).toHaveBeenCalledWith(desktopTarget);
  });
  it('retries temporary Desktop failures and latches permanent IPC loss', async () => {
    const bridge = {
      available: false,
      request: async () => undefined,
      revocationFailure: undefined as 'desktop_ipc_closed' | undefined,
      stopGrant: vi.fn(async () => true).mockRejectedValueOnce(new Error('offline')),
      verifyRevoked: async () => true,
    };
    const desktop = createDesktopRevocationCoordinator(bridge);
    expect(await desktop.stopGrant(target)).toBe(false);
    bridge.available = true;
    await expect(desktop.stopGrant(target)).rejects.toThrow('offline');
    expect(await Promise.all([desktop.stopGrant(target), desktop.stopGrant(target)])).toEqual([true, true]);
    expect(bridge.stopGrant).toHaveBeenCalledTimes(2);
    expect(bridge.stopGrant).toHaveBeenCalledWith(target);
    expect(await desktop.verifyRevoked(target)).toBe(true);
    bridge.revocationFailure = 'desktop_ipc_closed';
    await expect(desktop.stopGrant(target)).rejects.toThrow('desktop_ipc_closed');
    bridge.revocationFailure = undefined;
    await expect(desktop.verifyRevoked(target)).rejects.toThrow('desktop_ipc_closed');
  });
});

it('isolates legacy session uncertainty but blocks every device for an unidentified host acquisition', async () => {
  const store = createHostMediaReleaseStore();
  forceUncertain(store, sessionId);
  expect(store.blocked({ sessionId })).toBe(true);
  expect(store.blocked({ sessionId: 'other' })).toBe(false);
  forceUncertain(store);
  expect(store.blocked({ sessionId: 'other' })).toBe(true);
  const key = store.status('global-live:legacy')[0]!;
  const reset = { ...key, obligation: 'device' as const, confirmLocalReset: true, ownerAuthorized: true };
  expect(await store.recover({ ...reset, sessionId: 'other' })).toBe(false);
  expect(await store.recover(reset)).toBe(true);
  expect(store.blocked({ sessionId: 'other' })).toBe(false);
  expect(store.blocked({ sessionId })).toBe(true);
});
