import { DatabaseSync } from 'node:sqlite';

import { CODEX_PROVIDER_ID, PO_CODEX_CONNECTOR_SCOPES } from '@agimon-ai/po-core/sharedModels';
import type { Credential } from '@earendil-works/pi-ai';
import { expect, it, vi } from 'vitest';

import { ownerWebSearch } from '../src/composition/cloudCodexBackend';
import { createSealedCredentialStore } from '../src/composition/sealedCredentialStore';

const access =
  'fixture.' +
  Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct_fixture' } })).toString(
    'base64url',
  ) +
  '.token';
const grant = {
  type: 'oauth' as const,
  access,
  refresh: 'fixture-refresh',
  expires: Date.now() + 3600000,
  poScopes: PO_CODEX_CONNECTOR_SCOPES,
};
const body = JSON.stringify({ id: 'session', commands: { search: 'test' } });
function fixture() {
  const db = new DatabaseSync(':memory:');
  const sql = {
    exec: (query: string, ...args: string[]) => {
      if (!args.length && query.includes(';')) {
        db.exec(query);
        return { toArray: () => [] };
      }
      const rows = db.prepare(query).all(...args);
      return { toArray: () => rows };
    },
  } as unknown as Parameters<typeof createSealedCredentialStore>[0]['sql'];
  const open = (scope = 'org') =>
    createSealedCredentialStore({ scope, secret: 'fixture-secret-123456789012345678901234', sql }).credentials;
  const save = (value: Credential | undefined) =>
    value === undefined ? open().delete(CODEX_PROVIDER_ID) : open().modify(CODEX_PROVIDER_ID, async () => value);
  const fetch = vi.fn(async () =>
    Response.json({ output: 'safe', headers: grant }, { headers: { 'set-cookie': access } }),
  );
  const call = (scope = 'org', admit = true, signal?: AbortSignal) =>
    ownerWebSearch('session', body, open(scope), { admitted: async () => admit, fetch }, signal);
  return { call, save, fetch, open, sql };
}
it('reopens sealed grants, fails closed on logout, expiry, narrower reports and missing history', async () => {
  const { save, call, fetch, open } = fixture();
  expect(await call()).toBe('sign_in_required');
  await save({ type: 'api_key', key: 'not-oauth' });
  expect(await call()).toBe('sign_in_required');
  await save({ ...grant, expires: 0 });
  expect(await call()).toBe('sign_in_required');
  await save({ ...grant, poScopes: undefined });
  expect(await call()).toBe('missing_scope');
  await save({ ...grant, poReportedScopes: ['api.connectors.read'] });
  expect(await call()).toBe('missing_scope');
  await save(grant);
  expect(await call('other-org')).toBe('sign_in_required');
  expect(await call('org', false)).toBe('capability_unavailable');
  expect(await call('org', true, AbortSignal.abort())).toBe('capability_unavailable');
  expect(await ownerWebSearch('other', body, open(), { admitted: async () => true, fetch })).toBe(
    'capability_unavailable',
  );
  expect(await ownerWebSearch('session', body, open())).toBe('capability_unavailable');
  expect(fetch).not.toHaveBeenCalled();
  expect(await call()).toEqual({ output: 'safe' });
  await save(undefined);
  expect(await call()).toBe('sign_in_required');
});
it('discards leaked, oversized, failed and revoked responses', async () => {
  const { save, call, fetch } = fixture();
  await save(grant);
  for (const output of [access, grant.refresh, 'acct_fixture', 'x'.repeat(4194305)]) {
    fetch.mockResolvedValueOnce(Response.json({ output }));
    expect(await call()).toBe('capability_unavailable');
  }
  fetch.mockRejectedValueOnce(new Error(access));
  expect(await call()).toBe('capability_unavailable');
  fetch.mockResolvedValueOnce(Response.json({ error: grant }, { status: 401 }));
  expect(await call()).toBe('sign_in_required');
  fetch.mockImplementationOnce(async () => {
    await save(undefined);
    return Response.json({ output: 'revoked' });
  });
  expect(await call()).toBe('sign_in_required');
});

it('rechecks admission after the fetch and interrupts a pending owner request', async () => {
  const { save, open, fetch } = fixture();
  await save(grant);
  const admitted = vi
    .fn(async () => false)
    .mockResolvedValueOnce(true)
    .mockResolvedValueOnce(true);
  expect(await ownerWebSearch('session', body, open(), { admitted, fetch })).toBe('capability_unavailable');
  const abort = new AbortController();
  let upstream: AbortSignal | undefined;
  const result = await ownerWebSearch(
    'session',
    body,
    open(),
    {
      admitted: async () => true,
      fetch: async (_url, init) => {
        upstream = init?.signal ?? undefined;
        abort.abort();
        return Response.json({ output: 'cancelled' });
      },
    },
    abort.signal,
  );
  expect(result).toBe('capability_unavailable');
  expect(upstream?.aborted).toBe(true);
});

vi.mock('virtual:po-capabilities', () => ({ default: {} }));
vi.mock('../src/composition/poSessionObject', () => ({}));
vi.mock('../src/composition/serverPackages', () => ({ loadPackageResources: async () => undefined }));
vi.mock('virtual:po-host-entry', () => ({}));
vi.mock('virtual:po-plugin-catalog', () => ({ default: { layers: [] } }));
vi.mock('cloudflare:workers', () => ({
  DurableObject: class {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  },
}));

it('binds network DO search to the recorded member and current admitted profile, including after restart', async () => {
  const { PoNetworkObject } = await import('../src/composition/poNetworkObject');
  const { sql, save, fetch } = fixture();
  const ctx = { id: 'org', storage: { sql, get: async () => undefined } } as unknown as ConstructorParameters<
    typeof PoNetworkObject
  >[0];
  const env = {
    PO_NETWORKS: { idFromName: (name: string) => name },
    PO_ORG_KEY_WRAP: 'fixture-secret-123456789012345678901234',
  } as unknown as ConstructorParameters<typeof PoNetworkObject>[1];
  const disabled = new PoNetworkObject(ctx, env);
  const principal = { issuer: 'https://issuer.example', subject: 'person' };
  sql.exec("INSERT INTO cloud_sessions VALUES ('session','ws','test','now')");
  sql.exec("INSERT INTO cloud_session_starters VALUES ('session',?)", JSON.stringify({ ...principal, org: 'org' }));
  await save(grant);
  expect(await disabled.codexWebSearch('org', 'ws', 'session', body)).toBe('capability_unavailable');
  const admittedProfile = vi.fn(async (): Promise<string | undefined> => 'copilot');
  const restart = () => new PoNetworkObject(ctx, env, { admittedProfile, fetch });
  const owner = restart();
  const call = () => owner.codexWebSearch('org', 'ws', 'session', body);
  await expect(owner.codexWebSearch('other', 'ws', 'session', body)).rejects.toThrow('Wrong tenant');
  await expect(owner.codexWebSearch('org', 'other', 'session', body)).rejects.toThrow('Unknown session');
  expect(await call()).toBe('capability_unavailable');
  expect(admittedProfile).not.toHaveBeenCalled();
  sql.exec("INSERT INTO cloud_network_state VALUES ('roster',?)", JSON.stringify({ members: [{ principal }] }));
  admittedProfile.mockResolvedValueOnce(undefined);
  expect(await call()).toBe('capability_unavailable');
  expect(fetch).not.toHaveBeenCalled();
  expect(await call()).toEqual({ output: 'safe' });
  expect(admittedProfile).toHaveBeenCalledWith({ ...principal, org: 'org', workspaceId: 'ws', sessionId: 'session' });
  admittedProfile.mockResolvedValueOnce('copilot').mockResolvedValueOnce('copilot').mockResolvedValueOnce('other');
  expect(await call()).toBe('capability_unavailable');
  sql.exec("DELETE FROM cloud_network_state WHERE name='roster'");
  expect(await restart().codexWebSearch('org', 'ws', 'session', body)).toBe('capability_unavailable');
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('requires explicit owner admission for a self-host session', async () => {
  const { PoOwnerObject } = await import('../src/composition/poOwnerObject');
  const { sql, open, fetch } = fixture();
  const ctx = {
    id: { name: 'owner', equals: (id: string) => id === 'owner' },
    storage: { sql, kv: new Map(), get: async () => undefined },
  } as unknown as ConstructorParameters<typeof PoOwnerObject>[0];
  const env = {
    PO_OWNER: { idFromName: (name: string) => name },
    PO_ORG_KEY_WRAP: 'fixture-secret-123456789012345678901234',
  } as unknown as ConstructorParameters<typeof PoOwnerObject>[1];
  const disabled = new PoOwnerObject(ctx, env);
  sql.exec("INSERT INTO owner_sessions_list VALUES ('session','ws','test','now')");
  await open('owner').modify(CODEX_PROVIDER_ID, async () => grant);
  expect(await disabled.codexWebSearch('ws', 'session', body)).toBe('capability_unavailable');
  const admittedProfile = vi.fn(async () => 'copilot');
  const owner = new PoOwnerObject(ctx, env, { admittedProfile, fetch });
  expect(await owner.codexWebSearch('ws', 'session', body)).toEqual({ output: 'safe' });
  expect(admittedProfile).toHaveBeenCalledWith({
    org: 'owner',
    issuer: 'owner',
    subject: 'owner',
    workspaceId: 'ws',
    sessionId: 'session',
  });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('rechecks owner admission after credential lookup before sending', async () => {
  const { save, open, fetch } = fixture();
  await save(grant);
  const admitted = vi.fn(async () => false).mockResolvedValueOnce(true);
  expect(await ownerWebSearch('session', body, open(), { admitted, fetch })).toBe('capability_unavailable');
  expect(admitted).toHaveBeenCalledTimes(2);
  expect(fetch).not.toHaveBeenCalled();
});
