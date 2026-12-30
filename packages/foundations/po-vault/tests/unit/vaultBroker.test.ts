import { createNodePlatform } from '@agimon-ai/po-host-node';
import { expect, it, vi } from 'vitest';

import {
  createVaultBroker,
  VaultError,
  type McpLease,
  PO_VAULT_BROKER_CONTRACT,
  PO_ENVIRONMENT_MCP_CONTRACT,
  PO_ENVIRONMENT_MCP_ADMIN_CONTRACT,
  PO_ENVIRONMENT_PROFILE_CONTRACT,
} from '../../src/exports';
import { createLayeredVault } from '../../src/services/layeredVault';
import { createMemoryVault } from '../../src/services/memoryVault';
import {
  pluginNamespace,
  createPluginVaultProvider,
  createPluginEnvironmentVaultProvider,
} from '../../src/services/vaultBroker/pluginVault';

const { hostCrypto } = createNodePlatform();

it('pins the host and session service boundaries', () => {
  expect(PO_VAULT_BROKER_CONTRACT).toMatchObject({ key: 'po/vault-broker', scope: 'host' });
  expect(PO_ENVIRONMENT_MCP_ADMIN_CONTRACT).toMatchObject({ key: 'po/environment-mcp-admin', scope: 'host' });
  expect(PO_ENVIRONMENT_MCP_CONTRACT).toMatchObject({ key: 'po/environment-mcp', scope: 'session' });
  expect(PO_ENVIRONMENT_PROFILE_CONTRACT).toMatchObject({ key: 'po/environment-profile', scope: 'session' });
});

function setup() {
  const vault = createMemoryVault();
  const selection = { profile: { id: 'work' }, generation: 1 };
  const active = vi.fn();
  return { vault, selection, active, ...createVaultBroker(vault).session(async () => selection, active) };
}

it('limits Profile and isolates MCP companion stores', async () => {
  const { vault, profile, mcp } = setup();
  await vault.put('secrets', 'key', 'profile');
  expect(Object.keys(profile)).toEqual(['get']);
  expect(await profile.get('secrets', 'key')).toMatchObject({ value: 'profile' });
  await expect(profile.get('mcp.oauth', 'key')).rejects.toMatchObject({ code: 'invalid' });
  expect(mcp.status()).toEqual(vault.status());
  for (const [store, name] of [
    [mcp.secrets, 'mcp.secret'],
    [mcp.privateConnections, 'mcp.private'],
  ] as const) {
    await store.put('key', name);
    expect(await store.get('key')).toEqual(await vault.get('@work:' + name, 'key'));
    await store.delete('key');
  }
});

it('rejects stale reads and revoked cached capabilities', async () => {
  const { vault, selection, mcp, active } = setup();
  vi.spyOn(vault, 'get').mockImplementationOnce(async () => {
    selection.generation++;
    return { value: 1, revision: 1, updatedAt: 1 };
  });
  await expect(mcp.secrets.get('key')).rejects.toMatchObject({ code: 'conflict' });
  active.mockImplementation(() => {
    throw new Error('revoked');
  });
  await expect(mcp.secrets.get('key')).rejects.toThrow('revoked');
  expect(() => mcp.status()).toThrow('revoked');
});

function layered() {
  const device = createMemoryVault();
  const account = { ...createMemoryVault(), holderId: 'personal' };
  let bound = account;
  const broker = createVaultBroker(createLayeredVault(device, () => bound));
  const session = broker.session(
    async () => ({ profile: { id: 'work' }, generation: 3 }),
    () => undefined,
  );
  return {
    broker,
    device,
    account,
    ...session,
    replace() {
      bound = { ...createMemoryVault(), holderId: 'organization' };
    },
  };
}

it('prefers either selected store over either Default store for Profile and companion lookups', async () => {
  const { device, account, profile, mcp } = layered();
  await device.put('secrets', 'k', 'default');
  await account.put('@work:secrets', 'k', 'selected');
  expect(await profile.get('secrets', 'k')).toMatchObject({ value: 'selected' });
  await device.put('@work:secrets', 'k', false);
  expect(await profile.get('secrets', 'k')).toMatchObject({ value: false });
  await account.put('mcp.secret', 'k', 'inherited');
  expect(await mcp.secrets.getOwn('k')).toBeUndefined();
  await mcp.secrets.put('k', 'override');
  expect(await mcp.secrets.getOwn('k')).toMatchObject({ value: 'override' });
  expect(await device.get('@work:mcp.secret', 'k')).toMatchObject({ value: 'override' });
  await mcp.secrets.delete('k');
  await mcp.secrets.delete('k');
  expect(await mcp.secrets.getOwn('k')).toBeUndefined();
  expect(await mcp.secrets.get('k')).toMatchObject({ value: 'inherited' });
});

it.each([
  'locked',
  'corrupt',
  'expired',
  'revoked',
  'denied',
  'unsupported',
  'unreachable',
  'uncertain',
  'unavailable',
] as const)('never retries Default on selected %s', async (code) => {
  const { device, account, profile } = layered();
  await device.put('secrets', 'k', 'default');
  const get = vi.spyOn(device, 'get');
  vi.spyOn(account, 'get').mockRejectedValueOnce(new VaultError({ code: code }));
  await expect(profile.get('secrets', 'k')).rejects.toMatchObject({ code });
  expect(get.mock.calls).toEqual([['@work:secrets', 'k']]);
});

it('refreshes inherited records at the actual holder under one redemption fence and refuses inherited removal', async () => {
  const { device, account, mcp } = layered();
  await account.put('mcp.oauth', 'k', 'old');
  const first = (await mcp.resolve('k'))!;
  const second = (await mcp.resolve('k'))!;
  expect(first).toMatchObject({ environmentId: 'default', generation: 3, holder: 'account', holderId: 'personal' });
  await expect(first.remove(1)).rejects.toMatchObject({ code: 'denied' });
  let escaped: McpLease | undefined;
  const provider = vi.fn(async (lease: McpLease) => {
    escaped = lease;
    return lease.commit('new', 1);
  });
  const results = await Promise.allSettled([first.withLease(provider), second.withLease(provider)]);
  expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
  expect(provider).toHaveBeenCalledTimes(1);
  await expect(escaped!.commit('bad', 1)).rejects.toMatchObject({ code: 'conflict' });
  expect(await account.get('mcp.oauth', 'k')).toMatchObject({ value: 'new', revision: 2 });
  expect(await device.list()).toEqual([]);
});

it('quarantines an uncertain provider response and prevents blind redemption', async () => {
  const { vault, mcp } = setup();
  await vault.put('mcp.oauth', 'k', 1);
  const first = (await mcp.resolve('k'))!;
  await expect(
    first.withLease(async () => {
      throw new Error('lost');
    }),
  ).rejects.toThrow('lost');
  const retry = vi.fn();
  await expect((await mcp.resolve('k'))!.withLease(retry)).rejects.toMatchObject({ code: 'uncertain' });
  expect(retry).not.toHaveBeenCalled();
});

it('stops before provider contact on missing coordination, replacement, or a changed lookup chain', async () => {
  const { device, account, mcp, replace } = layered();
  await account.put('mcp.oauth', 'k', 1);
  const target = (await mcp.resolve('k'))!;
  const provider = vi.fn();
  const lease = account.withLease;
  delete account.withLease;
  await expect(target.withLease(provider)).rejects.toMatchObject({ code: 'unsupported' });
  account.withLease = lease;
  await device.put('@work:mcp.oauth', 'k', 2);
  await expect(target.withLease(provider)).rejects.toMatchObject({ code: 'conflict' });
  await device.delete('@work:mcp.oauth', 'k');
  replace();
  await expect(target.withLease(provider)).rejects.toMatchObject({ code: 'conflict' });
  expect(provider).not.toHaveBeenCalled();
});

it('keeps stages private and single-use, guards publish and checks removal revisions', async () => {
  const { vault, mcp, selection } = setup();
  await vault.put('mcp.oauth', 'k', 'default');
  const a = await mcp.stageLogin('k');
  const b = await mcp.stageLogin('k');
  expect(a).toMatchObject({ environmentId: 'work', expectRevision: null, holder: 'device' });
  await a.staging.put('pkce', 'scratch');
  expect(await b.staging.get('pkce')).toBeUndefined();
  expect(await vault.list()).toHaveLength(1);
  await a.publish('complete');
  await expect(a.publish('duplicate')).rejects.toMatchObject({ code: 'conflict' });
  await expect(a.staging.get('pkce')).rejects.toMatchObject({ code: 'conflict' });
  await expect(b.publish('late')).rejects.toMatchObject({ code: 'conflict' });
  const cancelled = await mcp.stageLogin('k');
  cancelled.cancel();
  await expect(cancelled.publish('cancelled')).rejects.toMatchObject({ code: 'conflict' });
  const stale = await mcp.stageLogin('k');
  selection.generation += 2;
  await expect(stale.publish('stale')).rejects.toMatchObject({ code: 'conflict' });
  const local = (await mcp.resolve('k'))!;
  expect(local.record.value).toBe('complete');
  await expect(local.remove(2)).rejects.toMatchObject({ code: 'conflict' });
  await local.remove(1);
  expect((await mcp.resolve('k'))!.record.value).toBe('default');
});

it('stages only selected overrides and rejects cancellation, stale publication and inherited removal', async () => {
  const { broker, account, device } = layered();
  await account.put('bing', 'oauth', 'inherited');
  const address = { targetId: 'work', namespace: 'bing', key: 'oauth' };
  const stage = () => broker.stageCredential(address, async () => undefined);
  const inherited = await stage();
  expect(inherited.revision).toBeNull();
  await expect(inherited.remove()).rejects.toMatchObject({ code: 'denied' });
  const cancelled = await stage();
  cancelled.cancel();
  await expect(cancelled.publish('bad')).rejects.toMatchObject({ code: 'expired' });
  const stale = await stage();
  const current = await stage();
  await expect(current.publish('selected')).resolves.toBe(1);
  await expect(current.publish('bad')).rejects.toMatchObject({ code: 'conflict' });
  await expect(stale.publish('bad')).rejects.toMatchObject({ code: 'conflict' });
  expect(await device.get('@work:bing', 'oauth')).toMatchObject({ value: 'selected' });
  await (await stage()).remove();
  expect(await device.list()).toEqual([]);
  expect(await account.get('bing', 'oauth')).toMatchObject({ value: 'inherited', revision: 1 });
});

it('serializes inherited credential refresh at the original holder and rejects a stale handle', async () => {
  const { broker, device, account } = layered();
  await account.put('agimon', 'k', 'old');
  const address = { targetId: 'work', namespace: 'agimon', key: 'k' };
  const first = (await broker.credential(address))!;
  const second = (await broker.credential(address))!;
  const redeem = vi.fn(async () => 'new');
  const authorize = async () => undefined;
  const results = await Promise.allSettled([first.refresh(authorize, redeem), second.refresh(authorize, redeem)]);
  expect(results.filter((result) => result.status === 'fulfilled')).toEqual([{ status: 'fulfilled', value: 2 }]);
  expect(redeem).toHaveBeenCalledTimes(1);
  expect(await account.get('agimon', 'k')).toMatchObject({ value: 'new', revision: 2 });
  expect(await device.list()).toEqual([]);
});

it('refuses a revoked refresh commit and does not replay an uncertain submission', async () => {
  const { broker, account } = layered();
  await account.put('agimon', 'k', 'old');
  const address = { targetId: 'work', namespace: 'agimon', key: 'k' };
  const credential = (await broker.credential(address))!;
  let active = true;
  const authorize = async () => {
    if (!active) throw new Error('revoked');
  };
  await expect(
    credential.refresh(authorize, async () => {
      active = false;
      return 'new';
    }),
  ).rejects.toThrow('revoked');
  expect(await account.get('agimon', 'k')).toMatchObject({ value: 'old', revision: 1 });
  const retry = vi.fn();
  await expect((await broker.credential(address))!.refresh(async () => undefined, retry)).rejects.toMatchObject({
    code: 'uncertain',
  });
  expect(retry).not.toHaveBeenCalled();
});

it('rechecks source, revision and authorization before dispatch', async () => {
  const { broker, device, account } = layered();
  await account.put('secrets', 'k', 'default');
  const credential = (await broker.credential({ targetId: 'work', namespace: 'secrets', key: 'k' }))!;
  expect(credential).toMatchObject({ holder: 'account', sourceId: 'default', holderId: 'personal', revision: 1 });
  const dispatch = vi.fn();
  await expect(
    credential.use(async () => {
      throw new VaultError({ code: 'denied' });
    }, dispatch),
  ).rejects.toMatchObject({ code: 'denied' });
  await device.put('@work:secrets', 'k', 'new');
  await expect(credential.use(async () => undefined, dispatch)).rejects.toMatchObject({ code: 'conflict' });
  expect(dispatch).not.toHaveBeenCalled();
});

it('handles a mounted but unconfigured adapter without treating an outage as absence', async () => {
  const device = createMemoryVault();
  const shared = createMemoryVault();
  shared.status = () => ({ backend: undefined, accountConfigured: false });
  const get = vi.spyOn(shared, 'get').mockRejectedValue(new VaultError({ code: 'unreachable' }));
  const vault = createLayeredVault(device, () => shared);
  await vault.put('secrets', 'k', 1);
  expect(get).not.toHaveBeenCalled();
  shared.status = () => ({ backend: 'account' });
  await expect(vault.put('secrets', 'other', 2)).rejects.toMatchObject({ code: 'unreachable' });
  expect(await device.get('secrets', 'other')).toBeUndefined();
});

it('blocks stale commits after switching during refresh and cancellations while publication is waiting', async () => {
  const { vault, mcp, selection } = setup();
  await vault.put('@work:mcp.oauth', 'k', 'original');
  const holder = (await mcp.resolve('k'))!;
  await expect(
    holder.withLease(async (lease) => {
      selection.generation++;
      await lease.commit('stale', 1);
    }),
  ).rejects.toMatchObject({ code: 'conflict' });
  const login = await mcp.stageLogin('k');
  const withLease = vault.withLease!;
  vault.withLease = (ns, key, op, signal) =>
    withLease(
      ns,
      key,
      (lease) => {
        login.cancel();
        return op(lease);
      },
      signal,
    );
  await expect(login.publish('late')).rejects.toMatchObject({ code: 'conflict' });
  expect(await vault.get('@work:mcp.oauth', 'k')).toMatchObject({ value: 'original', revision: 1 });
});

it('expires abandoned stages without publishing', async () => {
  const { mcp, vault } = setup();
  const login = await mcp.stageLogin('k');
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60 * 60 * 1000);
  try {
    await expect(login.publish('late')).rejects.toMatchObject({ code: 'expired' });
    expect(await vault.list()).toEqual([]);
  } finally {
    clock.mockRestore();
  }
});

it.each(['rotate', 'delete', 'shadow'])('blocks dispatch when authorization can %s the source', async (change) => {
  const vault = createMemoryVault();
  await vault.put('secrets', 'key', 'original');
  const credential = await createVaultBroker(vault).credential({ targetId: 'work', namespace: 'secrets', key: 'key' });
  const dispatch = vi.fn();
  const authorize = vi.fn(async () => {
    if (change === 'delete') await vault.delete('secrets', 'key');
    else await vault.put(change === 'shadow' ? '@work:secrets' : 'secrets', 'key', 'replacement');
  });
  await expect(credential!.use(authorize, dispatch)).rejects.toMatchObject({ code: 'conflict' });
  expect(authorize).toHaveBeenCalledOnce();
  expect(dispatch).not.toHaveBeenCalled();
});

it('previews shadowed same-environment accounts before Default without exposing credentials, fencing a stale review', async () => {
  const { device, account, mcp } = layered();
  const url = 'https://synthetic.test/mcp';
  const issuer = 'https://issuer.test';
  const entry = {
    serverUrl: url,
    tokens: { access_token: 'private', token_type: 'Bearer', issuer },
    verifiedIdentity: { issuer, subject: 'person' },
  };
  await device.put('@work:mcp.oauth', 'key', entry);
  await account.put('mcp.oauth', 'key', entry);
  const target = (await mcp.resolve('key'))!;
  const fallback = await target.previewFallback(url);
  expect(fallback).toEqual({
    environmentId: 'default',
    generation: 3,
    holder: 'account',
    holderId: 'personal',
    revision: 1,
    issuer,
    verifiedIdentity: { issuer, subject: 'person' },
  });
  expect(await target.previewFallback('https://other.test')).toBeUndefined();
  await account.put('@work:mcp.oauth', 'key', entry);
  await expect(target.remove(1, { url, fallback })).rejects.toMatchObject({ code: 'conflict' });
  const local = await target.previewFallback(url);
  expect(local).toMatchObject({ environmentId: 'work', holder: 'account' });
  await target.remove(1, { url, fallback: local });
  expect((await mcp.resolve('key'))?.holder).toBe('account');
});

it('previews a shadowed Default account and rejects unbound identity metadata', async () => {
  const device = createMemoryVault();
  const account = createMemoryVault();
  const mcp = createVaultBroker(createLayeredVault(device, () => account)).session(
    async () => ({ profile: { id: 'default' }, generation: 5 }),
    () => {},
  ).mcp;
  const url = 'https://example.test/mcp';
  const grant = { serverUrl: url, tokens: { issuer: 'issuer', access_token: 'hidden', token_type: 'Bearer' } };
  await device.put('mcp.oauth', 'key', grant);
  await account.put('mcp.oauth', 'key', grant);
  const target = (await mcp.resolve('key'))!;
  expect(await target.previewFallback(url)).toMatchObject({
    environmentId: 'default',
    holder: 'account',
    issuer: 'issuer',
  });
  await account.put('mcp.oauth', 'key', { ...grant, verifiedIdentity: { issuer: 'other', subject: 'wrong' } });
  expect(await target.previewFallback(url)).toBeUndefined();
});

it('compares only session OAuth bindings without exposing identities or granting cross-environment access', async () => {
  const { vault, previewAccounts, mcp } = setup();
  const url = 'https://example.invalid';
  const entry = (subject: string) => ({
    serverUrl: url,
    tokens: { issuer: url, access_token: 'secret', token_type: 'Bearer' },
    verifiedIdentity: { issuer: url, subject },
  });
  const stop = mcp.registerPreviewServers!(() => [{ name: 'Linear', key: 'test', url }]);
  expect(mcp).not.toHaveProperty('previewAccounts');
  await vault.put('@other:mcp.oauth', 'test', entry('personal'));
  expect(await previewAccounts!('other', 1)).toEqual([{ name: 'Linear', change: 'added', inherited: false }]);
  await vault.delete('@other:mcp.oauth', 'test');
  await vault.put('@work:mcp.oauth', 'test', entry('work'));
  expect(await previewAccounts!('other', 1)).toEqual([{ name: 'Linear', change: 'removed', inherited: false }]);
  await vault.delete('@work:mcp.oauth', 'test');
  await vault.put('mcp.oauth', 'test', entry('personal'));
  expect(await previewAccounts!('other', 1)).toEqual([{ name: 'Linear', change: 'same', inherited: true }]);
  await vault.put('@work:mcp.oauth', 'test', entry('work'));
  expect(await previewAccounts!('other', 1)).toEqual([{ name: 'Linear', change: 'different', inherited: true }]);
  await vault.put('@work:mcp.oauth', 'test', { ...entry('work'), serverUrl: 'other' });
  expect(await previewAccounts!('other', 1)).toEqual([{ name: 'Linear', change: 'unknown', inherited: false }]);
  await expect(previewAccounts!('other', 2)).rejects.toThrow();
  stop();
  await expect(previewAccounts!('other', 1)).rejects.toThrow();
});

function plugin() {
  const fixture = layered();
  const controller = new AbortController();
  const authorize = vi.fn(async (_source: string, _key: string, _holder: string) => undefined);
  const bind = vi.fn(async () => ({ targetId: 'work', signal: controller.signal, authorize }));
  const storage = fixture.broker.pluginStorage('unsendbox', bind);
  return { ...fixture, storage, controller, authorize, bind };
}

it('keeps plugin reads in the bound namespace and mutations in the selected environment', async () => {
  const { storage, broker, device, account, bind, authorize } = plugin();
  for (const reserved of ['@work:unsendbox', 'secrets', 'mcp.oauth', 'mcp.private'])
    expect(() => broker.pluginStorage(reserved, bind)).toThrow(VaultError);
  await account.put('unsendbox', 'account', 'shared');
  await device.put('@work:other', 'account', 'unrelated');
  await expect(storage.get('account')).resolves.toMatchObject({ value: 'shared' });
  expect(bind).toHaveBeenCalledTimes(1);
  expect(authorize).toHaveBeenCalledWith('default', 'account', 'personal');
  const locked = await storage.withLock('account', async (_, entries) => {
    expect(await entries.get('account')).toBeUndefined();
    await expect(entries.get('other')).rejects.toMatchObject({ code: 'denied' });
    await expect(entries.put('other', true)).rejects.toMatchObject({ code: 'denied' });
    await expect(entries.delete('other')).rejects.toMatchObject({ code: 'denied' });
    return entries;
  });
  await expect(locked.get('account')).rejects.toMatchObject({ code: 'denied' });
  await storage.delete('account');
  const record = await storage.put('account', 'own', { expectRevision: null });
  expect(await device.get('@work:unsendbox', 'account')).toEqual(record);
  await expect(storage.put('account', 'stale', { expectRevision: null })).rejects.toMatchObject({ code: 'conflict' });
  await expect(storage.delete('account', { expectRevision: record.revision + 1 })).rejects.toMatchObject({
    code: 'conflict',
  });
  await storage.delete('account', { expectRevision: record.revision });
  expect(await storage.get('account')).toMatchObject({ value: 'shared' });
  expect(await account.get('unsendbox', 'account')).toMatchObject({ revision: 1 });
});

it('never falls back after denial, revocation or an outage, including on missing keys', async () => {
  const { storage, account, device, authorize, controller } = plugin();
  await account.put('unsendbox', 'account', 'shared');
  await device.put('@work:unsendbox', 'account', 'own');
  const fallback = vi.spyOn(account, 'get');
  authorize.mockRejectedValueOnce(new VaultError({ code: 'denied' }));
  await expect(storage.get('account')).rejects.toMatchObject({ code: 'denied' });
  vi.spyOn(device, 'get').mockRejectedValueOnce(new Error('synthetic-secret'));
  await expect(storage.get('account')).rejects.toThrow('The vault is unavailable.');
  expect(fallback).not.toHaveBeenCalled();
  authorize.mockRejectedValueOnce(new VaultError({ code: 'revoked' }));
  await expect(storage.get('missing')).rejects.toMatchObject({ code: 'revoked' });
  controller.abort();
  await expect(storage.get('account')).rejects.toMatchObject({ code: 'revoked' });
});

it('serializes inherited plugin refreshes at the real holder and fences both writes by revision', async () => {
  const { storage, account, device } = plugin();
  await account.put('unsendbox', 'account', 'old');
  const redeem = vi.fn(async () => 'successor');
  const refresh = () =>
    storage.withLock(
      'account',
      async (_, locked) => {
        const current = (await locked.get('account'))!;
        if (current.value !== 'old') return current;
        await expect(locked.delete('account')).rejects.toMatchObject({ code: 'denied' });
        await expect(locked.put('account', 'pending')).rejects.toMatchObject({ code: 'conflict' });
        const marker = await locked.put('account', 'pending', { expectRevision: current.revision });
        await expect(locked.put('account', 'stale', { expectRevision: current.revision })).rejects.toMatchObject({
          code: 'conflict',
        });
        return locked.put('account', await redeem(), { expectRevision: marker.revision });
      },
      undefined,
      'refresh',
    );
  const results = await Promise.all([refresh(), refresh()]);
  expect(redeem).toHaveBeenCalledTimes(1);
  expect(results[0]).toMatchObject({ value: 'successor', revision: 3 });
  expect(results[1]).toEqual(results[0]);
  expect(await account.get('unsendbox', 'account')).toEqual(results[0]);
  expect(await device.get('@work:unsendbox', 'account')).toBeUndefined();
});

it('keeps a durable fence on an uncertain marker across broker recreation', async () => {
  const { storage, account, bind } = plugin();
  await account.put('unsendbox', 'account', 'old');
  await expect(
    storage.withLock(
      'account',
      async (_, locked) => {
        await locked.put('account', 'pending', { expectRevision: 1 });
        throw new VaultError({ code: 'unreachable' });
      },
      undefined,
      'refresh',
    ),
  ).rejects.toMatchObject({ code: 'unreachable' });
  const restarted = createVaultBroker(account).pluginStorage('unsendbox', bind);
  const redeem = vi.fn();
  await expect(
    restarted.withLock(
      'account',
      async (_, locked) => {
        await locked.put('account', 'pending', { expectRevision: 2 });
        redeem();
      },
      undefined,
      'refresh',
    ),
  ).rejects.toMatchObject({ code: 'uncertain' });
  expect(redeem).not.toHaveBeenCalled();
});

it('cancels plugin work on invalidation and prevents stale commits after holder replacement', async () => {
  const { storage, account, replace, controller } = plugin();
  await account.put('unsendbox', 'account', 'old');
  await expect(
    storage.withLock(
      'account',
      async (_, locked) => {
        replace();
        await locked.put('account', 'pending', { expectRevision: 1 });
      },
      undefined,
      'refresh',
    ),
  ).rejects.toMatchObject({ code: 'conflict' });
  expect(await account.get('unsendbox', 'account')).toMatchObject({ revision: 1 });
  await expect(
    storage.withLock('keys', async (signal, locked) => {
      controller.abort();
      expect(signal.aborted).toBe(true);
      await locked.put('keys', 'stale');
    }),
  ).rejects.toMatchObject({ code: 'revoked' });
});

it('shares file locks across environments without opening a vault entry', async () => {
  const { storage, device, broker, controller, authorize } = plugin();
  const other = broker.pluginStorage('unsendbox', async () => ({
    targetId: 'other',
    signal: controller.signal,
    authorize,
  }));
  const read = vi.spyOn(device, 'get');
  const events: string[] = [];
  await Promise.all(
    [storage, other].map((view) =>
      view.withSharedLock('selection', async () => {
        events.push('start');
        await Promise.resolve();
        events.push('end');
      }),
    ),
  );
  expect(events).toEqual(['start', 'end', 'start', 'end']);
  expect(read).not.toHaveBeenCalled();
  expect(authorize).not.toHaveBeenCalled();
});

it('rejects a stale callback result after a new override wins and never substitutes a weaker lock', async () => {
  const { storage, account, device } = plugin();
  await account.put('unsendbox', 'account', 'old');
  await expect(
    storage.withLock(
      'account',
      async (_, locked) => {
        const old = await locked.get('account');
        await device.put('@work:unsendbox', 'account', 'new');
        return old;
      },
      undefined,
      'refresh',
    ),
  ).rejects.toMatchObject({ code: 'conflict' });
  delete device.withLease;
  const callback = vi.fn();
  await expect(storage.withLock('account', callback)).rejects.toMatchObject({ code: 'unsupported' });
  await expect(storage.withLock('account', callback, AbortSignal.abort())).rejects.toMatchObject({ code: 'revoked' });
  expect(callback).not.toHaveBeenCalled();
});

it('requires host SHA-256 rather than falling back to a different namespace', () => {
  const withoutHash = { ...hostCrypto };
  delete withoutHash.sha256Sync;
  expect(() => pluginNamespace('@a/po-foo', 'pe', withoutHash)).toThrow('synchronous SHA-256');
});

it('derives readable bounded namespaces from the full verified package and mode', () => {
  expect(pluginNamespace('@a/po-foo', 'pg', hostCrypto)).toBe('pg.po-foo.0b6610d6cd6d79a7a894f7ddde1e14d5');
  const names = ['@a/po-foo', '@b/po-foo', '@a/po.foo', '@a/po_foo', '@a/---', 'mcp.oauth', 'secrets', 'x'.repeat(200)];
  const derived = names.flatMap((name) => [
    pluginNamespace(name, 'pg', hostCrypto),
    pluginNamespace(name, 'pe', hostCrypto),
  ]);
  expect(new Set(derived).size).toBe(names.length * 2);
  for (const name of derived) {
    expect(name).toMatch(/^p[ge][.](?:[a-z0-9-]+[.])?[a-f0-9]{32}$/u);
    expect(name.length).toBeLessThanOrEqual(63);
  }
});

it('keeps shared plugin records independent of catalog, package and service lifetime', async () => {
  const vault = createMemoryVault();
  const lifetime = new AbortController();
  const provider = createPluginVaultProvider(createVaultBroker(vault), lifetime.signal, hostCrypto);
  const storage = provider.forCaller('@a/foo', () => true, vi.fn());
  await storage.put('k', 'shared');
  expect(await vault.get(pluginNamespace('@a/foo', 'pg', hostCrypto), 'k')).toEqual(await storage.get('k'));
  expect(await provider.forCaller('@b/foo', () => true, vi.fn()).get('k')).toBeUndefined();
  lifetime.abort();
  await expect(storage.get('k')).rejects.toMatchObject({ code: 'revoked' });
});

it('pins only live IDs and revokes pending locks on retirement or teardown', async () => {
  const listeners = new Set<() => void>();
  let staging = 'env1';
  const lifetime = new AbortController();
  const provider = createPluginEnvironmentVaultProvider(
    createVaultBroker(createMemoryVault()),
    {
      async listEnvironments() {
        return [
          { id: 'default', key: 'default', label: 'Default' },
          { id: staging, key: 'staging', label: 'Staging' },
        ];
      },
      async validate(id) {
        if (id !== staging && id !== 'default') throw new Error('Environment unavailable.');
      },
      async current() {
        throw new Error('Must not resolve active selection');
      },
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    lifetime.signal,
    hostCrypto,
  );
  let dispose!: () => void;
  const a = provider.forCaller(
    '@a/foo',
    () => true,
    (stop) => {
      dispose = stop;
    },
    { level: 'host' },
  )!;
  const b = provider.forCaller('@b/foo', () => true, vi.fn(), { level: 'host' })!;
  await expect(a.pluginStorage('staging')).rejects.toThrow();
  const store = await a.pluginStorage(staging);
  const other = await b.pluginStorage(staging);
  await (await a.pluginStorage('default')).put('k', 'base');
  await store.put('k', 'local', { expectRevision: null });
  await other.put('k', 'other');
  expect((await store.get('k'))?.value).toBe('local');
  await expect(store.put('k', 'stale', { expectRevision: null })).rejects.toMatchObject({ code: 'conflict' });
  await store.delete('k');
  expect((await store.get('k'))?.value).toBe('base');
  expect((await other.get('k'))?.value).toBe('other');
  await expect(
    store.withLock('k', async (signal, locked) => {
      staging = 'env2';
      for (const listener of listeners) listener();
      await vi.waitFor(() => expect(signal.aborted).toBe(true));
      await locked.put('k', 'late');
    }),
  ).rejects.toThrow();
  await expect(store.get('k')).rejects.toThrow();
  await expect(a.pluginStorage('env1')).rejects.toThrow();
  const fresh = await a.pluginStorage(staging);
  expect((await fresh.get('k'))?.value).toBe('base');
  await expect(
    fresh.withLock('k', async (signal) => {
      dispose();
      expect(signal.aborted).toBe(true);
    }),
  ).rejects.toMatchObject({ code: 'revoked' });
  await expect(a.listEnvironments()).rejects.toMatchObject({ code: 'revoked' });
  const { get } = await b.pluginStorage(staging);
  lifetime.abort();
  await expect(get('k')).rejects.toMatchObject({ code: 'revoked' });
  expect(listeners.size).toBe(0);
});

it('routes by trusted session, inherits Default and fences leases across switch-back', async () => {
  const vault = createMemoryVault();
  const listeners = new Set<() => void>();
  let generation = 1;
  const lifetime = new AbortController();
  const provider = createPluginEnvironmentVaultProvider(
    createVaultBroker(vault),
    {
      validate: async () => {},
      listEnvironments: async () => [],
      async current(sessionId) {
        const id = sessionId === 's' ? 'work' : 'default';
        return { profile: { id, key: id, label: id }, generation };
      },
      subscribe(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
    lifetime.signal,
    hostCrypto,
  );
  const host = provider.forCaller('@a/foo', () => true, vi.fn(), { level: 'host' })!;
  const session = provider.forCaller('@a/foo', () => true, vi.fn(), {
    level: 'session',
    sessionId: 's',
    workspaceId: 'ws',
  })!;
  await host.put('k', 'fallback');
  expect(
    await createPluginVaultProvider(createVaultBroker(vault), lifetime.signal, hostCrypto)
      .forCaller('@a/foo', () => true, vi.fn())
      .get('k'),
  ).toBeUndefined();
  expect((await session.current()).profile.id).toBe('work');
  expect((await session.get('k'))?.value).toBe('fallback');
  await session.put('k', 'local', { expectRevision: null });
  expect((await vault.get('@work:' + pluginNamespace('@a/foo', 'pe', hostCrypto), 'k'))?.value).toBe('local');
  await expect(session.put('k', 'stale', { expectRevision: null })).rejects.toMatchObject({ code: 'conflict' });
  await session.delete('k');
  expect((await session.get('k'))?.value).toBe('fallback');
  const changed = vi.fn();
  session.subscribe(changed);
  await expect(
    session.withLock(
      'k',
      async (signal, locked) => {
        expect((await locked.get('k'))?.value).toBe('fallback');
        generation += 2;
        for (const listener of listeners) listener();
        await vi.waitFor(() => expect(signal.aborted).toBe(true));
        await locked.put('k', 'stale', { expectRevision: 1 });
      },
      undefined,
      'refresh',
    ),
  ).rejects.toMatchObject({ code: 'revoked' });
  expect(changed).toHaveBeenCalledOnce();
  expect((await host.get('k'))?.value).toBe('fallback');
  expect(listeners.size).toBe(1);
  lifetime.abort();
  expect(listeners.size).toBe(0);
});

it('rejects stale generation grants and staged logins across an A -> B -> A switch', async () => {
  const vault = createMemoryVault();
  let selection = { profile: { id: 'work' }, generation: 1 };
  const broker = createVaultBroker(vault);
  const { mcp, previewAccounts } = broker.session(
    async () => selection,
    () => {},
  );
  await vault.put('@work:mcp.oauth', 'server', {
    serverUrl: 'https://example.com/mcp',
    tokens: { issuer: 'https://issuer.example', access_token: 'tok-a', token_type: 'Bearer' },
  });
  mcp.registerPreviewServers?.(() => [{ name: 'Example', key: 'server', url: 'https://example.com/mcp' }]);

  const resolved = await mcp.resolve('server');
  expect(resolved?.generation).toBe(1);
  const staged = await mcp.stageLogin('server');
  expect(staged.generation).toBe(1);

  // Switch A -> B -> A: same profileId, higher generation.
  selection = { profile: { id: 'other' }, generation: 2 };
  selection = { profile: { id: 'work' }, generation: 3 };

  // Old preview generation is refused.
  await expect(previewAccounts?.('work', 1)).rejects.toMatchObject({ code: 'unavailable' });
  // Old resolved grant cannot acquire a lease or remove the credential.
  await expect(resolved!.withLease(async () => undefined)).rejects.toMatchObject({ code: 'conflict' });
  await expect(resolved!.remove(resolved!.record.revision)).rejects.toMatchObject({ code: 'conflict' });
  // Old staged login cannot write staging data or publish.
  await expect(staged.staging.put('k', { v: 1 })).rejects.toMatchObject({ code: 'conflict' });
  await expect(staged.publish({ v: 1 })).rejects.toMatchObject({ code: 'conflict' });
  // Fresh resolution under generation 3 works.
  expect((await mcp.resolve('server'))?.generation).toBe(3);
  expect(await previewAccounts?.('work', 3)).toEqual([{ name: 'Example', change: 'same', inherited: false }]);
});
