import { Bytes, Effect, Exit, Result } from 'effect';
import { Base64, Hex } from 'effect/encoding';

import {
  VAULT_CHECK_AAD,
  VAULT_CHECK_PLAINTEXT,
  VAULT_ID_BYTES,
  VAULT_INIT_LEASE,
  VAULT_KEY_BYTES,
  VAULT_KEY_LOST_NOTICE,
  VAULT_KEYRING_ACCOUNT_PREFIX,
  VAULT_LEASE_JITTER_MS,
  VAULT_LEASE_POLL_MS,
  VAULT_LEASE_RENEW_MS,
  VAULT_LEASE_TTL_MS,
  VAULT_LEASE_WAIT_MS,
  VAULT_META_CHECK,
  VAULT_META_ID,
} from '../../constants/vault';
import { VaultError } from '../../dataTypes/VaultError';
import { renewLease } from '../leaseRenewal';
import { open, packBox, randomKey, seal, unpackBox } from '../vaultCrypto';
import type { SealedBox } from '../vaultCrypto/type';
import { asVaultError, assertEntryName, assertRevision, serializeValue } from '../vaultRules';
import { storage } from './storage';
import type {
  CreateVaultOptions,
  VaultDeleteOptions,
  VaultHandle,
  VaultKeyring,
  VaultLease,
  VaultPutOptions,
  VaultRecord,
  VaultValue,
} from './type';

interface EntryRow {
  removal_id: string | null;
  undo_until: number | null;
  redeeming: number;
  revision: number;
  updated_at: number;
  iv: Uint8Array;
  tag: Uint8Array;
  ciphertext: Uint8Array;
}

interface Fence {
  readonly owner: string;
  readonly signal: AbortSignal;
}

interface LoadedKey {
  readonly key: Uint8Array;
  /** The `dek_check` bytes this key was proven against. */
  readonly check: Uint8Array;
}

interface Candidate {
  readonly source: 'keyring' | 'file';
  readonly key: Uint8Array;
}

interface Gathered {
  readonly candidates: readonly Candidate[];
  readonly keyring: VaultKeyring | null;
  readonly keyringFailed: boolean;
  readonly fileFailed: boolean;
}

function entryAad(namespace: string, key: string): string {
  return `${namespace}\0${key}`;
}

function boxOf(row: EntryRow): SealedBox {
  return { iv: row.iv, tag: row.tag, ciphertext: row.ciphertext };
}

async function provesKey(key: Uint8Array, check: Uint8Array): Promise<boolean> {
  const box = unpackBox(check);
  return box !== undefined && (await open(key, box, VAULT_CHECK_AAD)) === VAULT_CHECK_PLAINTEXT;
}

function isBusy(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false;
  const code = 'errcode' in error ? error.errcode : undefined;
  // SQLITE_BUSY and SQLITE_LOCKED.
  if (code === 5 || code === 6) return true;
  return error instanceof Error && /database (?:table )?is locked|SQLITE_BUSY/u.test(error.message);
}

/**
 * The vault on po-db: AES-256-GCM rows in `vault_entries` under one data-encryption key kept in
 * the OS keyring or, without one, in an owner-only `key.bin`.
 *
 * Short transactions fence local mutations. No transaction spans a network call. Cross-process work that must span one goes through
 * `withLock`, a lease row with a TTL.
 */
export function createVault(options: CreateVaultOptions): VaultHandle {
  const { database, directory, keyFiles, onNotice } = options;
  const now = options.now ?? Date.now;
  const leaseTtlMs = options.leaseTtlMs ?? VAULT_LEASE_TTL_MS;
  const leaseRenewMs = options.leaseRenewMs ?? VAULT_LEASE_RENEW_MS;
  const leaseWaitMs = options.leaseWaitMs ?? VAULT_LEASE_WAIT_MS;
  const renewals = new Set<AbortController>();
  let loaded: Promise<LoadedKey> | undefined;
  let keyringModule: Promise<VaultKeyring | null> | undefined;
  let backend: 'keyring' | 'file' | undefined;
  let closed = false;
  let notified = false;

  async function guarded<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      throw asVaultError(error);
    }
  }

  const storeRows = storage(database);
  const { leaseName } = storeRows;
  async function keyringAccount(): Promise<string> {
    await storeRows.insertMeta(VAULT_META_ID, crypto.getRandomValues(new Uint8Array(VAULT_ID_BYTES)));
    const id = await storeRows.readMeta(VAULT_META_ID);
    if (id === undefined) throw new VaultError({ code: 'unavailable' });
    return `${VAULT_KEYRING_ACCOUNT_PREFIX}${Hex.encode(id)}`;
  }

  async function gather(account: string): Promise<Gathered> {
    keyringModule ??= options.keyring().catch(() => null);
    const keyring = await keyringModule;
    const candidates: Candidate[] = [];
    let keyringFailed = false;
    let fileFailed = false;
    if (keyring !== null) {
      try {
        const password = await keyring.getPassword(account);
        if (password !== null) {
          const key = Result.getOrThrow(Base64.decodeLenient(password));
          if (key.length === VAULT_KEY_BYTES) candidates.push({ source: 'keyring', key });
          else keyringFailed = true;
        }
      } catch {
        // A failed read is not a missing key. blocked() protects an existing vault from rekeying.
        keyringFailed = true;
      }
    }
    try {
      const key = await keyFiles.readKeyFile(directory);
      if (key !== undefined) candidates.push({ source: 'file', key });
    } catch {
      // Recheck under the initialization lease. A persistent failure forbids creating a replacement.
      fileFailed = true;
    }
    return { candidates, keyring, keyringFailed, fileFailed };
  }

  /** The first candidate that decrypts `dek_check`, seeding the check from the first candidate when there is none. */
  async function pick(gathered: Gathered): Promise<LoadedKey | undefined> {
    let check = await storeRows.readMeta(VAULT_META_CHECK);
    if (check === undefined) {
      if (await storeRows.missingCheck()) throw new VaultError({ code: 'corrupt' });
      const first = gathered.candidates[0];
      if (first === undefined) return undefined;
      await storeRows.insertMeta(
        VAULT_META_CHECK,
        packBox(await seal(first.key, VAULT_CHECK_PLAINTEXT, VAULT_CHECK_AAD)),
      );
      check = await storeRows.readMeta(VAULT_META_CHECK);
      if (check === undefined) return undefined;
    }
    for (const candidate of gathered.candidates) {
      if (!(await provesKey(candidate.key, check))) continue;
      backend = candidate.source;
      return { key: candidate.key, check };
    }
    return undefined;
  }

  /**
   * A source that failed may still hold the real key, so no new key replaces it. A throwing
   * keyring only blocks once a check row exists: before that there is nothing to lose, and a
   * host whose keyring daemon is missing falls back to `key.bin`.
   */
  function blocked(gathered: Gathered, check: Uint8Array | undefined): boolean {
    return gathered.fileFailed || (gathered.keyringFailed && check !== undefined);
  }

  /** Stores a new key in the keyring, read back to prove it; otherwise in a new `key.bin`. Never both. */
  async function store(gathered: Gathered, account: string, key: Uint8Array): Promise<'keyring' | 'file'> {
    if (gathered.keyring !== null) {
      const encoded = Base64.encode(key);
      try {
        await gathered.keyring.setPassword(account, encoded);
        if ((await gathered.keyring.getPassword(account)) === encoded) return 'keyring';
      } catch {
        onNotice('Could not verify the keyring write. Trying a local vault key file instead.');
      }
    }
    await keyFiles.createKeyFile(directory, key);
    return 'file';
  }

  async function loadKey(): Promise<LoadedKey> {
    const account = await keyringAccount();
    const first = await gather(account);
    const found = await pick(first);
    if (found !== undefined) return found;
    // A concurrent initializer may still be writing key.bin. Recheck under its lease before failing closed.
    return lease(VAULT_INIT_LEASE, async () => {
      const again = await gather(account);
      const existing = await pick(again);
      if (existing !== undefined) return existing;
      const check = await storeRows.readMeta(VAULT_META_CHECK);
      if (blocked(again, check)) throw new VaultError({ code: check === undefined ? 'unavailable' : 'locked' });
      if (check !== undefined) {
        if (!notified) {
          notified = true;
          onNotice(VAULT_KEY_LOST_NOTICE);
        }
        throw new VaultError({ code: 'locked' });
      }
      const key = randomKey();
      const source = await store(again, account, key);
      const packed = packBox(await seal(key, VAULT_CHECK_PLAINTEXT, VAULT_CHECK_AAD));
      await storeRows.insertMeta(VAULT_META_CHECK, packed);
      const stored = await storeRows.readMeta(VAULT_META_CHECK);
      if (!stored || !(await provesKey(key, stored))) throw new VaultError({ code: 'locked' });
      backend = source;
      return { key, check: stored };
    });
  }

  function currentKey(): Promise<LoadedKey> {
    loaded ??= guarded(loadKey).catch((error: unknown) => {
      loaded = undefined;
      throw error;
    });
    return loaded;
  }

  /** The key, reloaded first when another process has replaced `dek_check` since it was loaded. */
  async function freshKey(): Promise<LoadedKey> {
    const cached = await currentKey();
    const check = await guarded(() => storeRows.readMeta(VAULT_META_CHECK));
    if (check !== undefined && Bytes.Equivalence(check, cached.check)) return cached;
    if (loaded !== undefined && (await loaded) === cached) loaded = undefined;
    return currentKey();
  }

  async function tryAcquire(name: string, owner: string): Promise<boolean> {
    try {
      return await database.transaction(async (tx) => {
        const at = now();
        return storage(tx).acquire(name, owner, at, leaseTtlMs);
      });
    } catch (error) {
      if (isBusy(error)) return false;
      throw new VaultError({ code: 'unavailable' });
    }
  }

  async function lease<T>(
    name: string,
    op: (signal: AbortSignal, owner: string) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    if (closed) throw new VaultError({ code: 'unavailable' });
    const owner = crypto.randomUUID();
    const deadline = now() + leaseWaitMs;
    for (;;) {
      signal?.throwIfAborted();
      if (await tryAcquire(name, owner)) break;
      if (now() >= deadline) throw new VaultError({ code: 'unavailable' });
      const waited = await options.runExit(Effect.sleep(VAULT_LEASE_POLL_MS + Math.random() * VAULT_LEASE_JITTER_MS), {
        signal,
      });
      signal?.throwIfAborted();
      if (closed || Exit.isFailure(waited)) throw new VaultError({ code: 'unavailable' });
    }
    const controller = new AbortController();
    const onAbort = () => controller.abort(signal?.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    renewals.add(controller);
    const renewal = renewLease(
      options.runExit,
      controller,
      leaseRenewMs,
      Effect.gen(function* () {
        const held = yield* Effect.tryPromise({
          try: () =>
            database.transaction(async (tx) => {
              const at = now();
              return storage(tx).renew(name, owner, at, leaseTtlMs);
            }),
          catch: asVaultError,
        });
        if (!held) return yield* Effect.fail(new VaultError({ code: 'unavailable' }));
      }),
    );
    try {
      signal?.throwIfAborted();
      if (closed) throw new VaultError({ code: 'unavailable' });
      return await op(controller.signal, owner);
    } finally {
      controller.abort(new VaultError({ code: 'conflict' }));
      renewals.delete(controller);
      await renewal;
      signal?.removeEventListener('abort', onAbort);
      try {
        await storeRows.release(name, owner);
      } catch {
        // Do not turn an already committed operation into a retryable failure.
        onNotice('Could not release a vault lease. Other operations may need to wait for it to expire.');
      }
    }
  }

  async function decode(row: EntryRow, loadedKey: LoadedKey, aad: string): Promise<VaultRecord> {
    const text = await open(loadedKey.key, boxOf(row), aad);
    if (text === undefined) throw new VaultError({ code: 'corrupt' });
    try {
      const value = JSON.parse(text) as VaultValue;
      serializeValue(value);
      assertRevision(row.revision);
      return { value, revision: row.revision, updatedAt: row.updated_at };
    } catch {
      throw new VaultError({ code: 'corrupt' });
    }
  }

  // Check the lease inside the transaction: waiting behind another writer may outlast it.
  async function mutate(
    namespace: string,
    key: string,
    expectRevision: number | null | undefined,
    change: { kind: 'put'; value: VaultValue } | { kind: 'delete'; removalId?: string } | { kind: 'redeem' },
    fence?: Fence,
  ): Promise<VaultRecord | undefined> {
    assertEntryName(namespace, key);
    if (expectRevision !== undefined || fence) {
      if (expectRevision !== null || change.kind !== 'put') assertRevision(expectRevision);
    }
    if (fence?.signal.aborted) throw new VaultError({ code: 'conflict' });
    const text = change.kind === 'put' ? serializeValue(change.value) : undefined;
    const aad = entryAad(namespace, key);
    const loadedKey = await currentKey();
    const box = text === undefined ? undefined : await guarded(() => seal(loadedKey.key, text, aad));
    return guarded(() =>
      database.transaction(async (tx) => {
        const rows = storage(tx);
        const check = await rows.readMeta(VAULT_META_CHECK);
        if (!check || !Bytes.Equivalence(check, loadedKey.check)) {
          loaded = undefined;
          throw new VaultError({ code: check ? 'locked' : 'corrupt' });
        }
        const row = await rows.get(namespace, key);
        if (expectRevision !== undefined && (row?.revision ?? null) !== expectRevision)
          throw new VaultError({ code: 'conflict' });
        if (
          change.kind === 'delete' &&
          change.removalId !== undefined &&
          (row?.removal_id !== change.removalId || row.undo_until === null || row.undo_until > now())
        )
          throw new VaultError({ code: 'conflict' });
        if (row) await decode(row, loadedKey, aad);
        const deleted = !row && text !== undefined ? await rows.deleted(namespace, key) : undefined;
        const updatedAt = now();
        if (fence) {
          const leaseRow = await rows.fence(leaseName(namespace, key), fence.owner);
          if (closed || fence.signal.aborted || !leaseRow || leaseRow.expires_at <= now())
            throw new VaultError({ code: 'conflict' });
        }
        if (change.kind === 'redeem') {
          if (row?.redeeming) throw new VaultError({ code: 'uncertain' });
          await rows.redeem(namespace, key);
        } else if (text !== undefined && box) {
          const revision = (row?.revision ?? deleted?.revision ?? 0) + 1;
          assertRevision(revision);
          await rows.put(namespace, key, revision, updatedAt, box, !!deleted);
          return { value: JSON.parse(text) as VaultValue, revision, updatedAt };
        } else if (row) {
          await rows.remove(namespace, key, row.revision);
        }
        return undefined;
      }),
    );
  }

  async function put(namespace: string, key: string, value: VaultValue, options?: VaultPutOptions, fence?: Fence) {
    const record = await mutate(namespace, key, options?.expectRevision, { kind: 'put', value }, fence);
    if (!record) throw new VaultError({ code: 'unavailable' });
    return record;
  }

  async function list(settings: boolean) {
    const rows = await guarded(() => storeRows.list());
    return rows.map((row) => ({
      namespace: row.namespace,
      key: row.key,
      revision: row.revision,
      updatedAt: row.updated_at,
      ...(settings && row.removal_id && row.undo_until !== null
        ? { pendingRemoval: { id: row.removal_id, undoUntil: row.undo_until } }
        : {}),
    }));
  }

  return {
    holderId: 'device',
    async get(namespace: string, key: string): Promise<VaultRecord | undefined> {
      assertEntryName(namespace, key);
      const row = await guarded(() => storeRows.get(namespace, key));
      if (row === undefined) return undefined;
      return decode(row, await freshKey(), entryAad(namespace, key));
    },

    put,

    async delete(namespace: string, key: string, options?: VaultDeleteOptions): Promise<void> {
      await mutate(namespace, key, options?.expectRevision, { kind: 'delete' });
    },

    async withLease<T>(namespace: string, key: string, op: (lease: VaultLease) => Promise<T>, signal?: AbortSignal) {
      assertEntryName(namespace, key);
      if (typeof op !== 'function') throw new VaultError({ code: 'invalid' });
      return lease(
        leaseName(namespace, key),
        (held, owner) => {
          const fence = { signal: held, owner };
          return op({
            signal: held,
            async beginRedemption(revision) {
              await mutate(namespace, key, revision, { kind: 'redeem' }, fence);
            },
            commit(value, expectRevision) {
              return put(namespace, key, value, { expectRevision }, fence);
            },
            async remove(revision) {
              await mutate(namespace, key, revision, { kind: 'delete' }, fence);
            },
          });
        },
        signal,
      );
    },

    withLock<T>(
      namespace: string,
      key: string,
      op: (signal: AbortSignal) => Promise<T>,
      signal?: AbortSignal,
    ): Promise<T> {
      try {
        assertEntryName(namespace, key);
      } catch (error) {
        return Promise.reject(error);
      }
      if (typeof op !== 'function') return Promise.reject(new VaultError({ code: 'invalid' }));
      return lease(leaseName(namespace, key), op, signal);
    },

    list: () => list(false),
    removals: {
      list: () => list(true),
      async schedule(namespace, key, revision) {
        assertEntryName(namespace, key);
        assertRevision(revision);
        const pending = await guarded(() =>
          storeRows.schedule(namespace, key, revision, crypto.randomUUID(), now() + 10000),
        );
        if (!pending) throw new VaultError({ code: 'conflict' });
        return pending;
      },
      async finish({ namespace, key, revision, id }, undo) {
        if (!undo) {
          await mutate(namespace, key, revision, { kind: 'delete', removalId: id });
          return;
        }
        const restored = await guarded(() => storeRows.undo(namespace, key, revision, id, now()));
        if (!restored) throw new VaultError({ code: 'conflict' });
      },
    },

    status() {
      return { backend };
    },

    close(): void {
      closed = true;
      for (const controller of renewals) {
        controller.abort(new VaultError({ code: 'unavailable' }));
      }
      renewals.clear();
    },
  };
}
