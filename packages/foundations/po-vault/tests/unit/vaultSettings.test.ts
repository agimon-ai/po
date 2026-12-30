import { translateMessage } from '@agimon-ai/po-core/locale';
import { afterEach, describe, expect, it } from 'vitest';

import { vaultFailureMessage } from '../../src/extensions/(frontend)/setting/_lib/vaultSettingsModel';
import { createMemoryVault } from '../../src/services/memoryVault';
import type { Vault } from '../../src/services/vault/type';
import { serveVaultSettings } from '../../src/services/vaultSettings';
import type { VaultSettingsSources } from '../../src/services/vaultSettings/type';
import { createHarness, type Harness } from '../support/vaultHarness';

const SECRET = 'sk-live-0123456789abcdef';
const harnesses: Harness[] = [];

afterEach(async () => {
  for (const harness of harnesses.splice(0)) await harness.dispose();
});

async function device() {
  const harness = await createHarness();
  harnesses.push(harness);
  return harness.open();
}

const call = (sources: VaultSettingsSources, path: string, init?: RequestInit) =>
  serveVaultSettings(sources, new Request(`http://po${path}`, init)) as Promise<Response>;

/** A memory vault standing in for a signed-in account. */
const signedIn = (): Vault => ({ ...createMemoryVault(), status: () => ({ backend: 'account' }) });

const json = (method: string, body: unknown) => ({
  method,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});
const put = (body: unknown) => json('PUT', body);

describe('vault settings routes', () => {
  it('creates only validated owner composer records and never echoes credentials', async () => {
    const device = createMemoryVault();
    const draft = {
      name: 'TEST',
      value: 'synthetic',
      sites: 'https://example.test',
      plugin: '@example/reports',
      iosApps: '',
      macApps: '',
    };
    const body = { environmentId: 'default', shared: false, expectRevision: null, draft };
    const create = (payload: unknown, sources: VaultSettingsSources = { device }) =>
      call(sources, '/entries/secret', json('POST', payload));
    for (const canManage of [true, false])
      expect((await create(body, { device, cloud: { owner: 'org', canManage } })).status).toBe(403);
    for (const change of [
      { plugin: '*' },
      { plugin: 'a,b' },
      { plugin: ['reports'] },
      { sites: 'http://example.test' },
      { sites: 'https://example.test/path' },
      { sites: 'https://example.test https://other.test' },
      { sites: '' },
      { value: 'synthetic token' },
    ]) {
      const response = await create({ ...body, draft: { ...draft, ...change } });
      expect(response.status).toBe(400);
      expect(await response.text()).not.toContain('synthetic');
    }
    for (const change of [{ expectRevision: 1 }, { environmentId: undefined }, { shared: undefined }])
      expect((await create({ ...body, ...change })).status).toBe(400);
    expect((await create({ ...body, environmentId: 'work' })).status).toBe(403);
    expect(
      (
        await call(
          { device },
          '/entries',
          put({ namespace: 'secrets', key: 'TEST', text: 'synthetic', shared: false, expectRevision: null }),
        )
      ).status,
    ).toBe(400);
    const saved = await create(body);
    expect(saved.status).toBe(200);
    expect(await saved.text()).not.toContain('synthetic');
    expect((await create(body)).status).toBe(409);
    expect((await device.get('secrets', 'TEST'))?.value).toEqual({
      value: 'synthetic',
      purposes: ['browser', 'verify'],
      allowedPlugins: ['@example/reports'],
      allowedOrigins: ['https://example.test'],
    });
    const list = await (await call({ device }, '/entries/secret')).text();
    expect(list).toContain('TEST');
    expect(list).not.toContain('synthetic');
    expect(await (await call({ device }, '/entries')).text()).not.toContain('TEST');
  });
  it('advertises hosted partitions and refuses non-admin org writes without returning values', async () => {
    const vault = signedIn();
    await vault.put('registry', 'release', SECRET);
    const sources = { account: vault, cloud: { owner: 'org' as const, canManage: false } };
    const response = await call(sources, '/entries');
    const text = await response.text();
    expect(text).not.toContain(SECRET);
    expect(JSON.parse(text)).toMatchObject({
      cloud: { owner: 'org', canManage: false },
      canManageVault: false,
      entries: [{ namespace: 'registry', key: 'release' }],
    });
    expect(
      (
        await call(
          sources,
          '/entries',
          put({ namespace: 'registry', key: 'release', text: 'changed', expectRevision: 1, shared: true }),
        )
      ).status,
    ).toBe(403);
    expect(
      (await call(sources, '/entries?namespace=registry&key=release&revision=1&shared=true', { method: 'DELETE' }))
        .status,
    ).toBe(403);
    expect((await vault.get('registry', 'release'))?.value).toBe(SECRET);
  });
  it('adds, lists names only, replaces at a revision and removes', async () => {
    const vault = await device();
    const sources = { device: vault };
    expect(await (await call(sources, '/entries')).json()).toEqual({
      environmentId: 'default',
      protection: 'closed',
      account: false,
      canManageVault: true,
      entries: [],
    });

    const added = await call(
      sources,
      '/entries',
      put({ namespace: 'agiflow', key: 'global', text: SECRET, expectRevision: null, shared: false }),
    );
    expect(added.status).toBe(200);
    expect(await added.text()).not.toContain(SECRET);

    const listed = await (await call(sources, '/entries')).text();
    expect(listed).not.toContain(SECRET);
    expect(JSON.parse(listed)).toMatchObject({
      protection: 'file',
      entries: [{ namespace: 'agiflow', key: 'global', revision: 1, shared: false }],
    });

    // A second add of the same name is a conflict on the name, not a silent overwrite.
    const again = await call(
      sources,
      '/entries',
      put({ namespace: 'agiflow', key: 'global', text: 'x', expectRevision: null, shared: false }),
    );
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ field: 'key' });

    // JSON structure is parsed; other text is kept exactly as typed.
    await call(
      sources,
      '/entries',
      put({ namespace: 'agiflow', key: 'global', text: '{"apiKey":"k"}', expectRevision: 1, shared: false }),
    );
    expect((await vault.get('agiflow', 'global'))?.value).toEqual({ apiKey: 'k' });

    const stale = await call(
      sources,
      '/entries',
      put({ namespace: 'agiflow', key: 'global', text: '123', expectRevision: 1, shared: false }),
    );
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ field: 'form' });

    await call(
      sources,
      '/entries',
      put({ namespace: 'agiflow', key: 'global', text: '123', expectRevision: 2, shared: false }),
    );
    expect((await vault.get('agiflow', 'global'))?.value).toBe('123');

    const remove = (revision: number) =>
      call(sources, `/entries?namespace=agiflow&key=global&revision=${revision}&shared=false`, { method: 'DELETE' });
    expect((await remove(2)).status).toBe(409);
    expect((await remove(3)).status).toBe(202);
    expect(await vault.list()).toHaveLength(1);
  });

  it('names the field a person has to fix', async () => {
    const vault = await device();
    const cases: [unknown, string][] = [
      [{ namespace: 'Bad Name', key: 'k', text: 'v', expectRevision: null, shared: false }, 'namespace'],
      [{ namespace: 'ok', key: 'line\nbreak', text: 'v', expectRevision: null, shared: false }, 'key'],
      [{ namespace: 'ok', key: 'k', text: ' ', expectRevision: null, shared: false }, 'value'],
      [{ namespace: 'ok', key: 'k', text: '{not json', expectRevision: null, shared: false }, 'value'],
      [{ namespace: 'ok', key: 'k', text: 'x'.repeat(70 * 1024), expectRevision: null, shared: false }, 'value'],
      [{ namespace: 'ok', key: 'k', text: 'v', expectRevision: 0, shared: false }, 'form'],
      [{ namespace: 'ok', key: 'k', text: 'v', expectRevision: null }, 'form'],
    ];
    for (const [body, field] of cases) {
      const response = await call({ device: vault }, '/entries', put(body));
      expect(response.status, field).toBe(400);
      expect(await response.json(), field).toMatchObject({ field });
    }
    expect(await vault.list()).toEqual([]);
  });

  it('lists both sides and moves an entry between them without leaving two copies', async () => {
    const vault = await device();
    const account = signedIn();
    const sources = { device: vault, account };
    await vault.put('github', 'token', SECRET);
    await account.put('openai', 'key', 'sk-shared');

    const listed = await (await call(sources, '/entries')).json();
    expect(listed).toMatchObject({
      account: true,
      entries: [
        { namespace: 'github', key: 'token', shared: false },
        { namespace: 'openai', key: 'key', shared: true },
      ],
    });

    // A stale revision moves nothing.
    const stale = await call(
      sources,
      '/entries/move',
      json('POST', { namespace: 'github', key: 'token', revision: 9, shared: true }),
    );
    expect(stale.status).toBe(409);
    expect(await account.get('github', 'token')).toBeUndefined();

    const moved = await call(
      sources,
      '/entries/move',
      json('POST', { namespace: 'github', key: 'token', revision: 1, shared: true }),
    );
    expect(moved.status).toBe(200);
    expect(await moved.text()).not.toContain(SECRET);
    expect(await vault.get('github', 'token')).toBeUndefined();
    expect((await account.get('github', 'token'))?.value).toBe(SECRET);

    // A name already on the other side is refused, and both copies stay where they were.
    await vault.put('openai', 'key', 'sk-device');
    const clash = await call(
      sources,
      '/entries/move',
      json('POST', { namespace: 'openai', key: 'key', revision: 1, shared: true }),
    );
    expect(clash.status).toBe(409);
    expect((await vault.get('openai', 'key'))?.value).toBe('sk-device');
    expect((await account.get('openai', 'key'))?.value).toBe('sk-shared');
  });

  it('takes the copy back out when the origin changes mid-move', async () => {
    const origin = createMemoryVault();
    const target = signedIn();
    await origin.put('github', 'token', SECRET);
    // The origin's entry changes between the read and the removal.
    const racing: Vault = {
      ...origin,
      async delete(namespace, key, options) {
        await origin.put(namespace, key, 'newer');
        return origin.delete(namespace, key, options);
      },
    };
    const response = await call(
      { device: racing, account: target },
      '/entries/move',
      json('POST', { namespace: 'github', key: 'token', revision: 1, shared: true }),
    );
    expect(response.status).toBe(409);
    expect(await target.get('github', 'token')).toBeUndefined();
    expect((await origin.get('github', 'token'))?.value).toBe('newer');
  });

  it('reports an unconfirmed rollback without revealing vault errors', async () => {
    const origin = createMemoryVault();
    const target = signedIn();
    await origin.put('github', 'token', SECRET);
    const failDelete = async () => {
      throw new Error(SECRET);
    };
    const response = await call(
      { device: { ...origin, delete: failDelete }, account: { ...target, delete: failDelete } },
      '/entries/move',
      json('POST', { namespace: 'github', key: 'token', revision: 1, shared: true }),
    );
    expect(response.status).toBe(503);
    const message = await response.text();
    expect(message).toContain('A copy may remain');
    expect(message).not.toContain(SECRET);
    expect(await target.get('github', 'token')).toBeDefined();
  });

  it('refuses a side this host does not have', async () => {
    const vault = await device();
    const shared = await call(
      { device: vault },
      '/entries',
      put({ namespace: 'ok', key: 'k', text: 'v', expectRevision: null, shared: true }),
    );
    expect(shared.status).toBe(409);
    expect(await shared.json()).toMatchObject({ field: 'form' });

    // A bound account that is not signed in offers no sharing and lists nothing.
    const signedOut = createMemoryVault();
    await signedOut.put('ok', 'k', 'v');
    expect(await (await call({ device: vault, account: signedOut }, '/entries')).json()).toMatchObject({
      account: false,
      entries: [],
    });

    // An account-only host (the cloud) lists everything as shared.
    const account = signedIn();
    await account.put('ok', 'k', 'v');
    expect(await (await call({ account }, '/entries')).json()).toMatchObject({
      protection: 'account',
      account: true,
      entries: [{ namespace: 'ok', key: 'k', shared: true }],
    });
  });

  it('answers 503 with no vault and leaves other paths alone', async () => {
    expect((await call({}, '/entries')).status).toBe(503);
    expect(await serveVaultSettings({}, new Request('http://po/other'))).toBeUndefined();
  });
});

it('translates owned validation errors at display and keeps unknown details', () => {
  const catalogs = { 'zh-CN': { 'vault.error.empty': '请输入要保存的值。' } };
  for (const locale of ['en', 'zh-CN', 'en']) {
    const t = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
      translateMessage(catalogs, locale, key, fallback, vars);
    expect(vaultFailureMessage('Enter a value to save.', t)).toBe(
      locale === 'zh-CN' ? '请输入要保存的值。' : 'Enter a value to save.',
    );
    expect(vaultFailureMessage('provider detail', t)).toBe('provider detail');
  }
});

it('isolates catalog targets, inherits once across holders, and never edits a managed or inherited entry', async () => {
  const vault = await device();
  const account = signedIn();
  const sources = {
    device: vault,
    account,
    validate: async (id: string) => {
      if (id !== 'work') throw new Error(SECRET);
    },
  };
  await vault.put('registry', 'token', SECRET);
  await vault.put('@other:registry', 'hidden', SECRET);
  const fields = { environmentId: 'work', namespace: 'registry', key: 'token', shared: false };
  const list = () => call(sources, '/entries?environmentId=work');
  expect((await call({ device: vault }, '/entries?environmentId=work')).status).toBe(403);
  const denied = await call(sources, '/entries?environmentId=other');
  expect(denied.status).toBe(403);
  expect(await denied.text()).not.toContain(SECRET);
  for (const namespace of ['mcp.oauth', 'mcp.private', 'mcp.secret', 'secrets', '@work:registry']) {
    if (!namespace.startsWith('@')) await vault.put(namespace, 'managed', SECRET);
    expect(
      (await call(sources, '/entries', put({ ...fields, namespace, expectRevision: null, text: SECRET }))).status,
    ).toBe(400);
    expect((await call(sources, '/entries/move', json('POST', { ...fields, namespace, revision: 1 }))).status).toBe(
      400,
    );
  }
  const inherited = await (await list()).text();
  expect(inherited).not.toContain(SECRET);
  expect(JSON.parse(inherited)).toMatchObject({
    environmentId: 'work',
    entries: [{ sourceId: 'default', inherited: true, holder: 'device' }],
  });
  expect((await call(sources, '/entries', put({ ...fields, text: 'x', expectRevision: 1 }))).status).toBe(409);
  expect((await call(sources, '/entries', put({ ...fields, text: ' ', expectRevision: null }))).status).toBe(400);
  expect((await call(sources, '/entries', put({ ...fields, text: 'new', expectRevision: null }))).status).toBe(200);
  expect((await call(sources, '/entries/move', json('POST', { ...fields, shared: true, revision: 1 }))).status).toBe(
    200,
  );
  expect(await (await list()).json()).toMatchObject({
    entries: [
      {
        sourceId: 'work',
        inherited: false,
        holder: 'account',
        afterReset: { sourceId: 'default', holder: 'device', revision: 1 },
      },
    ],
  });
  const reset = await call(sources, '/entries?environmentId=work&namespace=registry&key=token&revision=1&shared=true', {
    method: 'DELETE',
  });
  expect(await reset.json()).toEqual({ ok: true });
  expect(await (await list()).json()).toMatchObject({ entries: [{ sourceId: 'default' }] });
  expect((await vault.get('registry', 'token'))?.value).toBe(SECRET);
});

it('recovers a device removal after reopening and requires fresh permission, deadline, operation and revision', async () => {
  const harness = await createHarness();
  harnesses.push(harness);
  let now = 1000;
  const open = () => harness.open({ now: () => now });
  let authorized = true;
  const sources = {
    device: open(),
    validate: async () => {
      if (!authorized) throw new Error('denied');
    },
  };
  await sources.device.put('@work:registry', 'token', SECRET);
  const schedule = async (revision: number) => {
    const result = await call(
      sources,
      '/entries?environmentId=work&namespace=registry&key=token&shared=false&revision=' + revision,
      { method: 'DELETE' },
    );
    expect(result.status).toBe(202);
    const { pendingRemoval } = (await result.json()) as { pendingRemoval: { id: string; undoUntil: number } };
    return pendingRemoval;
  };
  const finish = async (verb: string, id: string, revision = 1, environmentId = 'work') =>
    (
      await call(
        sources,
        '/entries/' + verb,
        json('POST', { environmentId, id, revision, namespace: 'registry', key: 'token' }),
      )
    ).status;
  const first = await schedule(1);
  sources.device.close();
  sources.device = open();
  const snapshot = await (await call(sources, '/entries?environmentId=work')).text();
  expect(snapshot).not.toContain(SECRET);
  expect(JSON.parse(snapshot)).toMatchObject({ entries: [{ pendingRemoval: first }] });
  expect(await finish('commit', first.id)).toBe(409);
  expect(await finish('undo', first.id)).toBe(200);
  const second = await schedule(1);
  now = second.undoUntil;
  expect(await finish('undo', second.id)).toBe(409);
  expect(await finish('commit', first.id)).toBe(409);
  expect(await finish('commit', second.id, 1, 'default')).toBe(409);
  authorized = false;
  expect(await finish('commit', second.id)).toBe(403);
  authorized = true;
  await sources.device.put('@work:registry', 'token', 'replacement');
  expect(await finish('commit', second.id)).toBe(409);
  expect(await finish('commit', second.id, 2)).toBe(409);
  const last = await schedule(2);
  now = last.undoUntil;
  expect(await finish('commit', last.id, 2)).toBe(200);
  expect(await finish('commit', last.id, 2)).toBe(409);
  expect(await sources.device.list()).toEqual([]);
});

it('keeps only known local rows read-only during an account outage', async () => {
  const device = createMemoryVault();
  await device.put('registry', 'fallback', SECRET);
  await device.put('@work:registry', 'token', SECRET);
  await device.put('@work:mcp.oauth', 'https://private.example', SECRET);
  const sources = {
    device,
    validate: async () => {},
    account: {
      ...signedIn(),
      list: async () => {
        throw new Error(SECRET);
      },
    },
  };
  const path = '/entries?environmentId=work';
  const response = await call(sources, path);
  const text = await response.text();
  expect(text).not.toContain(SECRET);
  expect(text).not.toContain('private.example');
  expect(text).not.toContain('afterReset');
  expect(JSON.parse(text)).toMatchObject({
    accountOffline: true,
    account: false,
    canManageVault: false,
    entries: [{ key: 'token', sourceId: 'work', holder: 'device', inherited: false }],
  });
  expect(
    (
      await call(
        sources,
        path,
        put({ namespace: 'registry', key: 'token', expectRevision: 1, shared: false, text: 'changed' }),
      )
    ).status,
  ).toBe(503);
  expect((await device.get('@work:registry', 'token'))?.value).toBe(SECRET);
  expect((await call(sources, '/entries/secret')).status).toBe(503);
  expect((await call({ account: sources.account }, '/entries')).status).toBe(503);
  const malformed = { ...sources, account: { ...signedIn(), list: async () => null as never } };
  expect(await (await call(malformed, path)).json()).toMatchObject({
    accountOffline: true,
    canManageVault: false,
    entries: [{ key: 'token', sourceId: 'work' }],
  });
});
