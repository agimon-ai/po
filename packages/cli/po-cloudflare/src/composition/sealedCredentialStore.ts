// A deployment target's provider credentials in Durable Object SQL, sealed like every other org secret.
import type { PoCustomProviderDefinition, PoModelTier, PoModelTiers } from '@agimon-ai/po-core/platform';
import type { Credential, CredentialStore, ModelsStore, ModelsStoreEntry } from '@earendil-works/pi-ai';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

interface Sealed {
  iv: number[];
  ciphertext: number[];
}

/** A secret under a fresh data key; both halves are bound to the same AAD. */
export interface SealedSecret {
  wrapped: string;
  sealed: string;
}

async function seal(key: CryptoKey, plaintext: Uint8Array, aad: string): Promise<Sealed> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: encoder.encode(aad) },
    key,
    plaintext,
  );
  return { iv: [...iv], ciphertext: [...new Uint8Array(ciphertext)] };
}

async function open(key: CryptoKey, value: Sealed, aad: string): Promise<ArrayBuffer> {
  return crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: new Uint8Array(value.iv), additionalData: encoder.encode(aad) },
    key,
    new Uint8Array(value.ciphertext),
  );
}

function requireSecret(secret: string | undefined): string {
  if (!secret || secret.length < 32) throw new Error('Org key wrapping secret is not configured');
  return secret;
}

async function wrappingKey(secret: string | undefined): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    await crypto.subtle.digest('SHA-256', encoder.encode(requireSecret(secret))),
    'AES-GCM',
    false,
    ['encrypt', 'decrypt'],
  );
}

/** Seals `plaintext` under a fresh data key wrapped by the `PO_ORG_KEY_WRAP` secret, both bound to `aad`. */
export async function sealSecret(secret: string | undefined, plaintext: string, aad: string): Promise<SealedSecret> {
  const wrap = await wrappingKey(secret);
  // A fresh data key on each replacement also makes interrupted writes harmless.
  const raw = crypto.getRandomValues(new Uint8Array(32));
  const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt']);
  return {
    wrapped: JSON.stringify(await seal(wrap, raw, aad)),
    sealed: JSON.stringify(await seal(key, encoder.encode(plaintext), aad)),
  };
}

export async function openSecret(secret: string | undefined, row: SealedSecret, aad: string): Promise<string> {
  const raw = await open(await wrappingKey(secret), JSON.parse(row.wrapped) as Sealed, aad);
  const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
  return decoder.decode(await open(key, JSON.parse(row.sealed) as Sealed, aad));
}

export interface SealedCredentialStoreOptions {
  readonly sql: SqlStorage;
  /** The deployment target the rows belong to: the org on hosted Po. Part of every AAD. */
  readonly scope: string;
  /** `PO_ORG_KEY_WRAP`. */
  readonly secret: string | undefined;
}

export interface SealedCredentialStore {
  readonly credentials: CredentialStore;
  readonly modelsStore: ModelsStore;
  readCustomProviders(): PoCustomProviderDefinition[];
  writeCustomProviders(definitions: readonly PoCustomProviderDefinition[]): void;
  /** The model sessions start on when they ask for none, as `provider/id`. Not a secret, so not sealed. */
  readDefaultModel(): string | undefined;
  writeDefaultModel(model: string | undefined): void;
  /** The models pinned to the top of the picker, as ordered `provider/id` refs. Not a secret, so not sealed. */
  readPinnedModels(): string[];
  writePinnedModels(models: readonly string[]): void;
  /** The background model tiers. Not a secret, so not sealed. */
  readModelTiers(): PoModelTiers;
  writeModelTiers(tiers: PoModelTiers): void;
  /** The default thinking level new sessions start at. Not a secret, so not sealed. */
  readDefaultThinking(): string | undefined;
  writeDefaultThinking(level: string | undefined): void;
  /** The tier new sessions start on, ahead of the default model. Not a secret, so not sealed. */
  readDefaultTier(): PoModelTier | undefined;
  writeDefaultTier(tier: PoModelTier | undefined): void;
}

/** Drops every provider row of `scope`, for an org purge. */
export function purgeSealedCredentials(sql: SqlStorage, scope: string): void {
  createTables(sql);
  sql.exec('DELETE FROM provider_credentials WHERE scope=?', scope);
  sql.exec('DELETE FROM provider_models WHERE scope=?', scope);
  sql.exec('DELETE FROM provider_custom WHERE scope=?', scope);
  sql.exec('DELETE FROM provider_default WHERE scope=?', scope);
  sql.exec('DELETE FROM provider_pinned WHERE scope=?', scope);
  sql.exec('DELETE FROM provider_tiers WHERE scope=?', scope);
  sql.exec('DELETE FROM provider_thinking WHERE scope=?', scope);
  sql.exec('DELETE FROM provider_default_tier WHERE scope=?', scope);
}

function createTables(sql: SqlStorage): void {
  sql.exec(
    'CREATE TABLE IF NOT EXISTS provider_credentials (scope TEXT NOT NULL, provider TEXT NOT NULL, type TEXT NOT NULL, wrapped TEXT NOT NULL, sealed TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (scope, provider))',
  );
  // Catalogs may carry provider headers, so they are sealed too.
  sql.exec(
    'CREATE TABLE IF NOT EXISTS provider_models (scope TEXT NOT NULL, provider TEXT NOT NULL, wrapped TEXT NOT NULL, sealed TEXT NOT NULL, PRIMARY KEY (scope, provider))',
  );
  sql.exec('CREATE TABLE IF NOT EXISTS provider_custom (scope TEXT PRIMARY KEY, doc TEXT NOT NULL)');
  sql.exec('CREATE TABLE IF NOT EXISTS provider_default (scope TEXT PRIMARY KEY, model TEXT NOT NULL)');
  sql.exec('CREATE TABLE IF NOT EXISTS provider_pinned (scope TEXT PRIMARY KEY, doc TEXT NOT NULL)');
  sql.exec('CREATE TABLE IF NOT EXISTS provider_tiers (scope TEXT PRIMARY KEY, doc TEXT NOT NULL)');
  sql.exec('CREATE TABLE IF NOT EXISTS provider_thinking (scope TEXT PRIMARY KEY, level TEXT NOT NULL)');
  sql.exec('CREATE TABLE IF NOT EXISTS provider_default_tier (scope TEXT PRIMARY KEY, tier TEXT NOT NULL)');
}

/**
 * pi-ai stores over the object's SQL. Writes are serialised per provider here, because a Durable Object
 * interleaves requests at every `await` (the crypto calls included).
 */
export function createSealedCredentialStore(options: SealedCredentialStoreOptions): SealedCredentialStore {
  const { sql, scope, secret } = options;
  // Refuse up front, so a target without the secret never offers a key form it cannot seal.
  requireSecret(secret);
  createTables(sql);
  const credentialAad = (provider: string) => `po-credential:${scope}:${provider}`;
  const modelsAad = (provider: string) => `po-models:${scope}:${provider}`;

  const read = async (provider: string): Promise<Credential | undefined> => {
    const row = sql
      .exec<{ wrapped: string; sealed: string }>(
        'SELECT wrapped,sealed FROM provider_credentials WHERE scope=? AND provider=?',
        scope,
        provider,
      )
      .toArray()[0];
    return row ? (JSON.parse(await openSecret(secret, row, credentialAad(provider))) as Credential) : undefined;
  };

  const queues = new Map<string, Promise<unknown>>();
  const serialised = <T>(provider: string, signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> => {
    const run = (queues.get(provider) ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => {
        signal?.throwIfAborted();
        return work();
      });
    queues.set(provider, run);
    void run.then(
      () => queues.get(provider) === run && queues.delete(provider),
      () => queues.get(provider) === run && queues.delete(provider),
    );
    return run;
  };

  const credentials: CredentialStore = {
    read,
    list: async () =>
      sql
        .exec<{ provider: string; type: Credential['type'] }>(
          'SELECT provider,type FROM provider_credentials WHERE scope=? ORDER BY provider',
          scope,
        )
        .toArray()
        .map((row) => ({ providerId: row.provider, type: row.type })),
    modify: (provider, fn, operation) =>
      serialised(provider, operation?.signal, async () => {
        const current = await read(provider);
        const next = await fn(current);
        if (next === undefined) return current;
        const { wrapped, sealed } = await sealSecret(secret, JSON.stringify(next), credentialAad(provider));
        sql.exec(
          'INSERT OR REPLACE INTO provider_credentials (scope,provider,type,wrapped,sealed,updated_at) VALUES (?,?,?,?,?,?)',
          scope,
          provider,
          next.type,
          wrapped,
          sealed,
          Date.now(),
        );
        return next;
      }),
    delete: (provider, operation) =>
      serialised(provider, operation?.signal, async () => {
        sql.exec('DELETE FROM provider_credentials WHERE scope=? AND provider=?', scope, provider);
      }),
  };

  const modelsStore: ModelsStore = {
    read: async (provider) => {
      const row = sql
        .exec<{ wrapped: string; sealed: string }>(
          'SELECT wrapped,sealed FROM provider_models WHERE scope=? AND provider=?',
          scope,
          provider,
        )
        .toArray()[0];
      return row ? (JSON.parse(await openSecret(secret, row, modelsAad(provider))) as ModelsStoreEntry) : undefined;
    },
    write: async (provider, entry) => {
      const { wrapped, sealed } = await sealSecret(secret, JSON.stringify(entry), modelsAad(provider));
      sql.exec(
        'INSERT OR REPLACE INTO provider_models (scope,provider,wrapped,sealed) VALUES (?,?,?,?)',
        scope,
        provider,
        wrapped,
        sealed,
      );
    },
    delete: async (provider) => {
      sql.exec('DELETE FROM provider_models WHERE scope=? AND provider=?', scope, provider);
    },
  };

  return {
    credentials,
    modelsStore,
    readCustomProviders: () => {
      const row = sql.exec<{ doc: string }>('SELECT doc FROM provider_custom WHERE scope=?', scope).toArray()[0];
      return row ? (JSON.parse(row.doc) as PoCustomProviderDefinition[]) : [];
    },
    writeCustomProviders: (definitions) => {
      sql.exec('INSERT OR REPLACE INTO provider_custom (scope,doc) VALUES (?,?)', scope, JSON.stringify(definitions));
    },
    readDefaultModel: () =>
      sql.exec<{ model: string }>('SELECT model FROM provider_default WHERE scope=?', scope).toArray()[0]?.model,
    writeDefaultModel: (model) => {
      if (model === undefined) sql.exec('DELETE FROM provider_default WHERE scope=?', scope);
      else sql.exec('INSERT OR REPLACE INTO provider_default (scope,model) VALUES (?,?)', scope, model);
    },
    readPinnedModels: () => {
      const row = sql.exec<{ doc: string }>('SELECT doc FROM provider_pinned WHERE scope=?', scope).toArray()[0];
      return row ? (JSON.parse(row.doc) as string[]) : [];
    },
    writePinnedModels: (models) => {
      sql.exec('INSERT OR REPLACE INTO provider_pinned (scope,doc) VALUES (?,?)', scope, JSON.stringify(models));
    },
    readModelTiers: () => {
      const row = sql.exec<{ doc: string }>('SELECT doc FROM provider_tiers WHERE scope=?', scope).toArray()[0];
      return row ? (JSON.parse(row.doc) as PoModelTiers) : {};
    },
    writeModelTiers: (tiers) => {
      sql.exec('INSERT OR REPLACE INTO provider_tiers (scope,doc) VALUES (?,?)', scope, JSON.stringify(tiers));
    },
    readDefaultThinking: () =>
      sql.exec<{ level: string }>('SELECT level FROM provider_thinking WHERE scope=?', scope).toArray()[0]?.level,
    writeDefaultThinking: (level) => {
      if (level === undefined) sql.exec('DELETE FROM provider_thinking WHERE scope=?', scope);
      else sql.exec('INSERT OR REPLACE INTO provider_thinking (scope,level) VALUES (?,?)', scope, level);
    },
    readDefaultTier: () =>
      sql.exec<{ tier: PoModelTier }>('SELECT tier FROM provider_default_tier WHERE scope=?', scope).toArray()[0]?.tier,
    writeDefaultTier: (tier) => {
      if (tier === undefined) sql.exec('DELETE FROM provider_default_tier WHERE scope=?', scope);
      else sql.exec('INSERT OR REPLACE INTO provider_default_tier (scope,tier) VALUES (?,?)', scope, tier);
    },
  };
}
