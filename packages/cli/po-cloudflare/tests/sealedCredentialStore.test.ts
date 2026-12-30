import { DatabaseSync } from 'node:sqlite';

import { createOwnerBackedModelRuntime, createProviderAuthOwner } from '@agimon-ai/po-core/providerAuth';
import type { Credential } from '@earendil-works/pi-ai';
import { openaiCodexProvider } from '@earendil-works/pi-ai/providers/openai-codex';
import { describe, expect, it } from 'vitest';

import {
  createSealedCredentialStore,
  openSecret,
  purgeSealedCredentials,
  sealSecret,
} from '../src/composition/sealedCredentialStore';

type MemorySql = Parameters<typeof purgeSealedCredentials>[0];

const SECRET = 'sealed-store-test-wrap-secret-0123456789';

/** The two calls the store makes on Durable Object SQL, over an in-memory SQLite. */
function memorySql(): MemorySql {
  const db = new DatabaseSync(':memory:');
  return {
    exec: (query: string, ...bindings: (string | number)[]) => {
      const statement = db.prepare(query);
      const rows = /^\s*SELECT/i.test(query) ? statement.all(...bindings) : (statement.run(...bindings), []);
      return { toArray: () => rows };
    },
  } as unknown as MemorySql;
}

const key = (value: string): Credential => ({ type: 'api_key', key: value });

describe('sealed credential store', () => {
  it('round-trips under its AAD and refuses another AAD or wrapping secret', async () => {
    const sealed = await sealSecret(SECRET, 'plaintext', 'po-credential:org-a:openai');
    expect(JSON.stringify(sealed)).not.toContain('plaintext');
    expect(await openSecret(SECRET, sealed, 'po-credential:org-a:openai')).toBe('plaintext');
    await expect(openSecret(SECRET, sealed, 'po-credential:org-b:openai')).rejects.toThrow();
    await expect(openSecret(`${SECRET}-other`, sealed, 'po-credential:org-a:openai')).rejects.toThrow();
    await expect(sealSecret('short', 'plaintext', 'aad')).rejects.toThrow('not configured');
    expect(() => createSealedCredentialStore({ sql: memorySql(), scope: 'org-a', secret: undefined })).toThrow(
      'not configured',
    );
  });

  it('preserves Codex OAuth credentials after reopening encrypted storage and resolves the same access token', async () => {
    const sql = memorySql();
    const credential: Credential = {
      type: 'oauth',
      access: 'fixture-codex-access-token',
      refresh: 'fixture-codex-refresh-token',
      expires: Date.now() + 3_600_000,
      accountId: 'fixture-chatgpt-account',
    };
    const store = createSealedCredentialStore({ sql, scope: 'org-a', secret: SECRET });
    await store.credentials.modify('openai-codex', async () => credential);
    const rows = JSON.stringify(sql.exec('SELECT * FROM provider_credentials').toArray());
    for (const value of [credential.access, credential.refresh, credential.accountId])
      expect(rows).not.toContain(value);

    const reopened = createSealedCredentialStore({ sql, scope: 'org-a', secret: SECRET });
    expect(await reopened.credentials.read('openai-codex')).toEqual(credential);
    const owner = createProviderAuthOwner({
      credentials: reopened.credentials,
      modelsStore: reopened.modelsStore,
      providers: () => [openaiCodexProvider()],
    });
    const session = await createOwnerBackedModelRuntime({
      owner: owner.service,
      providers: () => [openaiCodexProvider()],
    });
    const resolved = await session.getAuth('openai-codex');
    expect(resolved?.auth.apiKey).toBe(credential.access);
    expect(resolved?.source).toBe('OAuth');
    expect(await reopened.credentials.read('openai-codex')).toEqual(credential);
    const snapshot = JSON.stringify(await owner.service.snapshot());
    for (const value of [credential.access, credential.refresh, credential.accountId])
      expect(snapshot).not.toContain(value);
  });
  it('stores only ciphertext, scopes rows by org and purges one org', async () => {
    const sql = memorySql();
    const a = createSealedCredentialStore({ sql, scope: 'org-a', secret: SECRET });
    const b = createSealedCredentialStore({ sql, scope: 'org-b', secret: SECRET });
    await a.credentials.modify('openai', async () => key('sk-a'));
    await b.credentials.modify('openai', async () => key('sk-b'));
    expect(JSON.stringify(sql.exec('SELECT * FROM provider_credentials').toArray())).not.toMatch(/sk-a|sk-b/);
    expect(await a.credentials.read('openai')).toEqual(key('sk-a'));
    expect(await a.credentials.list()).toEqual([{ providerId: 'openai', type: 'api_key' }]);
    // A row moved to another org no longer opens: the AAD names the org.
    sql.exec("DELETE FROM provider_credentials WHERE scope='org-b'");
    sql.exec("UPDATE provider_credentials SET scope='org-b' WHERE scope='org-a'");
    await expect(b.credentials.read('openai')).rejects.toThrow();

    purgeSealedCredentials(sql, 'org-b');
    expect(await b.credentials.read('openai')).toBeUndefined();
  });

  it('serialises modify per provider, keeps the entry when fn returns undefined, and honours abort', async () => {
    const store = createSealedCredentialStore({ sql: memorySql(), scope: 'org-a', secret: SECRET });
    const seen: (string | undefined)[] = [];
    const bump = (next: string) =>
      store.credentials.modify('openai', async (current) => {
        seen.push(current?.type === 'api_key' ? current.key : undefined);
        await new Promise((resolve) => setTimeout(resolve, 5));
        return key(next);
      });
    await Promise.all([bump('one'), bump('two'), bump('three')]);
    // Each write saw the one before it; none interleaved at the crypto awaits.
    expect(seen).toEqual([undefined, 'one', 'two']);

    expect(await store.credentials.modify('openai', async () => undefined)).toEqual(key('three'));
    expect(await store.credentials.read('openai')).toEqual(key('three'));

    const aborted = AbortSignal.abort();
    await expect(store.credentials.modify('openai', async () => key('four'), { signal: aborted })).rejects.toThrow();
    expect(await store.credentials.read('openai')).toEqual(key('three'));
  });

  it('seals model catalogs and keeps custom providers per org', async () => {
    const sql = memorySql();
    const store = createSealedCredentialStore({ sql, scope: 'org-a', secret: SECRET });
    const entry = { fetchedAt: 1, models: [] } as unknown as Parameters<typeof store.modelsStore.write>[1];
    await store.modelsStore.write('openrouter', entry);
    expect(await store.modelsStore.read('openrouter')).toEqual(entry);
    expect(store.readCustomProviders()).toEqual([]);
    const custom = [
      { id: 'mine', name: 'Mine', baseUrl: 'https://llm.example/v1', api: 'openai-completions' as const, models: [] },
    ];
    store.writeCustomProviders(custom);
    expect(store.readCustomProviders()).toEqual(custom);
    expect(createSealedCredentialStore({ sql, scope: 'org-b', secret: SECRET }).readCustomProviders()).toEqual([]);
  });

  it('keeps model tiers per org and purges them with the org', () => {
    const sql = memorySql();
    const store = createSealedCredentialStore({ sql, scope: 'org-a', secret: SECRET });
    expect(store.readModelTiers()).toEqual({});
    const tiers = { fast: { models: ['a/fast:low'], thinking: 'minimal' as const }, strong: { models: ['c/strong'] } };
    store.writeModelTiers(tiers);
    expect(store.readModelTiers()).toEqual(tiers);
    expect(createSealedCredentialStore({ sql, scope: 'org-b', secret: SECRET }).readModelTiers()).toEqual({});
    purgeSealedCredentials(sql, 'org-a');
    expect(store.readModelTiers()).toEqual({});
  });

  it('keeps default thinking level per org, clears it, and purges it with the org', () => {
    const sql = memorySql();
    const store = createSealedCredentialStore({ sql, scope: 'org-a', secret: SECRET });
    expect(store.readDefaultThinking()).toBeUndefined();
    store.writeDefaultThinking('high');
    expect(store.readDefaultThinking()).toBe('high');
    expect(createSealedCredentialStore({ sql, scope: 'org-b', secret: SECRET }).readDefaultThinking()).toBeUndefined();
    store.writeDefaultThinking(undefined);
    expect(store.readDefaultThinking()).toBeUndefined();
    store.writeDefaultThinking('low');
    purgeSealedCredentials(sql, 'org-a');
    expect(store.readDefaultThinking()).toBeUndefined();
  });
});
