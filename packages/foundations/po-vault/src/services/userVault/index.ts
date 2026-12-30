import { VaultError } from '../../dataTypes/VaultError';
import type { VaultUserIdentity } from '../../types/vaultLayers';
import type { VaultEntrySummary } from '../../types/vaultSettings';
import { createAccountVault } from '../accountVault';
import type { VaultAccountOperation } from '../accountVault/type';
import type { Vault, VaultRecord } from '../vault/type';
import { layerSource, ownerDigest, userOwnerId } from '../vaultChain';
import type { UserVaultOptions } from './type';

const OFFLINE = new Set(['unreachable', 'unavailable']);
const memberOperation = (operation: VaultAccountOperation) =>
  operation.replace(/^vault\./u, 'vault.member.') as Parameters<UserVaultOptions['call']>[0];

const same = (a: VaultUserIdentity | undefined, b: VaultUserIdentity) =>
  a !== undefined && a.issuer === b.issuer && a.subject === b.subject;

/** The cloud partition already belongs to one person, so it keeps only the environment part of the address. */
function remoteNamespace(physical: string, digest: string) {
  const source = layerSource(physical);
  if (source.owner !== 'user' || source.ownerDigest !== digest) throw new VaultError({ code: 'denied' });
  return source.environment === 'default' ? source.namespace : '@' + source.environment + ':' + source.namespace;
}
function localNamespace(remote: string, digest: string) {
  const source = layerSource(remote);
  if (source.owner !== 'host') throw new VaultError({ code: 'corrupt' });
  const base = '@u-' + digest;
  return (source.environment === 'default' ? base : base + '_' + source.environment) + ':' + source.namespace;
}

function offline(error: unknown) {
  return error instanceof VaultError && OFFLINE.has(error.code);
}

/**
 * Resolves the user layer for a person. The signed-in person reads remote first and falls back to a local
 * copy only when the cloud is unreachable; writes always need the cloud and then refresh the copy. Anyone
 * else is reached only through their grant, never written to disk, and fails closed without one.
 */
export function createUserVaults(options: UserVaultOptions) {
  const cache = new Map<string, Promise<string>>();
  const digestOf = (user: VaultUserIdentity) => {
    const id = userOwnerId(user);
    let digest = cache.get(id);
    if (!digest) cache.set(id, (digest = ownerDigest('user', id)));
    return digest;
  };

  return (user: VaultUserIdentity): Vault => {
    const mine = () => same(options.self(), user);
    const identity = () => JSON.stringify([user.issuer, user.subject, mine()]);
    const remote = createAccountVault(
      async (operation, input) => {
        if (mine()) return options.call(memberOperation(operation), input);
        const grant = options.grantFor(user);
        // Without a grant there is nothing to ask: fail closed rather than read someone else's data.
        if (grant === undefined) return { ok: false, code: 'unavailable' };
        return options.call(memberOperation(operation), input, grant);
      },
      () => options.connected(),
      identity,
    );

    async function mirrorPut(physical: string, key: string, record: VaultRecord | undefined) {
      const mirror = mine() ? options.mirror() : undefined;
      if (!mirror) return;
      try {
        if (record === undefined) await mirror.delete(physical, key);
        else await mirror.put(physical, key, record.value);
      } catch (error) {
        // The copy is a cache. A failed refresh never fails the remote answer, but it is reported.
        options.onMirrorError(error);
      }
    }

    const vault: Vault = {
      get holderId() {
        return 'user:' + identity();
      },
      async get(physical, key) {
        const digest = await digestOf(user);
        const address = remoteNamespace(physical, digest);
        try {
          const record = await remote.get(address, key);
          await mirrorPut(physical, key, record);
          return record;
        } catch (error) {
          const mirror = mine() ? options.mirror() : undefined;
          if (!mirror || !offline(error)) throw error;
          return mirror.get(physical, key);
        }
      },
      async put(physical, key, value, putOptions) {
        const digest = await digestOf(user);
        const record = await remote.put(remoteNamespace(physical, digest), key, value, putOptions);
        await mirrorPut(physical, key, record);
        return record;
      },
      async delete(physical, key, deleteOptions) {
        const digest = await digestOf(user);
        await remote.delete(remoteNamespace(physical, digest), key, deleteOptions);
        await mirrorPut(physical, key, undefined);
      },
      async list(): Promise<VaultEntrySummary[]> {
        const digest = await digestOf(user);
        try {
          return (await remote.list()).map((entry) => ({
            ...entry,
            namespace: localNamespace(entry.namespace, digest),
          }));
        } catch (error) {
          const mirror = mine() ? options.mirror() : undefined;
          if (!mirror || !offline(error)) throw error;
          const prefix = '@u-' + digest;
          return (await mirror.list()).filter(
            (entry) => entry.namespace.startsWith(prefix + ':') || entry.namespace.startsWith(prefix + '_'),
          );
        }
      },
      async withLease(physical, key, op, signal) {
        const digest = await digestOf(user);
        return remote.withLease!(remoteNamespace(physical, digest), key, op, signal);
      },
      async withLock(physical, key, op, signal) {
        const digest = await digestOf(user);
        return remote.withLock(remoteNamespace(physical, digest), key, op, signal);
      },
      status: () => remote.status(),
    };
    return vault;
  };
}
