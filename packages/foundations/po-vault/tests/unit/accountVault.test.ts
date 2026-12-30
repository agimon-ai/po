import { Effect } from 'effect';
import { describe, it, expect, vi } from 'vitest';

import {
  bindAccountVault,
  createAccountVault,
  isVaultAccountOperation,
  VAULT_ACCOUNT_VERSION as version,
} from '../../src/services/accountVault';
import type { VaultAccountCall } from '../../src/services/accountVault/type';
import { createLayeredVault } from '../../src/services/layeredVault';
import { createMemoryVault } from '../../src/services/memoryVault';

const entry = ['mcp.oauth', 'test'] as const;
const transport: VaultAccountCall = async (_, input) => ({
  ok: true,
  version,
  lease: { holderId: input.holderId, fence: 'test-fence', expiresAt: Date.now() + 30000 },
});

describe('account coordination', () => {
  it('refuses legacy shared OAuth callbacks before contact but keeps device-only callbacks', async () => {
    const device = createMemoryVault();
    const account = createAccountVault(async () => ({
      ok: true,
      version,
      record: { value: {}, revision: 1, updatedAt: 1 },
    }));
    const layered = createLayeredVault(device, () => account);
    const contact = vi.fn(async () => {});
    for (const vault of [account, layered])
      await expect(vault.withLock(...entry, contact)).rejects.toMatchObject({ code: 'unsupported' });
    expect(contact).not.toHaveBeenCalled();
    await device.put(...entry, {});
    await layered.withLock(...entry, contact);
    expect(contact).toHaveBeenCalledOnce();
  });
  it('requires confirmed absence, versioned consent to mutate, and a live lease before provider contact', async () => {
    expect(isVaultAccountOperation('vault.lease')).toBe(true);
    expect(isVaultAccountOperation('vault.unknown')).toBe(false);
    const send = vi.fn(async () => ({ ok: true }));
    const old = createAccountVault(send);
    const contact = vi.fn(async () => {});
    await expect(old.get(...entry)).rejects.toMatchObject({ code: 'unsupported' });
    await expect(old.delete(...entry)).rejects.toMatchObject({ code: 'unsupported' });
    await expect(old.withLease!(...entry, contact)).rejects.toMatchObject({ code: 'unsupported' });
    const empty = createAccountVault(async () => ({ ok: true, version, missing: true }));
    expect(await empty.get(...entry)).toBeUndefined();
    await expect(empty.list()).rejects.toMatchObject({ code: 'corrupt' });
    await expect(empty.withLease!(...entry, contact)).rejects.toMatchObject({ code: 'unsupported' });
    for (const code of [
      'locked',
      'corrupt',
      'expired',
      'revoked',
      'denied',
      'uncertain',
      'unsupported',
      'unreachable',
    ]) {
      const blocked = createAccountVault(async () => ({ ok: false, code }));
      await expect(blocked.get(...entry)).rejects.toMatchObject({ code });
      await expect(blocked.withLease!(...entry, contact)).rejects.toMatchObject({ code });
    }
    expect(contact).not.toHaveBeenCalled();
  });
  it('does not overlap a slow renewal or rearm it after release', async () => {
    vi.useFakeTimers();
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    try {
      const actions: unknown[] = [];
      const account = createAccountVault(async (operation, input) => {
        actions.push(input.action);
        if (input.action === 'renew') await pending;
        return transport(operation, input);
      });
      const vault = bindAccountVault(account, Effect.runPromiseExit);
      await vault.withLease!(...entry, async () => {
        await vi.advanceTimersByTimeAsync(25000);
        expect(actions).toEqual(['acquire', 'renew']);
      });
      finish();
      await vi.advanceTimersByTimeAsync(20000);
      expect(actions).toEqual(['acquire', 'renew', 'release']);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      finish();
      vi.useRealTimers();
    }
  });
  it.each([undefined, Effect.runPromiseExit])(
    'stops when renewal loses the fence and never contacts a replacement holder',
    async (runExit) => {
      vi.useFakeTimers();
      try {
        let owner = 'a';
        let renewals = 0;
        const account = createAccountVault(
          async (operation, input) => {
            if (input.action === 'renew' && ++renewals === 2) return { ok: false, code: 'expired' };
            return transport(operation, input);
          },
          undefined,
          () => owner,
        );
        const vault = runExit ? bindAccountVault(account, runExit) : account;
        await expect(
          vault.withLease!(...entry, async (lease) => {
            await vi.advanceTimersByTimeAsync(10000);
            expect(lease.signal.aborted).toBe(false);
            await vi.advanceTimersByTimeAsync(10000);
            expect(lease.signal.aborted).toBe(true);
            return lease.commit('late', 1);
          }),
        ).rejects.toMatchObject({ code: 'revoked' });
        expect(renewals).toBe(2);
        await expect(
          vault.withLease!(...entry, async (lease) => {
            owner = 'b';
            await lease.beginRedemption(1);
          }),
        ).rejects.toMatchObject({ code: 'revoked' });
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    },
  );
});
