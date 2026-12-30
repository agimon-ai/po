import {
  CODEX_PROVIDER_ID,
  PO_CODEX_CONNECTOR_SCOPES,
  createProviderCapabilities,
} from '@agimon-ai/po-core/sharedModels';
import { Effect } from 'effect';
import { expect, it, vi } from 'vitest';

import { createChatgptWebSearchClient } from '../../../../layers/web/po-web-search/src/services/chatgptWebSearch';
import { cloudCodexBackend, ownerWebSearch } from '../src/composition/cloudCodexBackend';

it('routes only registered search through the mocked owner, withdrawing on unload', async () => {
  const capabilities = createProviderCapabilities();
  const access =
    'fake.' +
    Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'fixture-account' } })).toString(
      'base64url',
    ) +
    '.token';
  const fetch = vi.fn(async () => Response.json({ output: 'found', secret: access }));
  const rpc = vi.fn((body: string, signal: AbortSignal) =>
    ownerWebSearch(
      'session',
      body,
      {
        read: async () => ({
          type: 'oauth' as const,
          access,
          refresh: 'refresh-token',
          expires: Date.now() + 60000,
          poScopes: PO_CODEX_CONNECTOR_SCOPES,
        }),
      },
      { admitted: async () => true, fetch },
      signal,
    ),
  );
  const backend = cloudCodexBackend(capabilities, rpc);
  const client = createChatgptWebSearchClient({ backend, sessionId: 'session' });
  const search = () => Effect.runPromise(client.search({ commands: { search: 'term' }, access: 'cached' }));
  await expect(search()).rejects.toMatchObject({ authFailure: { kind: 'capability_unavailable' } });
  const unregister = capabilities.requestScopes(CODEX_PROVIDER_ID, PO_CODEX_CONNECTOR_SCOPES, {
    pluginId: '@agimon-ai/po-web-search',
    capability: 'connectors',
  });
  await expect(Effect.runPromise(backend.request({ path: 'other', body: '{}' }))).rejects.toThrow();
  expect(rpc).not.toHaveBeenCalled();
  expect(await search()).toEqual({ output: 'found' });
  expect(fetch).toHaveBeenCalledWith(
    'https://chatgpt.com/backend-api/codex/alpha/search',
    expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer ' + access }) }),
  );
  expect(JSON.stringify(rpc.mock.calls)).not.toContain(access);
  unregister();
  expect(await Effect.runPromise(client.available)).toBe(false);
  await expect(search()).rejects.toThrow();
  expect(rpc).toHaveBeenCalledTimes(1);
});

it('checks each search attempt before RPC without forwarding the guard', async () => {
  const capabilities = createProviderCapabilities();
  capabilities.requestScopes(CODEX_PROVIDER_ID, PO_CODEX_CONNECTOR_SCOPES, {
    pluginId: '@agimon-ai/po-web-search',
    capability: 'connectors',
  });
  const rpc = vi.fn(async () => ({ output: 'found' }));
  const check = vi.fn(() => {});
  const poBeforeSend = vi.fn(async () => check);
  const request = cloudCodexBackend(capabilities, rpc).request({ path: 'alpha/search', body: '{}', poBeforeSend });
  await Effect.runPromise(request);
  expect(check).toHaveBeenCalledBefore(rpc);
  expect(rpc).toHaveBeenCalledWith('{}', expect.any(AbortSignal));
  poBeforeSend.mockRejectedValueOnce(new Error('revoked'));
  await expect(Effect.runPromise(request)).rejects.toThrow();
  check.mockImplementationOnce(() => {
    throw new Error('stale');
  });
  await expect(Effect.runPromise(request)).rejects.toThrow();
  expect(poBeforeSend).toHaveBeenCalledTimes(3);
  expect(rpc).toHaveBeenCalledTimes(1);
});
