import type { PoApiContext } from '@agimon-ai/po-core/packageApi';
import type { PoDbHandle } from '@agimon-ai/po-db';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { apiContracts } from '../../src/schemas/apiContracts';
import { createEnvironmentSettingsApi } from '../../src/services/environmentSettingsApi';
import { createEnvironmentStore, type EnvironmentStore } from '../../src/services/environmentStore';
import type { EnvironmentSettings } from '../../src/types/environmentSettings';
import { environmentNamespace } from '../support/database';
import { environmentDatabase } from '../support/database';

let db: PoDbHandle;
let store: EnvironmentStore;

beforeEach(async () => {
  db = await environmentDatabase();
  store = createEnvironmentStore({ db: () => environmentNamespace(db), verifyUnused: async () => true });
});

afterEach(async () => {
  await db.close();
});

function start(scope: PoApiContext['scope'] = 'host', source: EnvironmentStore | undefined = store) {
  const running = createEnvironmentSettingsApi(() => source, { runExit: Effect.runPromiseExit }).start({
    scope,
  } as PoApiContext);
  const request = (path = '/', method = 'GET', body?: unknown) =>
    running.fetch(
      new Request(`http://host${path}`, {
        method,
        ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
      }),
    );
  return { running, request };
}

async function settings(request: ReturnType<typeof start>['request']): Promise<EnvironmentSettings> {
  return (await (await request()).json()) as EnvironmentSettings;
}

describe('environment settings API', () => {
  it('reads the catalog and default without caching', async () => {
    const { request, running } = start();
    const response = await request();
    expect(response.headers.get('cache-control')).toBe('no-store');
    const body = (await response.json()) as EnvironmentSettings;
    expect(body.profiles.map((profile) => profile.key)).toEqual(['default']);
    expect(body.defaultId).toBe(body.profiles[0]!.id);
    running.close?.();
  });

  it('adds, renames, makes default and deletes a profile', async () => {
    const { request, running } = start();
    const initial = await settings(request);
    const added = (await (
      await request('/profiles', 'POST', { key: 'staging', label: 'Staging', expectedRevision: initial.revision })
    ).json()) as EnvironmentSettings;
    const staging = added.profiles.find((profile) => profile.key === 'staging')!;
    const renamed = (await (
      await request(`/profiles/${staging.id}`, 'PATCH', { label: 'Pre-prod', expectedRevision: added.revision })
    ).json()) as EnvironmentSettings;
    expect(renamed.profiles.find((profile) => profile.id === staging.id)!.label).toBe('Pre-prod');
    const moved = (await (
      await request('/default', 'PUT', { profileId: staging.id, expectedRevision: renamed.revision })
    ).json()) as EnvironmentSettings;
    expect(moved.defaultId).toBe(staging.id);
    const restored = (await (
      await request('/default', 'PUT', { profileId: initial.defaultId, expectedRevision: moved.revision })
    ).json()) as EnvironmentSettings;
    const deleted = await request(`/profiles/${staging.id}`, 'DELETE', { expectedRevision: restored.revision });
    expect(deleted.status).toBe(200);
    expect(((await deleted.json()) as EnvironmentSettings).profiles).toEqual(initial.profiles);
    running.close?.();
  });

  it('maps refusals to statuses with messages a person can act on', async () => {
    const { request, running } = start();
    const initial = await settings(request);
    const stale = await request('/profiles', 'POST', {
      key: 'qa',
      label: 'QA',
      expectedRevision: initial.revision - 1,
    });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({ error: expect.stringMatching(/Reload/) });
    const invalid = await request('/profiles', 'POST', { key: 'QA', label: 'QA', expectedRevision: initial.revision });
    expect(invalid.status).toBe(400);
    const refused = await request(`/profiles/${initial.defaultId}`, 'DELETE', { expectedRevision: initial.revision });
    expect(refused.status).toBe(422);
    const missing = await request('/profiles/missing', 'PATCH', { label: 'X', expectedRevision: initial.revision });
    expect(missing.status).toBe(404);
    running.close?.();
  });

  it.each([
    ['not json', '/profiles', 'POST', '{'],
    ['an extra field', '/profiles', 'POST', { key: 'qa', label: 'QA', expectedRevision: 1, active: true }],
    ['a missing revision', '/default', 'PUT', { profileId: 'x' }],
    [
      'an oversized body',
      '/profiles',
      'POST',
      JSON.stringify({ key: 'qa', label: 'x'.repeat(5000), expectedRevision: 1 }),
    ],
  ])('refuses %s before touching the store', async (_label, path, method, body) => {
    const { request, running } = start();
    const before = await settings(request);
    expect((await request(path, method, body)).status).toBe(400);
    expect((await settings(request)).revision).toBe(before.revision);
    running.close?.();
  });

  it('answers unknown routes and methods without guessing', async () => {
    const { request, running } = start();
    expect((await request('/sessions')).status).toBe(404);
    const wrong = await request('/default', 'POST');
    expect(wrong.status).toBe(405);
    expect(wrong.headers.get('allow')).toBe('PUT');
    running.close?.();
  });

  it('hides storage detail when the database fails', async () => {
    const broken = createEnvironmentStore({
      db: () => ({
        ...environmentNamespace(db),
        query() {
          throw new Error('/home/me/.po/db/po.sqlite locked');
        },
      }),
    });
    const { request, running } = start('host', broken);
    const response = await request();
    expect(response.status).toBe(503);
    expect(JSON.stringify(await response.json())).not.toContain('sqlite');
    running.close?.();
  });

  it('exposes nothing outside global Settings', async () => {
    const { request, running } = start('session');
    expect((await request()).status).toBe(404);
    running.close?.();
  });
});

it('lists and revokes only grants belonging to this host at the reviewed revision', async () => {
  const { request } = start();
  const host = await store.hostIdentity();
  for (const id of [host, 'foreign'])
    await db.connection.transaction((tx) =>
      tx.run(
        "INSERT INTO agimon_ai_po_environ_a7fc5b51_grant(request_id,host_id,workspace_id,session_id,caller,generation,target_id,source_id,holder_id,namespace,key,purpose,destination,expires_at,revision,state) VALUES (?,?,'w','s','reports',1,'default','default','holder','test','key','publish','test',?,2,'active')",
        id,
        id,
        Date.now() + 60000,
      ),
    );
  expect(await (await request('/grants')).json()).toEqual({
    grants: [expect.objectContaining({ requestId: host, revision: 2 })],
  });
  const revoke = (id: string, expectedRevision: number) => request('/grants/' + id, 'DELETE', { expectedRevision });
  expect((await revoke('foreign', 2)).status).toBe(409);
  expect((await revoke(host, 1)).status).toBe(409);
  expect(await (await revoke(host, 2)).json()).toMatchObject({ state: 'revoked', revision: 3 });
  expect(await (await request('/grants')).json()).toEqual({ grants: [] });
});

it('reads declared settings and protects each key independently through reset', async () => {
  const { request } = start();
  const declarations = ['a', 'b'].map((key) => ({ key, type: 'boolean' as const, label: key }));
  store.settings.declare('reports', declarations);
  expect(await (await request('/settings')).json()).toEqual({
    declarations: declarations.map((d) => ({ ...d, caller: 'reports' })),
  });
  const path = '/settings/default';
  const input = { caller: 'reports', key: 'a', expectedRevision: 0 };
  expect((await request(path, 'PUT', { ...input, value: 'wrong' })).status).toBe(400);
  expect((await request(path, 'PUT', { ...input, key: 'unknown', value: true })).status).toBe(404);
  for (const key of ['a', 'b'])
    expect(await (await request(path, 'PUT', { ...input, key, value: false })).json()).toEqual({
      revision: 1,
      value: false,
    });
  expect((await request(path, 'DELETE', input)).status).toBe(409);
  expect(await (await request(path, 'DELETE', { ...input, expectedRevision: 1 })).json()).toEqual({ revision: 2 });
  expect((await request(path, 'PUT', { ...input, value: true })).status).toBe(409);
  expect(await (await request(path)).json()).toMatchObject({
    settings: [
      { key: 'a', revision: 2 },
      { key: 'b', revision: 1, value: false },
    ],
  });
});
it('keeps administration on authenticated owner host routes', async () => {
  const { request } = start('session');
  const admin = apiContracts.http.filter(
    (route) =>
      route.path.startsWith('/variables') || route.path.startsWith('/settings') || route.path.startsWith('/grants'),
  );
  expect(admin).toHaveLength(8);
  for (const route of admin) {
    expect(route).toMatchObject({ scope: 'host', authentication: 'owner' });
    expect((await request(route.path.replace('{id}', 'default'), route.method)).status).toBe(404);
  }
});

it('replaces variables atomically, refuses stale revisions and keeps values out of settings', async () => {
  const { request } = start();
  const path = '/variables/default';
  const variables = [
    { name: 'NODE_ENV', value: 'development' },
    { name: 'EMPTY', value: '' },
    { name: 'DEBUG', value: 'literal=$(ignored)\n' + 'x'.repeat(4096) },
  ];
  expect(await (await request(path)).json()).toEqual({ variables: [], revision: 0 });
  const saved = await request(path, 'PUT', { variables, expectedRevision: 0 });
  expect(saved.headers.get('cache-control')).toBe('no-store');
  expect(await saved.json()).toEqual({ variables, revision: 1 });
  expect((await request(path, 'PUT', { variables: [], expectedRevision: 0 })).status).toBe(409);
  expect(await (await request(path)).json()).toEqual({ variables, revision: 1 });
  expect(await (await request('/settings/default')).json()).toEqual({ settings: [] });
  expect((await request('/variables/unknown')).status).toBe(404);
  expect((await request('/variables/unknown', 'PUT', { variables, expectedRevision: 0 })).status).toBe(404);
  expect(await (await request(path, 'PUT', { variables: [], expectedRevision: 1 })).json()).toEqual({
    variables: [],
    revision: 2,
  });
  expect((await request(path, 'PUT', { variables, expectedRevision: 0 })).status).toBe(409);
});

it('rejects unsafe or malformed batches without reflecting values or writing valid rows', async () => {
  const { request } = start();
  const path = '/variables/default';
  const row = { name: 'EXAMPLE', value: 'private-canary' };
  for (const entry of [
    ...[
      'path',
      'LD_PRELOAD',
      'DYLD_INSERT_LIBRARIES',
      'Node_Options',
      'BASH_ENV',
      'PO_HOME',
      'GIT_CONFIG',
      'API_KEY',
      '__proto__',
      'example',
      'ABC=1',
      'x'.repeat(129),
    ].map((name) => ({ name, value: row.value })),
    null,
    { name: 'X', value: 3 },
    { name: 'X', value: 'x\0' },
    { name: 'X', value: 'x'.repeat(8193) },
    { name: 'X', value: '', extra: true },
  ]) {
    const response = await request(path, 'PUT', { variables: [row, entry], expectedRevision: 0 });
    expect(response.status).toBe(400);
    expect(await response.text()).not.toContain(row.value);
  }
  const large = Array.from({ length: 8 }, (_, i) => ({ name: 'X' + i, value: 'x'.repeat(8192) }));
  expect((await request(path, 'PUT', { variables: large, expectedRevision: 0 })).status).toBe(400);
  expect(await (await request(path)).json()).toEqual({ variables: [], revision: 0 });
});
