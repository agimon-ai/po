import type { PoSessionStarter } from '@agimon-ai/po-core/packageApi';
import { poSpaceCallerOf, type PoSpaceProvider } from '@agimon-ai/po-core/platform';
import type {
  ScaffoldAdmissionRecord,
  ScaffoldAuthority,
  ScaffoldAuthorityCommitInput,
  ScaffoldIdentity,
  ScaffoldLease,
  ScaffoldPointerRecord,
  ScaffoldSetScope,
  ScaffoldTenancy,
} from '@agimon-ai/po-scaffold';
import { spacePersonKey } from 'virtual:po-worker-bindings';

import { resolveAccountRows, type AccountAuthority } from './accountRows';
import type { FileRoute } from './computerFileStore';
import { DO_HOME, type DoFileStorage } from './doFileSystem';
// Template sets on the edge: each org's and each person's in the artifacts bucket, under `scaffolds/`. po-scaffold
// reads and writes through the file system; these routes decide where those folders live and who reaches them.
import { durableObjectPath } from './durableObjectPath';
import { R2FileStore, type R2Mutations } from './r2FileStore';
import { r2Id } from './r2Keys';
import {
  hostedOwner,
  ownerAccountRoute,
  sessionKeys,
  type SessionStorage,
  type OwnerStorage,
  shelfWhile,
} from './space';
import { verifiedStorageIssuers } from './storageLayout';

const ORGS_ROOT = `${DO_HOME}/.po/scaffold-orgs`;
const PEOPLE_ROOT = `${DO_HOME}/.po/scaffold-people`;

function orgRoute(
  bucket: R2Bucket,
  org: string,
  v2: boolean,
  journal?: DoFileStorage,
  mutations?: R2Mutations,
): FileRoute {
  const root = durableObjectPath.join(ORGS_ROOT, r2Id(org));
  return {
    root,
    rows: new R2FileStore(
      bucket,
      root,
      v2 ? 'v2/orgs/' + org + '/shared/scaffolds/' : 'scaffolds/orgs/' + org + '/',
      journal,
      mutations && { mutations },
    ),
  };
}

export function ownerScaffoldRoutes(
  bucket: R2Bucket | undefined,
  storage: OwnerStorage,
  journal?: DoFileStorage,
  mutations?: R2Mutations,
): FileRoute[] {
  if (!bucket) return [];
  const hosted = hostedOwner(storage);
  return [
    storage.org !== undefined
      ? orgRoute(bucket, storage.org, hosted, journal, mutations)
      : {
          root: ORGS_ROOT,
          rows: new R2FileStore(bucket, ORGS_ROOT, 'scaffolds/orgs/', journal, mutations && { mutations }),
        },
    ownerAccountRoute(PEOPLE_ROOT, 'scaffolds', storage.authority),
  ];
}

/**
 * A session's sets: only its starter's own folder, and its org's while `isMember` holds, asked before every file
 * operation, so its agent reaches no one else's and a starter removed from the org loses the org's sets at once.
 */
export async function sessionScaffoldRoutes(
  bucket: R2Bucket | undefined,
  starter: PoSessionStarter | undefined,
  org: string | undefined,
  isMember: () => Promise<boolean>,
  storage: SessionStorage,
  journal?: DoFileStorage,
  mutations?: R2Mutations,
): Promise<FileRoute[]> {
  if (!bucket || !starter) return [];
  const routes: FileRoute[] = [];
  for (const key of await sessionKeys(starter, storage)) {
    const root = durableObjectPath.join(PEOPLE_ROOT, key);
    const authority = storage.layout === 'v1' ? storage.legacyAuthority?.(key) : storage.authority;
    if (authority) routes.push({ root, rows: resolveAccountRows(authority, key, 'scaffolds', root) });
  }
  if (org && org === starter.org) {
    const shared = orgRoute(bucket, org, storage.layout === 'v2', journal, mutations);
    routes.push(...shelfWhile([shared], shared.root, isMember));
  }
  return routes;
}

/**
 * `po/scaffold-tenancy` over the routes above. A verified person gets their own folder, and their org's while
 * `shared` (the same membership check as the Shared space) resolves for them. Nobody by name gets the host's own.
 */
export function scaffoldTenancy(shared: PoSpaceProvider | undefined, storage?: SessionStorage): ScaffoldTenancy {
  return {
    async folders(person, signal) {
      if (!person) return storage?.layout === 'v2' ? {} : undefined;
      if (storage) verifiedStorageIssuers(storage.layout, storage.issuer, person.issuer);
      const member = person.org !== undefined && (await shared?.resolve(poSpaceCallerOf(person), signal)) !== undefined;
      return {
        ...(member ? { host: durableObjectPath.join(ORGS_ROOT, person.org!) } : {}),
        personal: durableObjectPath.join(PEOPLE_ROOT, await spacePersonKey(person)),
      };
    },
    async identity(person, signal): Promise<ScaffoldIdentity | undefined> {
      if (!person) return storage?.layout === 'v2' ? {} : { orgId: 'owner' };
      if (storage) verifiedStorageIssuers(storage.layout, storage.issuer, person.issuer);
      const member = person.org !== undefined && (await shared?.resolve(poSpaceCallerOf(person), signal)) !== undefined;
      return {
        ...(member ? { orgId: person.org! } : {}),
        ...(storage?.layout === 'v2' ? { accountScoped: true } : {}),
        profileId: await spacePersonKey(person),
      };
    },
  };
}

interface StoredLease {
  readonly leaseToken: string;
  readonly generation: number;
  readonly acquiredAt: number;
}

export interface OwnerScaffoldAuthorityRpc {
  scaffoldReadAdmission(ref: {
    tenantKey: string;
    scope: ScaffoldSetScope;
    sourceId: string;
  }): Promise<ScaffoldAdmissionRecord | undefined>;
  scaffoldReadPointer(ref: {
    tenantKey: string;
    scope: ScaffoldSetScope;
    sourceId: string;
  }): Promise<ScaffoldPointerRecord | undefined>;
  scaffoldReadSettings(ref: {
    tenantKey: string;
    scope: ScaffoldSetScope;
  }): Promise<Record<string, boolean> | undefined>;
  scaffoldAcquireLease(input: { domainKey: string; keys: readonly string[]; staleMs: number }): Promise<ScaffoldLease>;
  scaffoldReleaseLease(input: {
    domainKey: string;
    keys: readonly string[];
    leaseToken: string;
    expectedGeneration: number;
  }): Promise<void>;
  scaffoldCommitMutation(input: ScaffoldAuthorityCommitInput): Promise<{ generation: number }>;
}

const admissionKey = (tenantKey: string, scope: ScaffoldSetScope, sourceId: string): string =>
  `scaffold:admission:${tenantKey}:${scope}:${sourceId}`;
const pointerKey = (tenantKey: string, scope: ScaffoldSetScope, sourceId: string): string =>
  `scaffold:pointer:${tenantKey}:${scope}:${sourceId}`;
const settingsKey = (tenantKey: string, scope: ScaffoldSetScope): string => `scaffold:settings:${tenantKey}:${scope}`;
const leaseKey = (domainKey: string, key: string): string => `scaffold:lease:${domainKey}:${key}`;
const genKey = (domainKey: string, key: string): string => `scaffold:gen:${domainKey}:${key}`;

/**
 * DO-backed `ScaffoldAuthority` stored in `PoOwnerObject` storage.
 * Unreachable by session file tools, shell, or code-mode FS; commits pointer,
 * tombstone, admission, settings, and lease generation atomically inside DO storage.
 */
export function createOwnerScaffoldAuthority(
  storage: DurableObjectStorage,
  options: { readonly now?: () => number } = {},
): ScaffoldAuthority {
  const now = options.now ?? (() => Date.now());
  return {
    pointerScopes: ['host', 'personal'],

    async readAdmission({ tenantKey, scope, sourceId }, signal) {
      signal.throwIfAborted();
      return await storage.get<ScaffoldAdmissionRecord>(admissionKey(tenantKey, scope, sourceId));
    },

    async readPointer({ tenantKey, scope, sourceId }, signal) {
      signal.throwIfAborted();
      return await storage.get<ScaffoldPointerRecord>(pointerKey(tenantKey, scope, sourceId));
    },

    async readSettings({ tenantKey, scope }, signal) {
      signal.throwIfAborted();
      return await storage.get<Record<string, boolean>>(settingsKey(tenantKey, scope));
    },

    async acquireLease({ domainKey, keys, staleMs }, signal) {
      signal.throwIfAborted();
      const ordered = [...new Set(keys)].sort();
      const leaseToken = crypto.randomUUID();
      const acquiredAt = now();
      return await storage.transaction(async (txn) => {
        let maxGen = 0;
        for (const key of ordered) {
          const g = (await txn.get<number>(genKey(domainKey, key))) ?? 0;
          if (g > maxGen) maxGen = g;
        }
        let leaseGeneration = maxGen;
        for (const key of ordered) {
          const existing = await txn.get<StoredLease>(leaseKey(domainKey, key));
          if (existing) {
            if (acquiredAt - existing.acquiredAt < staleMs) {
              throw new Error(`scaffold_locked: Template set lease "${key}" is busy.`);
            }
            leaseGeneration = Math.max(leaseGeneration, existing.generation) + 1;
          }
        }
        for (const key of ordered) {
          await txn.put<StoredLease>(leaseKey(domainKey, key), {
            leaseToken,
            generation: leaseGeneration,
            acquiredAt,
          });
          if (leaseGeneration > maxGen) {
            await txn.put<number>(genKey(domainKey, key), leaseGeneration);
          }
        }
        return { leaseToken, generation: leaseGeneration };
      });
    },

    async releaseLease({ domainKey, keys, leaseToken, expectedGeneration }, signal) {
      signal.throwIfAborted();
      const ordered = [...new Set(keys)].sort();
      await storage.transaction(async (txn) => {
        for (const key of ordered) {
          const existing = await txn.get<StoredLease>(leaseKey(domainKey, key));
          if (existing && existing.leaseToken === leaseToken && existing.generation === expectedGeneration) {
            await txn.delete(leaseKey(domainKey, key));
          }
        }
      });
    },

    async commitMutation(input, signal) {
      signal.throwIfAborted();
      const { domainKey, keys, tenantKey, scope, sourceId, leaseToken, expectedGeneration, op } = input;
      const ordered = [...new Set(keys)].sort();
      return await storage.transaction(async (txn) => {
        for (const key of ordered) {
          const existing = await txn.get<StoredLease>(leaseKey(domainKey, key));
          if (!existing || existing.leaseToken !== leaseToken || existing.generation !== expectedGeneration) {
            throw new Error('scaffold_locked: Lease fence expired before commit.');
          }
        }
        const nextGeneration = expectedGeneration + 1;

        if (op.kind === 'publish') {
          if (op.revId !== undefined) {
            await txn.put<ScaffoldPointerRecord>(pointerKey(tenantKey, scope, sourceId), {
              revId: op.revId,
              contentDigest: op.contentDigest,
              deleted: false,
              generation: nextGeneration,
            });
          }
          if (op.admit) {
            await txn.put<ScaffoldAdmissionRecord>(admissionKey(tenantKey, scope, sourceId), {
              ...(op.revId === undefined ? {} : { revId: op.revId }),
              contentDigest: op.contentDigest,
              admittedAt: new Date(now()).toISOString(),
            });
          }
        } else if (op.kind === 'remove') {
          await txn.put<ScaffoldPointerRecord>(pointerKey(tenantKey, scope, sourceId), {
            revId: '',
            contentDigest: '',
            deleted: true,
            generation: nextGeneration,
          });
          await txn.delete(admissionKey(tenantKey, scope, sourceId));
        } else if (op.kind === 'setEnabled') {
          const current = (await txn.get<Record<string, boolean>>(settingsKey(tenantKey, scope))) ?? {};
          await txn.put<Record<string, boolean>>(settingsKey(tenantKey, scope), {
            ...current,
            [op.id]: op.enabled,
          });
        }

        for (const key of ordered) {
          const existing = await txn.get<StoredLease>(leaseKey(domainKey, key));
          await txn.put<StoredLease>(leaseKey(domainKey, key), {
            leaseToken,
            generation: nextGeneration,
            acquiredAt: existing?.acquiredAt ?? now(),
          });
          await txn.put<number>(genKey(domainKey, key), nextGeneration);
        }

        return { generation: nextGeneration };
      });
    },
  };
}

/** Session-side `ScaffoldAuthority` forwarding calls to `PoOwnerObject` with pre-commit membership checks. */
export function createRemoteScaffoldAuthority(
  owner: OwnerScaffoldAuthorityRpc,
  options: { readonly verifyHostMembership?: (signal: AbortSignal) => Promise<boolean> } = {},
): ScaffoldAuthority {
  return {
    pointerScopes: ['host', 'personal'],
    async readAdmission(ref, signal) {
      signal.throwIfAborted();
      return await owner.scaffoldReadAdmission(ref);
    },
    async readPointer(ref, signal) {
      signal.throwIfAborted();
      return await owner.scaffoldReadPointer(ref);
    },
    async readSettings(ref, signal) {
      signal.throwIfAborted();
      return await owner.scaffoldReadSettings(ref);
    },
    async acquireLease(input, signal) {
      signal.throwIfAborted();
      return await owner.scaffoldAcquireLease(input);
    },
    async releaseLease(input, signal) {
      signal.throwIfAborted();
      await owner.scaffoldReleaseLease(input);
    },
    async commitMutation(input, signal) {
      signal.throwIfAborted();
      if (input.scope === 'host' && options.verifyHostMembership) {
        const allowed = await options.verifyHostMembership(signal);
        if (!allowed) {
          throw new Error('scaffold_scope_unavailable: Host membership was revoked before commit.');
        }
      }
      return await owner.scaffoldCommitMutation(input);
    },
  };
}

/** Personal pointers and leases follow the account, even when two orgs edit the same set. */
export function withAccountScaffolds(
  owner: ScaffoldAuthority,
  resolve: (key: string) => AccountAuthority | undefined,
): ScaffoldAuthority {
  const account = (tenant: string, signal: AbortSignal) => {
    signal.throwIfAborted();
    const key = /^(?:personal|account):([a-f0-9]{64})$/u.exec(tenant)?.[1];
    const authority = key && resolve(key);
    if (!key || !authority) throw new Error('scaffold_scope_unavailable: Personal authority unavailable.');
    return { key, authority };
  };
  return {
    ...owner,
    async readAdmission(ref, signal) {
      if (ref.scope !== 'personal') return owner.readAdmission(ref, signal);
      const { key, authority } = account(ref.tenantKey, signal);
      return authority.accountScaffoldReadAdmission(key, ref);
    },
    async readPointer(ref, signal) {
      if (ref.scope !== 'personal') return owner.readPointer?.(ref, signal);
      const { key, authority } = account(ref.tenantKey, signal);
      return authority.accountScaffoldReadPointer(key, ref);
    },
    async readSettings(ref, signal) {
      if (ref.scope !== 'personal') return owner.readSettings?.(ref, signal);
      const { key, authority } = account(ref.tenantKey, signal);
      return authority.accountScaffoldReadSettings(key, ref);
    },
    async acquireLease(input, signal) {
      if (!input.domainKey.startsWith('account:')) return owner.acquireLease(input, signal);
      const { key, authority } = account(input.domainKey, signal);
      return authority.accountScaffoldAcquireLease(key, input);
    },
    async releaseLease(input, signal) {
      if (!input.domainKey.startsWith('account:')) return owner.releaseLease(input, signal);
      const { key, authority } = account(input.domainKey, signal);
      return authority.accountScaffoldReleaseLease(key, input);
    },
    async commitMutation(input, signal) {
      if (input.scope !== 'personal') return owner.commitMutation(input, signal);
      const { key, authority } = account(input.tenantKey, signal);
      if (input.domainKey !== 'account:' + key) throw new Error('Personal scaffold lease mismatch');
      return authority.accountScaffoldCommitMutation(key, input);
    },
  };
}
