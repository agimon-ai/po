/**
 * OAuth Token Store
 *
 * DESIGN PATTERNS:
 * - Strategy pattern: `TokenStore` is pluggable so hosts can swap the backing store
 * - Entries are bound to the server URL they were issued for
 *
 * CODING STANDARDS:
 * - Persist secrets with owner-only permissions
 * - Never return a credential for a URL other than the one it was issued for
 *
 * AVOID:
 * - Logging token material
 * - Widening file permissions for convenience
 */

import type {
  OAuthDiscoveryState,
  StoredOAuthClientInformation,
  StoredOAuthTokens,
} from '@modelcontextprotocol/client';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import { lock } from 'proper-lockfile';

import { type ProxyHostService, requireProxyHost } from '../host';
import type { LoggerLike } from '../services/logger';

/**
 * Everything persisted for one downstream server's OAuth session.
 * @property serverUrl - URL the credentials were issued for; a change invalidates them
 * @property tokens - Access/refresh tokens as returned by the authorization server
 * @property clientInformation - Result of dynamic client registration, when used
 * @property codeVerifier - PKCE verifier, retained only between redirect and exchange
 */
export interface AuthEntry {
  /** From an issuer-aware verifier, never decoded token claims or Vault ownership. */
  verifiedIdentity?: { issuer: string; subject: string };
  serverUrl?: string;
  tokens?: StoredOAuthTokens;
  clientInformation?: StoredOAuthClientInformation;
  codeVerifier?: string;
  discoveryState?: OAuthDiscoveryState;
  generation?: number;
  updatedAt?: number;
  expiresAt?: number;
}

/**
 * Pluggable persistence for OAuth credentials.
 *
 * The file implementation encrypts entries with a separate owner-only key file.
 * When secure storage is unavailable it retains credentials only in memory.
 */
export interface TokenStore {
  read(serverName: string): Promise<AuthEntry | undefined>;
  write(serverName: string, entry: AuthEntry): Promise<void>;
  clear(serverName: string): Promise<void>;
  readonly isDegraded?: boolean;
  /** Keeps authorization-code rendezvous in memory too, independent of module identity. */
  readonly isEphemeral?: boolean;
  /** Return an isolated draft, never the active grant. */
  beginLogin?(serverName: string, serverUrl: string, signal?: AbortSignal): Promise<LoginTokenStore>;
  /** Resolve and serialize against the actual holder; operation receives a dedicated handle. */
  withRefresh?<T>(
    serverName: string,
    serverUrl: string,
    operation: (store: TokenStore) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T>;
  /** Dedicated refresh handle only. Fence redemption durably before sending the request. */
  beforeRefresh?(): Promise<void>;
  withLock?<T>(serverName: string, operation: () => Promise<T>, signal?: AbortSignal): Promise<T>;
}

export interface LoginTokenStore extends TokenStore {
  assertCurrent(): Promise<void>;
  /** Revalidate authority, target and revision atomically with publication. */
  commit(): Promise<void>;
  cancel(): void;
}

const localLocks = new WeakMap<TokenStore, Map<string, Promise<void>>>();

/** Serialize a complete SDK auth transaction, not individual persistence callbacks. */
export async function withTokenStoreLock<T>(
  store: TokenStore,
  serverName: string,
  operation: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (store.withLock) return store.withLock(serverName, operation, signal);
  return withLocalLock(store, serverName, operation, signal);
}

async function withLocalLock<T>(
  store: TokenStore,
  serverName: string,
  operation: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  let locks = localLocks.get(store);
  if (!locks) localLocks.set(store, (locks = new Map()));
  const previous = locks.get(serverName) ?? Promise.resolve();
  const gate = Deferred.makeUnsafe<void>();
  const current = Effect.runPromise(Deferred.await(gate));
  locks.set(serverName, current);
  await previous;
  try {
    signal?.throwIfAborted();
    return await operation();
  } finally {
    Deferred.doneUnsafe(gate, Exit.void);
    if (locks.get(serverName) === current) locks.delete(serverName);
  }
}

/** Default location for the file-backed store. */
export function getDefaultTokenStoreDir(host?: ProxyHostService): string {
  const resolvedHost = requireProxyHost(host);
  return resolvedHost.path.join(resolvedHost.homeDirectory(), '.mcp-proxy', 'oauth');
}

/**
 * Derive an opaque filename for a server.
 *
 * Server names come from user configuration and can contain path separators, so they
 * are hashed rather than interpolated into a path.
 * @param serverName - Configured MCP server name
 * @returns Filesystem-safe identifier
 */
function accountFor(serverName: string, host: ProxyHostService): string {
  return `sha256-${host.crypto.sha256Hex(serverName)}`;
}

const KEY_FILE = 'key.bin';
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

/** AES-256-GCM authenticated ciphertext; tokens are never written as JSON plaintext. */
interface EncryptedEntry {
  version: 1;
  iv: string;
  tag: string;
  ciphertext: string;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function encrypt(entry: AuthEntry, key: Uint8Array, host: ProxyHostService): EncryptedEntry {
  const iv = host.crypto.randomBytes(IV_BYTES);
  const { ciphertext, tag } = host.crypto.encryptAes256Gcm(JSON.stringify(entry), key, iv);
  return {
    version: 1,
    iv: bytesToBase64(iv),
    tag,
    ciphertext,
  };
}

function decrypt(raw: string, key: Uint8Array, host: ProxyHostService): AuthEntry {
  const value: unknown = JSON.parse(raw);
  if (
    !value ||
    typeof value !== 'object' ||
    !('version' in value) ||
    value.version !== 1 ||
    !('iv' in value) ||
    typeof value.iv !== 'string' ||
    !('tag' in value) ||
    typeof value.tag !== 'string' ||
    !('ciphertext' in value) ||
    typeof value.ciphertext !== 'string'
  ) {
    throw new Error('Invalid encrypted OAuth credential format.');
  }
  const iv = Uint8Array.from(atob(value.iv), (byte) => byte.charCodeAt(0));
  const tag = Uint8Array.from(atob(value.tag), (byte) => byte.charCodeAt(0));
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) throw new Error('Invalid OAuth credential nonce or tag.');
  const plaintext: unknown = JSON.parse(host.crypto.decryptAes256Gcm(value.ciphertext, key, iv, tag));
  if (!plaintext || typeof plaintext !== 'object' || Array.isArray(plaintext)) {
    throw new Error('Invalid OAuth credential entry.');
  }
  return plaintext as AuthEntry;
}

/** File-backed encrypted token store with a per-directory owner-only key. */
export class FileTokenStore implements TokenStore {
  private readonly baseDir: string;
  private readonly fallback = new MemoryTokenStore();
  private unavailable = false;
  private readonly host?: ProxyHostService;
  private readonly logger?: LoggerLike;

  constructor(baseDir?: string, host?: ProxyHostService, logger?: LoggerLike) {
    this.host = host;
    this.baseDir = baseDir ?? getDefaultTokenStoreDir(host);
    this.logger = logger;
  }

  get isDegraded(): boolean {
    return this.unavailable;
  }

  async withLock<T>(serverName: string, operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return withLocalLock(
      this,
      serverName,
      async () => {
        if (this.unavailable) return operation();
        // Fail closed when durable credentials cannot be locked. Never spend a rotating
        // refresh token without serialization merely because another process owns the lock.
        await this.key();
        const release = await lock(this.pathFor(serverName), {
          realpath: false,
          retries: { retries: 100, minTimeout: 50, maxTimeout: 100, factor: 1 },
          stale: 30000,
        });
        try {
          signal?.throwIfAborted();
          return await operation();
        } finally {
          await release();
        }
      },
      signal,
    );
  }

  private pathFor(serverName: string): string {
    const host = requireProxyHost(this.host);
    return host.path.join(this.baseDir, `${accountFor(serverName, host)}.json`);
  }

  /** Never follow a symlink, use a key with loose permissions or change another user's directory. */
  private async key(): Promise<Uint8Array> {
    const host = requireProxyHost(this.host);
    await host.fs.mkdir(this.baseDir, { recursive: true, mode: 0o700 });
    const directory = await host.fs.lstat(this.baseDir);
    if (!directory.isDirectory() || directory.uid !== host.process.getuid?.()) {
      throw new Error('OAuth credential directory is not owned by this user.');
    }
    await host.fs.chmod(this.baseDir, 0o700);
    const keyPath = host.path.join(this.baseDir, KEY_FILE);
    let handle;
    try {
      handle = await host.fs.open(keyPath, 'wx', 0o600);
      await handle.writeFile(host.crypto.randomBytes(KEY_BYTES));
      await handle.close();
      handle = undefined;
    } catch (error) {
      if (handle) await handle.close();
      if ((error as { code?: string }).code !== 'EEXIST') throw error;
    }
    const info = await host.fs.lstat(keyPath);
    if (!info.isFile() || info.isSymbolicLink() || info.uid !== host.process.getuid?.() || (info.mode & 0o077) !== 0) {
      throw new Error('OAuth encryption key is not an owner-only regular file.');
    }
    const key = new Uint8Array(await host.fs.readFile(keyPath));
    if (key.length !== KEY_BYTES) throw new Error('Invalid OAuth encryption key.');
    const after = await host.fs.lstat(keyPath);
    if (after.ino !== info.ino || (after.mode & 0o077) !== 0)
      throw new Error('OAuth encryption key changed during read.');
    return key;
  }

  async read(serverName: string): Promise<AuthEntry | undefined> {
    const memory = await this.fallback.read(serverName);
    if (memory) return memory;
    if (this.unavailable) return undefined;
    try {
      const key = await this.key();
      const path = this.pathFor(serverName);
      const host = requireProxyHost(this.host);
      const info = await host.fs.lstat(path);
      if (
        !info.isFile() ||
        info.isSymbolicLink() ||
        info.uid !== host.process.getuid?.() ||
        (info.mode & 0o077) !== 0
      ) {
        throw new Error('OAuth credential file is not owner-only.');
      }
      const raw = await host.fs.readFile(path, 'utf8');
      const after = await host.fs.lstat(path);
      if (after.ino !== info.ino || (after.mode & 0o077) !== 0) return undefined;
      return decrypt(raw, key, host);
    } catch (error) {
      if ((error as { code?: string } | null)?.code !== 'ENOENT') {
        this.logger?.warn('Stored OAuth credentials could not be read; treating the session as unauthenticated.');
      }
      // Unreadable, tampered, or legacy plaintext credentials are not authenticated.
      return undefined;
    }
  }

  async write(serverName: string, entry: AuthEntry): Promise<void> {
    if (this.unavailable) {
      await this.fallback.write(serverName, entry);
      return;
    }
    try {
      const key = await this.key();
      const path = this.pathFor(serverName);
      const host = requireProxyHost(this.host);
      const temporary = host.path.join(
        this.baseDir,
        `.${accountFor(serverName, host)}-${bytesToHex(host.crypto.randomBytes(12))}.tmp`,
      );
      const handle = await host.fs.open(temporary, 'wx', 0o600);
      try {
        await handle.writeFile(JSON.stringify(encrypt(entry, key, host)));
      } catch (error) {
        await handle.close();
        await host.fs.rm(temporary, { force: true });
        throw error;
      }
      await handle.close();
      try {
        await host.fs.rename(temporary, path);
      } catch (error) {
        await host.fs.rm(temporary, { force: true });
        throw error;
      }
      await this.fallback.clear(serverName);
    } catch {
      // Never use older on-disk credentials after switching to memory-only mode.
      this.logger?.warn(
        '[oauth] Secure credential storage is unavailable; credentials are memory-only for this process.',
      );
      this.unavailable = true;
      await this.fallback.write(serverName, entry);
    }
  }

  async clear(serverName: string): Promise<void> {
    await this.fallback.clear(serverName);
    await requireProxyHost(this.host).fs.rm(this.pathFor(serverName), { force: true });
  }
}

/**
 * In-memory token store, for tests and ephemeral runtimes.
 */
export class MemoryTokenStore implements TokenStore {
  readonly isEphemeral = true;
  private readonly entries = new Map<string, AuthEntry>();

  async read(serverName: string): Promise<AuthEntry | undefined> {
    return this.entries.get(serverName);
  }

  async write(serverName: string, entry: AuthEntry): Promise<void> {
    this.entries.set(serverName, entry);
  }

  async clear(serverName: string): Promise<void> {
    this.entries.delete(serverName);
  }
}

/**
 * Read the tokens for a server, enforcing the URL binding.
 *
 * Credentials are issued for one endpoint. If configuration later repoints the server
 * at a different URL, the stored tokens must not be replayed against the new host.
 * @param store - Backing store
 * @param serverName - Configured MCP server name
 * @param serverUrl - URL the caller is about to connect to
 * @returns The stored entry when it matches the URL, otherwise undefined
 */
export async function readAuthEntryForUrl(
  store: TokenStore,
  serverName: string,
  serverUrl: string,
): Promise<AuthEntry | undefined> {
  const entry = await store.read(serverName);
  if (!entry || entry.serverUrl !== serverUrl) {
    return undefined;
  }
  return entry;
}
