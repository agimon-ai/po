import { describe, it, expect, vi } from 'vitest';

import { createPrivateRelayGrant } from '../../src/builders/server/privateRelayGrant';

const link = 'a'.repeat(64);
const selection = {
  view: true,
  send: false,
  start: true,
  reviewApprovals: false,
  workspaces: [{ workspaceId: 'selected', sessionIds: ['one'] }],
};
const identity = { origin: 'https://cloud.example.com', org: 'org', host: 'host', subject: 'owner' };
const stored = {
  version: 1,
  link,
  enabled: true,
  scope: selection,
  grantEpoch: '22',
  enrollmentGeneration: '6',
  disconnected: [],
};
const phone = {
  protocolVersion: 1 as const,
  issuer: identity.origin,
  org: identity.org,
  subject: identity.subject,
  hostId: identity.host,
  deviceAdmissionId: 'phone',
  linkBinding: link,
  enrollmentGeneration: '6',
  grantEpoch: '22',
};
const second = { ...phone, deviceAdmissionId: 'tablet' };
async function fixture() {
  const saveGrant = vi.fn(async (_record: object) => {});
  const onRevoke = vi.fn();
  const send = vi.fn(() => true);
  const grant = await createPrivateRelayGrant(
    { saveGrant, loadGrant: async () => structuredClone(stored), onRevoke },
    () => link,
    () => identity,
  );
  return { grant, saveGrant, onRevoke, send };
}

describe('reviewed account relay grant', () => {
  it.each([
    undefined,
    null,
    { ...stored, version: 2 },
    { ...stored, link: 'wrong' },
    { ...stored, grantEpoch: 22 },
    { ...stored, enrollmentGeneration: undefined },
    { ...stored, scope: { ...selection, start: 1 } },
    { ...stored, scope: { ...selection, workspaces: [{ workspaceId: '*', sessionIds: [] }] } },
  ])('never restores an absent, unbound or malformed grant %#', async (value) => {
    const onNotice = vi.fn();
    const grant = await createPrivateRelayGrant(
      { onNotice, loadGrant: async () => value },
      () => link,
      () => identity,
    );
    expect(grant.intent()).toBeUndefined();
    expect(grant.snapshot()).toMatchObject({ reviewRequired: true, enabled: false });
    expect(onNotice).toHaveBeenCalledWith(expect.stringContaining('Review'));
    expect(await grant.attach('6', () => true)).toBe(false);
  });
  it('bounds offline delivery and recovers a stop after unlink without reopening access', async () => {
    vi.useFakeTimers();
    try {
      let saved: object = structuredClone(stored);
      const deliverTerminal = vi.fn(async () => false);
      const ports = {
        loadGrant: async () => saved,
        saveGrant: async (next: object) => {
          saved = structuredClone(next);
        },
        deliverTerminal,
      };
      const grant = await createPrivateRelayGrant(
        ports,
        () => link,
        () => identity,
      );
      await grant.stop();
      expect(grant.intent()).toBeUndefined();
      const notice = {
        notificationId: expect.any(String),
        linkBinding: link,
        enrollmentGeneration: '6',
        grantEpoch: '22',
        reason: 'host_stopped',
      };
      expect(saved).toMatchObject({ enabled: false, pending: [notice] });
      await vi.advanceTimersByTimeAsync(999);
      expect(deliverTerminal).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(120000);
      expect(deliverTerminal).toHaveBeenCalledTimes(5);
      expect(deliverTerminal).toHaveBeenCalledWith(expect.objectContaining(notice));
      expect(saved).toMatchObject({ pending: [notice] });
      deliverTerminal.mockResolvedValue(true);
      const restored = await createPrivateRelayGrant(
        ports,
        () => undefined,
        () => undefined,
      );
      expect(await restored.attach('6', () => true)).toBe(false);
      await vi.advanceTimersByTimeAsync(120000);
      expect(deliverTerminal).toHaveBeenCalledTimes(6);
      expect(saved).toMatchObject({ enabled: false, pending: [] });
    } finally {
      vi.useRealTimers();
    }
  });
  it('keeps the restore key available before ready but grants no request until admission', async () => {
    const { grant, send } = await fixture();
    expect(grant.intent()).toEqual({ link, grantEpoch: '22' });
    expect(grant.admit(phone)).toBe(false);

    expect(await grant.attach('6', send)).toBe(true);
    expect(grant.admit(phone)).toBe(true);
    expect(grant.scope(phone)).toEqual(selection);
    grant.detach(send);
    expect(grant.scope(phone)).toBeUndefined();
  });
  it('invalidates the restore marker when Cloud reports a different enrollment', async () => {
    const { grant, send } = await fixture();
    expect(await grant.attach('5', send)).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(grant.intent()).toBeUndefined();
    expect(grant.snapshot().reviewRequired).toBe(true);
  });
  it('withdraws a stale review synchronously and never revives it after a failed replacement', async () => {
    const { grant, saveGrant, onRevoke, send } = await fixture();
    await grant.attach('6', send);
    grant.admit(phone);
    saveGrant.mockRejectedValueOnce(new Error('storage'));
    const update = grant.confirm(link, '22', selection);
    expect(grant.scope(phone)).toBeUndefined();
    expect(onRevoke).toHaveBeenCalledWith('grant_revoked', undefined);
    await expect(update).rejects.toThrow('storage');
    expect(grant.intent()).toBeUndefined();
    await expect(grant.confirm(link, '22', selection)).rejects.toThrow('Review');
    await grant.stop();
    expect(saveGrant).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: false }));
  });
  it('changes the live epoch and refuses a stale confirmation or caller', async () => {
    const { grant, send } = await fixture();
    await grant.attach('6', send);
    await grant.confirm(link, '22', { ...selection, start: false });
    const { grantEpoch } = grant.snapshot();
    expect(BigInt(grantEpoch)).toBeGreaterThan(22n);
    await expect(grant.confirm(link, '22', selection)).rejects.toThrow();
    expect(grant.admit(phone)).toBe(false);
    expect(grant.admit({ ...phone, grantEpoch })).toBe(true);
    expect(await grant.include({ ...phone, grantEpoch }, 'selected', 'denied')).toBe(false);
  });
  it('disconnects only the selected admission, including after restart', async () => {
    const { grant, saveGrant, send, onRevoke } = await fixture();
    await grant.attach('6', send);
    grant.admit(phone);
    grant.admit(second);
    const pending = grant.disconnect('phone');
    expect(grant.scope(phone)).toBeUndefined();
    expect(grant.scope(second)).toEqual(selection);
    expect(grant.devices()).toEqual([{ deviceAdmissionId: 'tablet' }]);
    expect(onRevoke).toHaveBeenCalledWith('device_disconnected', 'phone');
    await pending;
    const restored = await createPrivateRelayGrant(
      { loadGrant: async () => saveGrant.mock.calls[0]![0] },
      () => link,
      () => identity,
    );
    await restored.attach('6', send);
    expect(restored.admit(phone)).toBe(false);
    expect(restored.admit(second)).toBe(true);
  });
  it('retains unacknowledged device withdrawals across a new review and drains only their own acknowledgements', async () => {
    const { grant, saveGrant, send } = await fixture();
    await grant.attach('6', send);
    grant.admit(phone);
    await grant.disconnect(phone.deviceAdmissionId);
    grant.detach(send);
    await grant.confirm(link, '22', selection);
    const saved = saveGrant.mock.calls.at(-1)![0];
    expect(saved).toMatchObject({
      pending: [
        { reason: 'device_disconnected', deviceAdmissionId: 'phone', grantEpoch: '22', enrollmentGeneration: '6' },
        { reason: 'grant_revoked', grantEpoch: '22', enrollmentGeneration: '6' },
      ],
    });
    const pending = (saved as { pending: { notificationId: string }[] }).pending;
    grant.acknowledge('wrong');
    grant.acknowledge(pending[1]!.notificationId);
    await grant.attach('6', send);
    expect(saveGrant).toHaveBeenLastCalledWith(expect.objectContaining({ pending: [pending[0]] }));
    expect(grant.admit({ ...phone, grantEpoch: grant.snapshot().grantEpoch })).toBe(false);
    expect(grant.admit({ ...second, grantEpoch: grant.snapshot().grantEpoch })).toBe(true);
  });
  it('serializes concurrent creation without auto-including other sessions or workspaces', async () => {
    const { grant, send } = await fixture();
    await grant.attach('6', send);
    grant.admit(phone);
    expect(await grant.include(phone, 'unknown', 'denied')).toBe(false);
    expect(await Promise.all(['two', 'three'].map((id) => grant.include(phone, 'selected', id)))).toEqual([true, true]);
    expect(grant.scope(phone)?.workspaces).toEqual([{ workspaceId: 'selected', sessionIds: ['one', 'two', 'three'] }]);
  });
  it('stops immediately during a creation write and leaves a disabled record without the new session', async () => {
    const { grant, saveGrant, send } = await fixture();
    await grant.attach('6', send);
    grant.admit(phone);
    let resume!: () => void;
    saveGrant.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resume = resolve;
        }),
    );
    const creation = grant.include(phone, 'selected', 'pending');
    await Promise.resolve();
    const stopping = grant.stop();
    expect(grant.scope(phone)).toBeUndefined();
    expect(grant.intent()).toBeUndefined();
    resume();
    expect(await creation).toBe(false);
    await stopping;
    const disabled = saveGrant.mock.calls.at(-1)![0];
    expect(disabled).toMatchObject({ enabled: false, scope: selection });
    const restored = await createPrivateRelayGrant(
      { loadGrant: async () => disabled },
      () => link,
      () => identity,
    );
    expect(restored.intent()).toBeUndefined();
    expect(await restored.attach('6', send)).toBe(false);
  });
});
