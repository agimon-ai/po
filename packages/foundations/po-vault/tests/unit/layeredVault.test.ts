import { describe, expect, it } from 'vitest';

import { VaultError } from '../../src/dataTypes/VaultError';
import { createAccountVault } from '../../src/services/accountVault';
import type { VaultAccountCall } from '../../src/services/accountVault/type';
import { createLayeredVault } from '../../src/services/layeredVault';
import { createMemoryVault } from '../../src/services/memoryVault';
import type { Vault } from '../../src/services/vault/type';

async function codeOf(work: Promise<unknown>): Promise<string> {
  try {
    await work;
    return 'ok';
  } catch (error) {
    return error instanceof VaultError ? error.code : 'other';
  }
}

describe('layered vault', () => {
  it('reads the device first, falls back to the account, and writes where the entry lives', async () => {
    const device = createMemoryVault();
    const account = createMemoryVault();
    let signedIn: Vault | undefined = account;
    const vault = createLayeredVault(device, () => signedIn);

    await account.put('openai', 'key', 'shared');
    expect((await vault.get('openai', 'key'))?.value).toBe('shared');

    // A consumer refreshing a shared entry keeps it shared, at the account's revision.
    await vault.put('openai', 'key', 'refreshed', { expectRevision: 1 });
    expect((await account.get('openai', 'key'))?.value).toBe('refreshed');
    expect(await device.get('openai', 'key')).toBeUndefined();

    // A new name stays on the device; create-only sees names on either side.
    await vault.put('github', 'token', 'mine', { expectRevision: null });
    expect((await device.get('github', 'token'))?.value).toBe('mine');
    expect(await codeOf(vault.put('openai', 'key', 'x', { expectRevision: null }))).toBe('conflict');

    // The device wins a name both sides hold.
    await device.put('openai', 'key', 'local');
    expect((await vault.get('openai', 'key'))?.value).toBe('local');
    expect((await vault.list()).map((entry) => `${entry.namespace}/${entry.key}`)).toEqual([
      'github/token',
      'openai/key',
    ]);

    // Signed out: shared entries are simply gone.
    await device.delete('openai', 'key');
    signedIn = undefined;
    expect(await vault.get('openai', 'key')).toBeUndefined();
    await vault.delete('github', 'token');
    expect(await device.list()).toEqual([]);
  });
});

describe('account vault', () => {
  /** An account behind a transport that answers the way the cloud does, or not at all. */
  function account(): { call: VaultAccountCall; store: Vault; reachable: { value: boolean }; sent: unknown[] } {
    const store = createMemoryVault();
    const reachable = { value: true };
    const sent: unknown[] = [];
    const call: VaultAccountCall = async (operation, input) => {
      sent.push({ operation, input });
      if (!reachable.value) throw new Error('offline');
      try {
        if (operation === 'vault.lease') return { ok: true, version: input.version };
        if (operation === 'vault.list') return { ok: true, version: input.version, entries: await store.list() };
        if (operation === 'vault.get')
          return { ok: true, version: input.version, record: await store.get(input.namespace!, input.key!) };
        const options = input.expectRevision === undefined ? undefined : { expectRevision: input.expectRevision };
        if (operation === 'vault.put')
          return {
            ok: true,
            version: input.version,
            record: await store.put(input.namespace!, input.key!, input.value!, options),
          };
        await store.delete(input.namespace!, input.key!, options as { expectRevision?: number });
        return { ok: true, version: input.version };
      } catch (error) {
        return { ok: false, code: (error as VaultError).code };
      }
    };
    return { call, store, reachable, sent };
  }

  it('round-trips through the transport and keeps revision conflicts', async () => {
    const remote = account();
    const vault = createAccountVault(remote.call);
    const written = await vault.put('openai', 'key', { apiKey: 'k' }, { expectRevision: null });
    expect(written).toMatchObject({ value: { apiKey: 'k' }, revision: 1 });
    expect(await vault.get('openai', 'key')).toEqual(written);
    expect(await codeOf(vault.put('openai', 'key', 'x', { expectRevision: null }))).toBe('conflict');
    expect(await codeOf(vault.delete('openai', 'key', { expectRevision: 9 }))).toBe('conflict');
    expect((await vault.list()).map((entry) => entry.key)).toEqual(['key']);
  });

  it('checks names before anything leaves the host', async () => {
    const remote = account();
    const vault = createAccountVault(remote.call);
    expect(await codeOf(vault.get('Bad Name', 'k'))).toBe('invalid');
    expect(await codeOf(vault.put('ok', 'k', Number.NaN))).toBe('invalid');
    expect(remote.sent).toEqual([]);
  });

  it('refuses reads, lists and writes on outages or incompatible replies', async () => {
    const remote = account();
    await remote.store.put('openai', 'key', 'shared');
    remote.reachable.value = false;
    const vault = createAccountVault(remote.call);
    expect(await codeOf(vault.get('openai', 'key'))).toBe('unreachable');
    expect(await codeOf(vault.list())).toBe('unreachable');
    expect(await codeOf(vault.put('openai', 'key', 'x'))).toBe('unreachable');
    expect(await codeOf(vault.delete('openai', 'key'))).toBe('unreachable');
    const odd = createAccountVault(async () => 'not an answer');
    expect(await codeOf(odd.get('openai', 'key'))).toBe('unsupported');
  });
});
