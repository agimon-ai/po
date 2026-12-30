import { describe, expect, it, vi } from 'vitest';

import { VoiceSessionOwners } from '../../../src/services/voiceSessionOwners';

const a = { deviceId: 'a', instanceId: 'tab-a', connectionId: 'connection-a' };
const b = { deviceId: 'b', instanceId: 'tab-b', connectionId: 'connection-b' };

describe('shared session Voice reservations', () => {
  it('requires cross-device generation CAS and fences all prior holders synchronously', () => {
    const owners = new VoiceSessionOwners();
    const direct = {},
      global = {},
      next = {};
    const fenceDirect = vi.fn(() => owners.release('work', direct));
    const fenceGlobal = vi.fn(() => owners.release('work', global));
    owners.claim('work', a, direct, fenceDirect);
    const first = owners.claim('work', a, global, fenceGlobal);
    expect(owners.claim('work', b, next, vi.fn()).ok).toBe(false);
    expect(owners.claim('work', b, next, vi.fn(), first.owner.generation - 1).ok).toBe(false);
    const moved = owners.claim('work', b, next, vi.fn(), first.owner.generation);
    expect(moved.ok).toBe(true);
    expect(fenceDirect).toHaveBeenCalledOnce();
    expect(fenceGlobal).toHaveBeenCalledOnce();
    expect(owners.get('work')).toEqual(moved.owner);
    owners.release('work', direct);
    expect(owners.get('work')?.deviceId).toBe('b');
  });

  it('shares same-instance direct and Global holders and releases only its own token', () => {
    const owners = new VoiceSessionOwners();
    const direct = {},
      global = {};
    const fence = vi.fn();
    const first = owners.claim('work', a, direct, fence);
    const shared = owners.claim('work', { ...a, connectionId: 'global-connection' }, global, fence);
    expect(shared.owner.generation).toBe(first.owner.generation);
    expect(fence).not.toHaveBeenCalled();
    owners.release('work', direct);
    expect(owners.get('work')).toEqual(shared.owner);
    owners.release('work', global);
    expect(owners.get('work')).toBeUndefined();
    expect(owners.claim('work', b, {}, fence).owner.generation).toBeGreaterThan(shared.owner.generation);
  });

  it('hands a device to its newer instance without fencing the continuing Global holder', () => {
    const owners = new VoiceSessionOwners();
    const direct = {},
      global = {};
    const fenceDirect = vi.fn(() => owners.release('work', direct));
    const fenceGlobal = vi.fn();
    owners.claim('work', a, direct, fenceDirect);
    owners.claim('work', a, global, fenceGlobal);
    const moved = owners.claim(
      'work',
      { ...a, instanceId: 'new-tab', connectionId: 'new-connection' },
      global,
      fenceGlobal,
    );
    expect(fenceDirect).toHaveBeenCalledOnce();
    expect(fenceGlobal).not.toHaveBeenCalled();
    expect(owners.get('work')).toEqual(moved.owner);
    owners.release('work', direct);
    expect(owners.get('work')).toEqual(moved.owner);
  });

  it('keeps the observed generation on reconnect so a takeover still succeeds', () => {
    const owners = new VoiceSessionOwners();
    const holder = {};
    const first = owners.claim('work', a, holder, vi.fn());
    const reconnected = owners.claim('work', { ...a, connectionId: 'reconnected' }, holder, vi.fn());
    expect(reconnected.owner.connectionId).toBe('reconnected');
    expect(reconnected.owner.generation).toBe(first.owner.generation);
    expect(owners.claim('work', b, {}, vi.fn(), first.owner.generation).ok).toBe(true);
  });

  it('uses host-wide increasing generations after releasing a session', () => {
    const owners = new VoiceSessionOwners();
    const holder = {};
    const first = owners.claim('work', a, holder, vi.fn());
    owners.release('work', holder);
    expect(owners.get('work')).toBeUndefined();
    const other = owners.claim('other', b, {}, vi.fn());
    expect(other.owner.generation).toBeGreaterThan(first.owner.generation);
    expect(owners.claim('work', a, holder, vi.fn()).owner.generation).toBeGreaterThan(other.owner.generation);
  });

  it('refuses stale takeover after the observed owner has released', () => {
    const owners = new VoiceSessionOwners();
    const holder = {};
    const first = owners.claim('work', a, holder, vi.fn());
    owners.release('work', holder);
    expect(() => owners.claim('work', b, {}, vi.fn(), first.owner.generation)).toThrow('Refresh');
    expect(owners.get('work')).toBeUndefined();
  });
});

it('does not disclose or fence owners across principals, incarnations or hosts even with matching IDs and generation', () => {
  const owners = new VoiceSessionOwners();
  const fence = vi.fn();
  const scopeKey = JSON.stringify(['member-1', 'host-a']);
  const first = owners.claim('work', { ...a, scopeKey }, {}, fence);
  for (const other of [undefined, JSON.stringify(['member-2', 'host-a']), JSON.stringify(['member-1', 'host-b'])]) {
    expect(owners.get('work', other)).toBeUndefined();
    expect(() => owners.claim('work', { ...a, scopeKey: other }, {}, vi.fn(), first.owner.generation)).toThrow(
      'deviceUnavailable',
    );
  }
  expect(owners.get('work', scopeKey)).toEqual(first.owner);
  expect(fence).not.toHaveBeenCalled();
});

it('keeps simultaneous revocations fenced and permits a fresh attempt after failure', async () => {
  const barrier = new VoiceSessionOwners().revocations;
  let resolve!: () => void;
  barrier.register(
    ['work'],
    new Promise<void>((done) => {
      resolve = done;
    }),
  );
  barrier.register(['work'], Promise.reject(new Error('uncertain')));
  await expect(barrier.wait('work')).rejects.toThrow('uncertain');
  expect(barrier.blocked('work')).toBe(true);
  resolve();
  await barrier.wait('work');
  barrier.register(['work'], Promise.resolve());
  await expect(barrier.wait('work')).resolves.toBeUndefined();
  expect(barrier.blocked('work')).toBe(false);
});
