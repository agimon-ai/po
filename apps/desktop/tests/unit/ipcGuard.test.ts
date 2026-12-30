import type { CloudAccountStatus } from '@agimon-ai/po-identity/desktopAccount';
import { describe, expect, it, vi } from 'vitest';

import { assertCockpitTopFrame, cloudHandlers } from '../../src/services/ipcGuard';

const COCKPIT = 'http://127.0.0.1:7633';

describe('assertCockpitTopFrame', () => {
  it('admits the cockpit top frame', () => {
    expect(() => assertCockpitTopFrame({ senderFrame: { parent: null, origin: COCKPIT } }, COCKPIT)).not.toThrow();
  });

  it('rejects a subframe even on the cockpit origin', () => {
    expect(() => assertCockpitTopFrame({ senderFrame: { parent: {}, origin: COCKPIT } }, COCKPIT)).toThrow(
      /embedded frame/u,
    );
  });

  it('rejects a gone frame', () => {
    expect(() => assertCockpitTopFrame({ senderFrame: null }, COCKPIT)).toThrow(/embedded frame/u);
  });

  it('rejects a foreign origin, a different loopback port, and calls before the cockpit loads', () => {
    for (const origin of ['https://example.com', 'http://127.0.0.1:9999', 'null'])
      expect(() => assertCockpitTopFrame({ senderFrame: { parent: null, origin } }, COCKPIT)).toThrow(
        /outside the cockpit/u,
      );
    expect(() => assertCockpitTopFrame({ senderFrame: { parent: null, origin: COCKPIT } }, undefined)).toThrow(
      /outside the cockpit/u,
    );
  });
});

const liveStatus: CloudAccountStatus = {
  signedIn: true,
  verification: 'live',
  verified: true,
  offline: false,
  issuer: 'https://cloud.example',
  subject: 'user-1',
  org: 'team',
};

function account() {
  return {
    signIn: vi.fn(),
    openSignIn: vi.fn(),
    waitForSignIn: vi.fn(),
    cancelSignIn: vi.fn(),
    signOut: vi.fn(),
    status: vi.fn(),
    switchTeam: vi.fn(async () => liveStatus),
    acceptIdentityChange: vi.fn(async () => liveStatus),
    team: vi.fn(async () => 'team'),
    pairingProof: vi.fn(async () => ({ proof: 'p', expiresAt: 1 })),
  };
}

describe('cloudHandlers confirmation', () => {
  it('hands off the live subject without the main-process target and forwards offline status', async () => {
    const cloud = account();
    const result = Object.defineProperty({ ...liveStatus }, 'target', {
      value: { issuer: liveStatus.issuer, recordId: 'record', cookie: 'private' },
    });
    cloud.waitForSignIn.mockResolvedValue(result);
    const { subject: _subject, ...cached } = liveStatus;
    const offline: CloudAccountStatus = { ...cached, verification: 'offline', verified: false, offline: true };
    cloud.status.mockResolvedValue(offline);
    const handlers = cloudHandlers(cloud, async () => false);
    const completed = await handlers['po:cloud-wait-sign-in']!({}, '123456');
    expect(cloud.waitForSignIn).toHaveBeenCalledWith('123456');
    expect(structuredClone(completed)).toStrictEqual(liveStatus);
    await expect(handlers['po:cloud-status']!({})).resolves.toStrictEqual(offline);
  });

  it.each([
    ['po:cloud-switch-team', 'switchTeam'],
    ['po:cloud-accept-identity-change', 'acceptIdentityChange'],
  ] as const)('confirms %s', async (channel, method) => {
    const cloud = account();
    const confirm = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const call = cloudHandlers(cloud, confirm)[channel]!;
    await expect(call({}, 'team')).rejects.toThrow(/permission/u);
    expect(cloud[method]).not.toHaveBeenCalled();
    await expect(call({}, 'team')).resolves.toEqual(liveStatus);
    expect(cloud[method]).toHaveBeenCalledWith('team');
  });
  it('refuses a pairing proof the person declines', async () => {
    const cloud = account();
    const handlers = cloudHandlers(cloud, async () => false);
    await expect(handlers['po:account-pairing-proof']!({}, { code: 'x' })).rejects.toThrow(/permission/u);
    expect(cloud.pairingProof).not.toHaveBeenCalled();
  });

  it('issues a pairing proof once allowed', async () => {
    const cloud = account();
    const confirm = vi.fn(async () => true);
    await expect(cloudHandlers(cloud, confirm)['po:account-pairing-proof']!({}, { code: 'x' })).resolves.toEqual({
      proof: 'p',
      expiresAt: 1,
    });
    expect(confirm).toHaveBeenCalledOnce();
    expect(cloud.pairingProof).toHaveBeenCalledWith({ code: 'x' });
  });

  it('confirms team writes but not reads', async () => {
    const cloud = account();
    const confirm = vi.fn(async () => false);
    const team = cloudHandlers(cloud, confirm)['po:cloud-team']!;
    await expect(team({}, { method: 'GET', path: '/api/auth/team' })).resolves.toBe('team');
    expect(confirm).not.toHaveBeenCalled();
    await expect(team({}, { method: 'POST', path: '/api/auth/team/invite' })).rejects.toThrow(/permission/u);
    await expect(team({}, 'not a call')).rejects.toThrow(/permission/u);
    expect(cloud.team).toHaveBeenCalledTimes(1);
  });
});
