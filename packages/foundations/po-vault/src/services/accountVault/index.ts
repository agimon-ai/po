import { Effect } from 'effect';

import { VAULT_ACCOUNT_OPERATIONS, VAULT_LEASE_RENEW_MS, VAULT_MEMBER_OPERATIONS } from '../../constants/vault';
import { VaultError } from '../../dataTypes/VaultError';
import { renewLease, type RunExit } from '../leaseRenewal';
import type { Vault, VaultLease, VaultRecord, VaultPutOptions, VaultDeleteOptions } from '../vault/type';
import { asVaultError, assertEntryName, assertRevision, serializeValue } from '../vaultRules';
import type {
  VaultAccountAnswer,
  VaultAccountCall,
  VaultAccountOperation,
  VaultAccountRequest,
  VaultMemberOperation,
} from './type';

export const VAULT_ACCOUNT_VERSION = 2;

export function isVaultAccountOperation(operation: string): operation is VaultAccountOperation {
  return (VAULT_ACCOUNT_OPERATIONS as readonly string[]).includes(operation);
}

export function isVaultMemberOperation(operation: string): operation is VaultMemberOperation {
  return (VAULT_MEMBER_OPERATIONS as readonly string[]).includes(operation);
}

type Success = Extract<VaultAccountAnswer, { ok: true }>;

function checkedRecord(answer: Success): VaultRecord {
  const record = answer.record;
  if (!record || !Number.isSafeInteger(record.updatedAt)) throw new VaultError({ code: 'corrupt' });
  try {
    assertRevision(record.revision);
    serializeValue(record.value);
  } catch {
    throw new VaultError({ code: 'corrupt' });
  }
  return record;
}

interface AccountAdapter extends Vault {
  withLeaseRunner?: (runExit: RunExit) => Vault;
}

/** Bind per generation without mutating the account adapter shared by the host. */
export function bindAccountVault(account: AccountAdapter, runExit: RunExit): Vault {
  return account.withLeaseRunner?.(runExit) ?? account;
}

/** Never infer absence from a transport failure. */
export function createAccountVault(
  call: VaultAccountCall,
  connected: () => boolean = () => true,
  identity: () => string = () => 'account',
): Vault {
  return accountAdapter(call, connected, identity);
}

function accountAdapter(
  call: VaultAccountCall,
  connected: () => boolean,
  identity: () => string,
  runExit?: RunExit,
): AccountAdapter {
  async function ask(operation: VaultAccountOperation, input: VaultAccountRequest): Promise<Success> {
    if (!connected()) throw new VaultError({ code: 'unavailable' });
    const holder = identity();
    let answer: VaultAccountAnswer | undefined;
    try {
      answer = (await call(operation, { ...input, version: VAULT_ACCOUNT_VERSION })) as VaultAccountAnswer | undefined;
    } catch {
      throw new VaultError({ code: 'unreachable' });
    }
    if (!connected() || identity() !== holder) throw new VaultError({ code: 'revoked' });
    if (answer == null) throw new VaultError({ code: 'unreachable' });
    if (answer.ok === false) {
      switch (answer.code) {
        case 'invalid':
        case 'unavailable':
        case 'conflict':
        case 'corrupt':
        case 'locked':
        case 'expired':
        case 'revoked':
        case 'denied':
        case 'unsupported':
        case 'unreachable':
        case 'uncertain':
          throw new VaultError({ code: answer.code });
        default:
          throw new VaultError({ code: 'unsupported' });
      }
    }
    if (answer.ok !== true) throw new VaultError({ code: 'unsupported' });
    if (answer.version !== VAULT_ACCOUNT_VERSION) throw new VaultError({ code: 'unsupported' });
    return answer;
  }

  async function withLease<T>(
    namespace: string,
    key: string,
    op: (lease: VaultLease) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    assertEntryName(namespace, key);
    const owner = identity();
    const controller = new AbortController();
    const abort = () => controller.abort();
    const check = () => {
      if (signal?.aborted || controller.signal.aborted || identity() !== owner)
        throw new VaultError({ code: 'revoked' });
    };
    check();
    const request = { namespace, key, holderId: crypto.randomUUID() };
    const { lease } = await ask('vault.lease', { ...request, action: 'acquire' });
    if (
      !lease ||
      lease.holderId !== request.holderId ||
      typeof lease.fence !== 'string' ||
      !lease.fence ||
      !Number.isSafeInteger(lease.expiresAt)
    )
      throw new VaultError({ code: 'unsupported' });
    const bound = { ...request, fence: lease.fence };
    let deadline = lease.expiresAt;
    const live = () => {
      check();
      if (deadline <= Date.now()) throw new VaultError({ code: 'expired' });
    };
    const renew = async () => {
      live();
      const next = (await ask('vault.lease', { ...bound, action: 'renew' })).lease;
      check();
      if (
        !next ||
        next.fence !== lease.fence ||
        next.holderId !== lease.holderId ||
        !Number.isSafeInteger(next.expiresAt)
      )
        throw new VaultError({ code: 'revoked' });
      deadline = next.expiresAt;
      live();
    };
    signal?.addEventListener('abort', abort, { once: true });
    // Standalone CLI and worker SDK callers do not have a plugin invocation.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      if (!controller.signal.aborted)
        timer = setTimeout(() => void renew().then(schedule, abort), VAULT_LEASE_RENEW_MS);
    };
    const renewal = runExit
      ? renewLease(runExit, controller, VAULT_LEASE_RENEW_MS, Effect.tryPromise({ try: renew, catch: asVaultError }))
      : schedule();
    try {
      live();
      const result = await op({
        signal: controller.signal,
        async beginRedemption(expectRevision) {
          live();
          assertRevision(expectRevision);
          await ask('vault.lease', { ...bound, action: 'redeem', expectRevision });
          live();
        },
        async commit(value, expectRevision) {
          live();
          if (expectRevision !== null) assertRevision(expectRevision);
          serializeValue(value);
          return checkedRecord(await ask('vault.lease', { ...bound, action: 'commit', value, expectRevision }));
        },
        async remove(expectRevision) {
          live();
          assertRevision(expectRevision);
          await ask('vault.lease', { ...bound, action: 'remove', expectRevision });
        },
      });
      live();
      return result;
    } finally {
      abort();
      clearTimeout(timer);
      await renewal;
      signal?.removeEventListener('abort', abort);
      // Release never clears a pending redemption. Expiry handles lost release replies.
      if (identity() === owner) await ask('vault.lease', { ...bound, action: 'release' }).catch(() => undefined);
    }
  }

  return {
    withLeaseRunner: (runner) => accountAdapter(call, connected, identity, runner),
    get holderId() {
      return 'account:' + identity();
    },
    async get(namespace, key) {
      assertEntryName(namespace, key);
      const answer = await ask('vault.get', { namespace, key });
      if (answer.missing === true && answer.record === undefined) return undefined;
      return checkedRecord(answer);
    },
    async put(namespace, key, value, { expectRevision }: VaultPutOptions = {}) {
      assertEntryName(namespace, key);
      if (expectRevision !== undefined && expectRevision !== null) assertRevision(expectRevision);
      serializeValue(value);
      return checkedRecord(await ask('vault.put', { namespace, key, value, expectRevision }));
    },
    async delete(namespace, key, { expectRevision }: VaultDeleteOptions = {}) {
      assertEntryName(namespace, key);
      if (expectRevision !== undefined) assertRevision(expectRevision);
      await ask('vault.delete', { namespace, key, expectRevision });
    },
    async list() {
      const { entries } = await ask('vault.list', {});
      if (!Array.isArray(entries)) throw new VaultError({ code: 'corrupt' });
      return entries.map((entry) => {
        if (!entry || typeof entry !== 'object') throw new VaultError({ code: 'corrupt' });
        const { namespace, key, revision, updatedAt } = entry;
        assertEntryName(namespace, key);
        assertRevision(revision);
        if (!Number.isSafeInteger(updatedAt)) throw new VaultError({ code: 'corrupt' });
        return { namespace, key, revision, updatedAt };
      });
    },
    withLease,
    async withLock(namespace, key, op, signal) {
      // The legacy OAuth callback cannot commit with a fence. Never let it redeem a shared token.
      if (namespace === 'mcp.oauth' || namespace.endsWith(':mcp.oauth')) throw new VaultError({ code: 'unsupported' });
      return withLease(namespace, key, (lease) => op(lease.signal), signal);
    },
    status: () => (connected() ? { backend: 'account' } : { backend: undefined, accountConfigured: false }),
  };
}
