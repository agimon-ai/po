import { DatabaseSync } from 'node:sqlite';

import {
  CODEX_PROVIDER_ID,
  PO_CODEX_CONNECTOR_SCOPES,
  createProviderCapabilities,
} from '@agimon-ai/po-core/sharedModels';
import type { Credential } from '@earendil-works/pi-ai';
import { Effect } from 'effect';
import { expect, it, vi } from 'vitest';

import { createChatgptImageClient } from '../../../../layers/web/po-image-gen/src/exports/portable';
import { cloudImageClient, ownerGenerateImage, type CloudImageRequest } from '../src/composition/cloudCodexBackend';
import { createSealedCredentialStore } from '../src/composition/sealedCredentialStore';

const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';
const budget = Buffer.from(image, 'base64').length;
const request = { prompt: 'a tree', correlationId: 'fixture' };
const grant = {
  type: 'oauth' as const,
  access:
    'fixture.' +
    Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'fixture-account' } })).toString(
      'base64url',
    ) +
    '.token',
  refresh: 'fixture-refresh',
  expires: Date.now() + 60000,
  poScopes: PO_CODEX_CONNECTOR_SCOPES,
};
function fixture() {
  const read = vi.fn(async (): Promise<Credential | undefined> => grant);
  const admitted = vi.fn(async () => true);
  const fetch = vi.fn(async () => Response.json({ data: [{ b64_json: image }], secret: grant }));
  const authority = { admitted, fetch, createClient: createChatgptImageClient };
  const rpc = vi.fn((input: CloudImageRequest, maxBytes = budget, signal?: AbortSignal) =>
    ownerGenerateImage(input, maxBytes, { read }, authority, signal),
  );
  return { read, admitted, fetch, rpc };
}
it('requires image registration independently of search and only returns PNG bytes for generation and editing', async () => {
  const capabilities = createProviderCapabilities();
  const { fetch, rpc, read } = fixture();
  const register = (pluginId: string) =>
    capabilities.requestScopes(CODEX_PROVIDER_ID, PO_CODEX_CONNECTOR_SCOPES, { pluginId, capability: 'connectors' });
  register('@agimon-ai/po-web-search');
  const client = cloudImageClient(capabilities, rpc);
  const generate = (input: CloudImageRequest) => Effect.runPromise(client.generatePng(input, budget));
  await expect(generate(request)).rejects.toMatchObject({ authFailure: { kind: 'capability_unavailable' } });
  expect(rpc).not.toHaveBeenCalled();
  const unregister = register('@agimon-ai/po-image-gen');
  for (const limit of [0, -1, 1.5, NaN, 32 * 1024 * 1024 + 1]) {
    await expect(Effect.runPromise(client.generatePng(request, limit))).rejects.toMatchObject({
      authFailure: { kind: 'capability_unavailable' },
    });
  }
  expect(rpc).not.toHaveBeenCalled();
  await expect(Effect.runPromise(client.generatePng(request, budget - 1))).rejects.toMatchObject({
    authFailure: { kind: 'capability_unavailable' },
  });
  expect(rpc).toHaveBeenCalledWith(request, budget - 1, expect.anything());
  for (const images of [[], [{ mimeType: 'image/png', data: image }]]) {
    expect(await generate({ ...request, images })).toEqual(new Uint8Array(Buffer.from(image, 'base64')));
    expect(fetch).toHaveBeenLastCalledWith(
      'https://chatgpt.com/backend-api/codex/images/' + (images.length ? 'edits' : 'generations'),
      expect.anything(),
    );
  }
  read.mockResolvedValueOnce(undefined);
  await expect(generate(request)).rejects.toMatchObject({ authFailure: { kind: 'sign_in_required' } });
  unregister();
  expect(await Effect.runPromise(client.available)).toBe(false);
});
it('fails closed before dispatch without admission, current grants, scope history or valid PNG references', async () => {
  const { read, admitted, rpc, fetch } = fixture();
  expect(await ownerGenerateImage(request, budget, { read })).toBe('capability_unavailable');
  admitted.mockResolvedValueOnce(false);
  expect(await rpc(request)).toBe('capability_unavailable');
  expect(await rpc(request, budget, AbortSignal.abort())).toBe('capability_unavailable');
  for (const limit of [0, -1, 1.5, NaN, 32 * 1024 * 1024 + 1])
    expect(await rpc(request, limit)).toBe('capability_unavailable');
  expect(read).not.toHaveBeenCalled();
  read
    .mockResolvedValueOnce({ ...grant, expires: 0 })
    .mockResolvedValueOnce({ ...grant, poScopes: undefined })
    .mockResolvedValueOnce({ ...grant, poReportedScopes: [] });
  expect(await rpc(request)).toBe('sign_in_required');
  expect(await rpc(request)).toBe('missing_scope');
  expect(await rpc(request)).toBe('missing_scope');
  expect(await rpc({ ...request, images: [{ mimeType: 'image/png', data: 'bad' }] })).toBe('capability_unavailable');
  expect(fetch).not.toHaveBeenCalled();
});
it('discards revoked responses and never relays provider errors or metadata', async () => {
  const { read, admitted, rpc, fetch } = fixture();
  read.mockResolvedValueOnce(grant).mockResolvedValueOnce(undefined);
  expect(await rpc(request)).toBe('sign_in_required');
  read.mockResolvedValueOnce(grant).mockResolvedValueOnce({ ...grant, poReportedScopes: [] });
  expect(await rpc(request)).toBe('missing_scope');
  admitted.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  expect(await rpc(request)).toBe('capability_unavailable');
  fetch.mockResolvedValueOnce(Response.json(grant, { status: 401 })).mockRejectedValueOnce(new Error(grant.access));
  expect(await rpc(request)).toBe('sign_in_required');
  expect(await rpc(request)).toBe('capability_unavailable');
  expect(await rpc(request)).toEqual({ png: new Uint8Array(Buffer.from(image, 'base64')) });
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

function storage() {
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
  return { sql, open };
}

it('requires a separate image grant and cancels only the matching primary session request', async () => {
  const { PoOwnerObject } = await import('../src/composition/poOwnerObject');
  const { sql, open } = storage();
  const ctx = {
    id: { name: 'owner', equals: (id: string) => id === 'owner' },
    storage: { sql, kv: new Map(), get: async () => undefined },
  } as unknown as ConstructorParameters<typeof PoOwnerObject>[0];
  const env = {
    PO_OWNER: { idFromName: (name: string) => name },
    PO_ORG_KEY_WRAP: 'fixture-secret-123456789012345678901234',
  } as unknown as ConstructorParameters<typeof PoOwnerObject>[1];
  let notify!: (signal: AbortSignal) => void;
  const started = new Promise<AbortSignal>((resolve) => {
    notify = resolve;
  });
  const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
    const signal = init!.signal!;
    notify(signal);
    await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
    return Response.json({ data: [{ b64_json: image }] });
  });
  const search = { admittedProfile: vi.fn(async () => 'search'), fetch };
  const disabled = new PoOwnerObject(ctx, env, search);
  sql.exec("INSERT INTO owner_sessions_list VALUES ('session','ws','test','now'), ('other','ws','test','now')");
  await open('owner').modify(CODEX_PROVIDER_ID, async () => grant);
  expect(await disabled.codexGenerateImage('ws', 'session', request, budget)).toBe('capability_unavailable');
  const images = { admittedProfile: vi.fn(async () => 'images'), createClient: createChatgptImageClient };
  const owner = new PoOwnerObject(ctx, env, { ...search, images });
  expect(await owner.codexGenerateImage('ws', 'child', request, budget)).toBe('capability_unavailable');
  expect(images.admittedProfile).not.toHaveBeenCalled();
  const call = () => owner.codexGenerateImage('ws', 'session', request, budget, 'turn');
  const pending = call();
  const upstream = await started;
  expect(await call()).toBe('capability_unavailable');
  owner.cancelCodexRequest('ws', 'other', 'turn');
  expect(upstream.aborted).toBe(false);
  owner.cancelCodexRequest('ws', 'session', 'turn');
  expect(await pending).toBe('capability_unavailable');
  expect(upstream.aborted).toBe(true);
  fetch.mockResolvedValueOnce(Response.json({ data: [{ b64_json: image }] }));
  expect(await call()).toEqual({ png: new Uint8Array(Buffer.from(image, 'base64')) });
  expect(search.admittedProfile).not.toHaveBeenCalled();
}, 10000);

it('binds an image-only network grant to the current starter, tenant and profile', async () => {
  const { PoNetworkObject } = await import('../src/composition/poNetworkObject');
  const { sql, open } = storage();
  const ctx = { id: 'org', storage: { sql, get: async () => undefined } } as unknown as ConstructorParameters<
    typeof PoNetworkObject
  >[0];
  const env = {
    PO_NETWORKS: { idFromName: (name: string) => name },
    PO_ORG_KEY_WRAP: 'fixture-secret-123456789012345678901234',
  } as unknown as ConstructorParameters<typeof PoNetworkObject>[1];
  const { fetch } = fixture();
  const admittedProfile = vi.fn(async () => 'images');
  const owner = new PoNetworkObject(ctx, env, {
    fetch,
    images: { admittedProfile, createClient: createChatgptImageClient },
  });
  const principal = { issuer: 'https://issuer.example', subject: 'person' };
  sql.exec("INSERT INTO cloud_sessions VALUES ('session','ws','test','now')");
  sql.exec("INSERT INTO cloud_session_starters VALUES ('session',?)", JSON.stringify({ ...principal, org: 'org' }));
  await open().modify(CODEX_PROVIDER_ID, async () => grant);
  const call = (org = 'org') => owner.codexGenerateImage(org, 'ws', 'session', request, budget, 'turn');
  await expect(call('other')).rejects.toThrow('Wrong tenant');
  expect(await call()).toBe('capability_unavailable');
  expect(admittedProfile).not.toHaveBeenCalled();
  sql.exec("INSERT INTO cloud_network_state VALUES ('roster',?)", JSON.stringify({ members: [{ principal }] }));
  expect(
    await owner.codexWebSearch('org', 'ws', 'session', JSON.stringify({ id: 'session', commands: { search: 'test' } })),
  ).toBe('capability_unavailable');
  const pending = call();
  owner.cancelCodexRequest('org', 'ws', 'session', 'turn');
  expect(await pending).toBe('capability_unavailable');
  expect(fetch).not.toHaveBeenCalled();
  expect(await call()).toEqual({ png: new Uint8Array(Buffer.from(image, 'base64')) });
  admittedProfile.mockResolvedValueOnce('images').mockResolvedValueOnce('images').mockResolvedValueOnce('other');
  expect(await call()).toBe('capability_unavailable');
  expect(fetch).toHaveBeenCalledTimes(2);
});
