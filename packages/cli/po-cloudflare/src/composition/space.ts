import type { PoSessionStarter } from '@agimon-ai/po-core/packageApi';
import { piAgentDirectory } from '@agimon-ai/po-core/piSettings';
import {
  PO_DEFAULT_PROVIDER_SPACE_CAPABILITIES,
  type PoSpaceCapabilities,
  type PoSpaceMutationCoordinator,
  type PoSpaceProvider,
} from '@agimon-ai/po-core/platform';
import { Deferred, Effect, Exit } from 'effect';
import { spacePersonKey, spaceUsersRoot } from 'virtual:po-worker-bindings';

import { accountTransfer, resolveAccountRows, type AccountAuthority } from './accountRows';
import { artifactPath } from './artifactPath';
import { COMPUTER_MAX_FILE_BYTES, type FileRoute, type WorkspaceRows } from './computerFileStore';
import { DO_HOME, type DoFileStorage } from './doFileSystem';
// Space on the edge: each person's Personal folder and each org's Shared shelf in the artifacts bucket. po-space keeps
// the owner's Personal on the existing shelf route (`artifactRoutes`); these are the folders of signed-in people. An
// org's Shared is the shelf its sessions already moved artifacts to, so nothing on it needs a migration.
import { durableObjectPath } from './durableObjectPath';
import { R2FileStore, type R2Mutations } from './r2FileStore';
import { orgShelfPrefix, r2Id } from './r2Keys';
import { verifiedStorageIssuers, type StorageLayout } from './storageLayout';

const ORG_ID = /^[a-zA-Z0-9_-]{1,128}$/u;
const USERS_ROOT = spaceUsersRoot(artifactPath, {}, DO_HOME);

/** Personal, manifest and custom locks follow the same account across organization owners. */
export function spaceLockAccount(coordinatorKey: string): string | undefined {
  if (!coordinatorKey.startsWith(USERS_ROOT + '/')) return undefined;
  const parts = coordinatorKey.slice(USERS_ROOT.length + 1).split('/');
  const person = parts[0] === '.meta' ? parts[1] : parts[0];
  return person && /^[a-f0-9]{64}$/u.test(person) ? person : undefined;
}

const ORGS_ROOT = durableObjectPath.join(piAgentDirectory({}, DO_HOME, durableObjectPath), 'po-space', 'orgs');

/** One org's Shared folder in an owner that serves every org: its signed-in shelf in the bucket, `orgs/<org>/shelf/`. */
function sharedRoot(org: string): string {
  return durableObjectPath.join(ORGS_ROOT, org, 'shelf');
}

export interface OwnerStorage {
  org?: string;
  layout: StorageLayout;
  authority: (key: string) => AccountAuthority;
}
export interface SessionStorage {
  layout: StorageLayout;
  issuer: string | undefined;
  authority?: AccountAuthority | undefined;
  legacyAuthority?: (key: string) => AccountAuthority;
}

/** Owner services derive paths from verified callers. Never retain a request's account on the owner. */
export function ownerAccountRoute(
  root: string,
  area: 'personal' | 'meta' | 'scaffolds',
  authority: OwnerStorage['authority'],
): FileRoute {
  const account = (target: string) => {
    const key = target.slice(root.length + 1).split('/')[0];
    if (!target.startsWith(root + '/') || !key || !/^[a-f0-9]{64}$/u.test(key)) throw new Error('Invalid account path');
    return resolveAccountRows(authority(key), key, area, root + '/' + key);
  };
  return {
    root,
    rows: {
      transfer: accountTransfer('accounts:' + area + ':' + root, root, (key) => account(key).transfer!),
      maxFileBytes: () => COMPUTER_MAX_FILE_BYTES,
      get: async (target) =>
        target === root ? { path: root, kind: 'directory', size: 0, mtimeMs: 0 } : account(target).get(target),
      children: async (target) => (target === root ? [] : account(target).children(target)),
      openRange: async (row, offset, length) => account(row.path).openRange!(row, offset, length),
      load: async (row) => account(row.path).load(row),
      writeSpaceStream: (target, ...args) => account(target).writeSpaceStream!(target, ...args),
      put: async (target, ...args) => account(target).put(target, ...args),
      delete: async (target) => account(target).delete(target),
      move: async (source, ...args) => account(source).move(source, ...args),
    },
  };
}

export function hostedOwner(storage: OwnerStorage): boolean {
  const hosted = storage.layout === 'v2';
  if (hosted && !storage.org) throw new Error('Missing hosted storage organization');
  return hosted;
}

export function ownerSpaceRoutes(
  bucket: R2Bucket | undefined,
  storage: OwnerStorage,
  files?: DoFileStorage,
  mutations?: R2Mutations,
): FileRoute[] {
  if (!bucket) return [];
  const org = storage.org;
  const hosted = hostedOwner(storage);
  const root = org === undefined ? ORGS_ROOT : sharedRoot(r2Id(org));
  const prefix = org === undefined ? 'orgs/' : hosted ? orgShelfPrefix(org) : 'orgs/' + org + '/shelf/';
  // The bearer owner's manifest predates account routing. Match it before the hashed account mounts.
  const ownerMeta = USERS_ROOT + '/.meta/owner';
  return [
    ...(org === undefined
      ? [
          {
            root: ownerMeta,
            rows: new R2FileStore(bucket, ownerMeta, 'space/users/.meta/owner/', files, mutations && { mutations }),
          },
        ]
      : []),
    ownerAccountRoute(USERS_ROOT + '/.meta', 'meta', storage.authority),
    ownerAccountRoute(USERS_ROOT, 'personal', storage.authority),
    { root, rows: new R2FileStore(bucket, root, prefix, files, mutations && { mutations }) },
  ];
}

/** Derive a canonical mutation coordinator key from the physical backing store and routed prefix. */
export function physicalSpaceCoordinatorKey(input: {
  readonly bucket?: R2Bucket;
  readonly prefix?: string;
  readonly objectId: string;
  readonly canonicalRoot: string;
}): string {
  if (input.bucket && input.prefix) {
    const normalized = input.prefix.endsWith('/') ? input.prefix : `${input.prefix}/`;
    return `r2:PO_ARTIFACTS:${normalized}`;
  }
  return `do:${input.objectId}:${input.canonicalRoot}`;
}

/** Single-threaded FIFO lease mutex hosted inside PoOwnerObject to serialize Space writers across DOs. */
export function createSpaceLockManager(defaultLeaseMs = 30_000) {
  interface LockState {
    holder: string;
    expiresAt: number;
    waiters: Array<Deferred.Deferred<string>>;
  }
  const locks = new Map<string, LockState>();
  let sequence = 0;

  const nextLease = () => `lease-${Date.now()}-${++sequence}`;

  const acquire = (coordinatorKey: string, leaseMs = defaultLeaseMs): Promise<string> => {
    const now = Date.now();
    const existing = locks.get(coordinatorKey);
    if (!existing || existing.expiresAt <= now) {
      const leaseId = nextLease();
      locks.set(coordinatorKey, { holder: leaseId, expiresAt: now + leaseMs, waiters: existing?.waiters ?? [] });
      return Promise.resolve(leaseId);
    }
    const waiter = Deferred.makeUnsafe<string>();
    existing.waiters.push(waiter);
    return Effect.runPromise(Deferred.await(waiter));
  };

  const release = (coordinatorKey: string, leaseId: string, leaseMs = defaultLeaseMs): void => {
    const state = locks.get(coordinatorKey);
    if (!state || state.holder !== leaseId) return;
    const next = state.waiters.shift();
    if (!next) {
      locks.delete(coordinatorKey);
      return;
    }
    const nextId = nextLease();
    state.holder = nextId;
    state.expiresAt = Date.now() + leaseMs;
    Deferred.doneUnsafe(next, Exit.succeed(nextId));
  };

  return { acquire, release };
}

/** Coordinator adapter delegating to PoOwnerObject's acquireSpaceLock/releaseSpaceLock RPC methods. */
export function createOwnerSpaceCoordinator(owner: {
  acquireSpaceLock(coordinatorKey: string): Promise<string>;
  releaseSpaceLock(coordinatorKey: string, leaseId: string): Promise<void>;
}): PoSpaceMutationCoordinator {
  return {
    async run<T>(coordinatorKey: string, task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
      signal?.throwIfAborted();
      const leaseId = await owner.acquireSpaceLock(coordinatorKey);
      try {
        signal?.throwIfAborted();
        return await task();
      } finally {
        await owner.releaseSpaceLock(coordinatorKey, leaseId);
      }
    },
  };
}

export async function sessionKeys(starter: PoSessionStarter, storage: SessionStorage): Promise<string[]> {
  if (!starter.subject) throw new Error('Missing storage subject');
  return Promise.all(
    verifiedStorageIssuers(storage.layout, storage.issuer, starter.issuer).map((issuer) =>
      spacePersonKey({ issuer, subject: starter.subject }),
    ),
  );
}

export async function sessionSpaceRoutes(
  bucket: R2Bucket | undefined,
  starter: PoSessionStarter | undefined,
  storage: SessionStorage,
  _files?: DoFileStorage,
): Promise<FileRoute[]> {
  if (!bucket || !starter) return [];
  return (await sessionKeys(starter, storage)).flatMap<FileRoute>((key) => {
    const personal = durableObjectPath.join(USERS_ROOT, key);
    const meta = durableObjectPath.join(USERS_ROOT, '.meta', key);
    const authority = storage.layout === 'v1' ? storage.legacyAuthority?.(key) : storage.authority;
    if (!authority) return [];
    return [
      { root: personal, rows: resolveAccountRows(authority, key, 'personal', personal) },
      { root: meta, rows: resolveAccountRows(authority, key, 'meta', meta) },
    ];
  });
}

/**
 * The session's routes with the org shelf open only while `open()` holds, asked before every file operation. A session
 * someone started reaches the shelf exactly while Shared resolves for them, so a starter removed from the org loses the
 * files with Shared, not just its listing. Other routes pass through.
 */
export function shelfWhile(routes: readonly FileRoute[], shelf: string, open: () => Promise<boolean>): FileRoute[] {
  // Authorization is never cached. Even within a turn the member may be removed or downgraded.
  const checked = async <T>(run: () => Promise<T>): Promise<T> => {
    if (!(await open())) throw new Error('The org shelf is open only to members of the org.');
    return run();
  };
  const guarded = (rows: WorkspaceRows): WorkspaceRows => ({
    ...(rows.transfer && {
      transfer: {
        authority: rows.transfer.authority,
        pin: (key) => checked(() => rows.transfer!.pin(key)),
        openPinned: (op) => checked(() => rows.transfer!.openPinned(op)),
        publishExclusive: (op, stream) => checked(() => rows.transfer!.publishExclusive(op, stream)),
        probe: (op) => checked(() => rows.transfer!.probe(op)),
        deletePinned: (op) => checked(() => rows.transfer!.deletePinned(op)),
      },
    }),
    maxFileBytes: () => rows.maxFileBytes(),
    get: (target) => checked(() => rows.get(target)),
    children: (directory) => checked(() => rows.children(directory)),
    openRange: (row, offset, length) => checked(() => rows.openRange!(row, offset, length)),
    load: (row) => checked(() => rows.load(row)),
    writeSpaceStream: (target, ...args) => checked(() => rows.writeSpaceStream!(target, ...args)),
    put: (target, kind, content, onlyNew) => checked(() => rows.put(target, kind, content, onlyNew)),
    delete: (target) => checked(() => rows.delete(target)),
    move: (source, destination, onlyNew) => checked(() => rows.move(source, destination, onlyNew)),
  });
  return routes.map((route) => (route.root === shelf ? { root: route.root, rows: guarded(route.rows) } : route));
}
/** Issuers name the same place when their origins match, so `https://po.example` and `https://po.example/` agree. */
export function sameIssuer(left: string, right: string): boolean {
  try {
    return new URL(left).origin === new URL(right).origin;
  } catch {
    // A value that is not a URL names no issuer this host trusts.
    return false;
  }
}

/**
 * Shared for a signed-in caller of the org this object serves, signed in at this host's issuer, asking `isMember` on
 * every resolution so a person removed from the org loses Shared at once. A session also pins its own org. The owner
 * object asks too, though admission (the network object or the hosted gateway) already checked the caller: a stamp that
 * reaches it any other way names nobody it trusts. `root` names the org's shelf where this object already
 * routes it (a session, or a hosted owner that serves one org); without it the shelf is `orgs/<org>/shelf/`.
 */
export function sharedSpaceProvider({
  issuer,
  layout,
  org,
  isMember,
  root,
  capabilities,
  coordinatorKeyForOrg,
}: {
  issuer: string;
  layout?: StorageLayout;
  org?: string;
  isMember?: (subject: string, org: string) => Promise<boolean>;
  root?: string;
  capabilities?: Partial<PoSpaceCapabilities>;
  coordinatorKeyForOrg?: (resolvedOrg: string) => string;
}): PoSpaceProvider {
  const resolvedCapabilities: PoSpaceCapabilities = {
    ...PO_DEFAULT_PROVIDER_SPACE_CAPABILITIES,
    ...capabilities,
    renameSpace: false,
    deleteSpace: false,
  };
  return {
    id: 'shared',
    label: 'Shared',
    capabilities: resolvedCapabilities,
    resolve: async (caller) => {
      const { principal } = caller;
      if (!principal || !caller.org || !ORG_ID.test(caller.org) || !sameIssuer(principal.issuer, issuer))
        return undefined;
      if (layout) {
        try {
          verifiedStorageIssuers(layout, issuer, principal.issuer);
        } catch {
          return undefined;
        }
      }
      if (org !== undefined && caller.org !== org) return undefined;
      if (isMember && !(await isMember(principal.subject, caller.org))) return undefined;
      return {
        root: root ?? sharedRoot(caller.org),
        capabilities: resolvedCapabilities,
        ...(coordinatorKeyForOrg ? { coordinatorKey: coordinatorKeyForOrg(caller.org) } : {}),
      };
    },
  };
}
