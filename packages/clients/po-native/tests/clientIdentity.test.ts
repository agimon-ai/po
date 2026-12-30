import { describe, expect, it, vi } from 'vitest';

async function appRun(store: { value: string | null }, fail = false) {
  vi.resetModules();
  const identity = await import('../src/services/clientIdentity');
  let sequence = 0;
  const owner = await identity.initializeClientIdentity({
    randomId: () => `token-${++sequence}`,
    clientKind: 'ios',
    defaultName: 'Test phone',
    now: () => 10,
    read: async () => {
      if (fail) throw new Error('locked');
      return store.value;
    },
    write: async (value) => {
      store.value = value;
    },
  });
  return { owner, current: identity.currentClientMetadata };
}

describe('native installation metadata', () => {
  it('applies canonical directory renames through the shared shell callback without replacing identity', async () => {
    const { current } = await appRun({ value: null });
    const before = current();
    const { updateClientDeviceName } = await import('@agimon-ai/po-web-security/browser');
    await updateClientDeviceName('Canonical phone', 20);
    expect(current()).toMatchObject({ ...before, deviceName: 'Canonical phone', nameUpdatedAt: 20 });
    await updateClientDeviceName('Stale phone', 19);
    expect(current().deviceName).toBe('Canonical phone');
  });

  it('restores an installation independently of accounts and pairing, with a new app-run instance', async () => {
    const store = { value: null as string | null };
    const first = await appRun(store);
    const firstMetadata = first.current();
    expect(JSON.parse(store.value!)).not.toHaveProperty('instanceId');
    await first.owner.updateName('My phone', 20);
    vi.resetModules();
    const secondModule = await import('../src/services/clientIdentity');
    const second = await secondModule.initializeClientIdentity({
      randomId: () => crypto.randomUUID(),
      clientKind: 'ios',
      defaultName: 'Ignored',
      now: () => 30,
      read: async () => store.value,
      write: async (value) => {
        store.value = value;
      },
    });
    expect(second.current()).toMatchObject({
      deviceId: firstMetadata.deviceId,
      deviceName: 'My phone',
      nameUpdatedAt: 20,
    });
    expect(second.current().instanceId).not.toBe(firstMetadata.instanceId);
    expect(second.persistent()).toBe(true);
    expect(await secondModule.initializeClientIdentity()).toBe(second);
  });

  it('retains a per-run memory identity when SecureStore is unavailable', async () => {
    const { owner, current } = await appRun({ value: null }, true);
    const before = current();
    expect(owner.persistent()).toBe(false);
    await owner.updateName('Offline phone');
    expect(current()).toMatchObject({
      deviceId: before.deviceId,
      instanceId: before.instanceId,
      deviceName: 'Offline phone',
    });
  });

  it('clears the cached promise when initialization fails so retry can recover', async () => {
    vi.resetModules();
    const identity = await import('../src/services/clientIdentity');
    let shouldThrow = true;
    const options = {
      randomId: () => {
        if (shouldThrow) throw new Error('entropy unavailable');
        return crypto.randomUUID();
      },
      clientKind: 'ios' as const,
      defaultName: 'Test phone',
      now: () => 10,
      read: async () => null,
      write: async () => undefined,
    };
    try {
      await identity.initializeClientIdentity(options);
      throw new Error('expected initialization to throw');
    } catch (error) {
      expect(error).toEqual(new Error('entropy unavailable'));
    }
    shouldThrow = false;
    const recovered = await identity.initializeClientIdentity(options);
    expect(recovered.persistent()).toBe(true);
  });
});
