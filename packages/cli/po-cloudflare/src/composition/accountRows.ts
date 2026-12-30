import { DestinationTaken } from '../dataTypes/doFileSystemErrors';
import { SpaceUploadError } from '../dataTypes/spaceUploadErrors';
import { COMPUTER_MAX_FILE_BYTES, type WorkspaceRows } from './computerFileStore';
import type { DoFileStorage, FileRow } from './doFileSystem';
import { R2FileStore, type R2Mutations } from './r2FileStore';
import { mountedKey, r2Id } from './r2Keys';
import type { OwnerScaffoldAuthorityRpc } from './scaffolds';
import type { SpaceUploadOptions, SpaceUploadResult } from './spaceUpload';
import type { StorageLayout } from './storageLayout';
import type { TransferEndpoint } from './transferAdapter';
import type { TransferOp } from './transferOps';

export interface AccountMount {
  personKey: string;
  area: 'personal' | 'meta' | 'scaffolds';
  root: string;
}

type AccountScaffolds = {
  [K in keyof OwnerScaffoldAuthorityRpc as `account${Capitalize<K>}`]: (
    personKey: string,
    input: Parameters<OwnerScaffoldAuthorityRpc[K]>[0],
  ) => ReturnType<OwnerScaffoldAuthorityRpc[K]>;
};

export interface AccountAuthority extends AccountScaffolds {
  accountPin(mount: AccountMount, key: string): ReturnType<TransferEndpoint['pin']>;
  accountOpenPinned(mount: AccountMount, op: TransferOp): ReturnType<TransferEndpoint['openPinned']>;
  accountPublishExclusive(
    mount: AccountMount,
    op: TransferOp,
    stream: ReadableStream<Uint8Array>,
  ): ReturnType<TransferEndpoint['publishExclusive']>;
  accountProbe(mount: AccountMount, op: TransferOp): ReturnType<TransferEndpoint['probe']>;
  accountDeletePinned(mount: AccountMount, op: TransferOp): ReturnType<TransferEndpoint['deletePinned']>;
  accountGet(mount: AccountMount, target: string): Promise<FileRow | undefined>;
  accountChildren(mount: AccountMount, target: string): Promise<FileRow[]>;
  accountOpenRange(mount: AccountMount, row: FileRow, offset: number, length: number): Promise<Uint8Array>;
  accountLoad(mount: AccountMount, row: FileRow): Promise<Uint8Array>;
  accountUpload(
    mount: AccountMount,
    target: string,
    body: ReadableStream<Uint8Array>,
    options: Omit<SpaceUploadOptions, 'signal'>,
  ): Promise<SpaceUploadResult | { status: number; message: string }>;
  accountPut(
    mount: AccountMount,
    target: string,
    kind: FileRow['kind'],
    data: Uint8Array | null,
    onlyNew?: boolean,
  ): Promise<boolean>;
  accountDelete(mount: AccountMount, target: string): Promise<void | boolean>;
  accountMove(mount: AccountMount, source: string, destination: string, onlyNew?: boolean): Promise<boolean>;
}

function accountId({ personKey, area, root }: AccountMount) {
  return 'account:' + r2Id(personKey) + ':' + area + ':' + root;
}

/** Validate the journal's virtual mount before translating only the local side. */
export function accountTransfer(
  authority: string,
  root: string,
  endpoint: (key: string) => TransferEndpoint,
  physical = (key: string) => key,
): TransferEndpoint {
  const resolve = (key: string, expected: string) => {
    if (authority !== expected) throw new Error('Account transfer authority mismatch');
    if (!mountedKey(root, '', key)) throw new Error('Invalid account file');
    return endpoint(key);
  };
  return {
    authority,
    async pin(key) {
      return resolve(key, authority).pin(physical(key));
    },
    async openPinned(op) {
      const store = resolve(op.srcKey, op.srcAuthority);
      return store.openPinned({ ...op, srcKey: physical(op.srcKey), srcAuthority: store.authority });
    },
    async publishExclusive(op, stream) {
      const store = resolve(op.dstKey, op.dstAuthority);
      return store.publishExclusive({ ...op, dstKey: physical(op.dstKey), dstAuthority: store.authority }, stream);
    },
    async probe(op) {
      const store = resolve(op.dstKey, op.dstAuthority);
      return store.probe({ ...op, dstKey: physical(op.dstKey), dstAuthority: store.authority });
    },
    async deletePinned(op) {
      const store = resolve(op.srcKey, op.srcAuthority);
      return store.deletePinned({ ...op, srcKey: physical(op.srcKey), srcAuthority: store.authority });
    },
  };
}

/** RPC errors do not preserve custom error prototypes. */
export function resolveAccountRows(
  authority: AccountAuthority,
  personKey: string,
  area: AccountMount['area'],
  root: string,
): WorkspaceRows {
  const mount = { personKey, area, root };
  const rpc: TransferEndpoint = {
    authority: accountId(mount),
    pin: (key) => authority.accountPin(mount, key),
    openPinned: (op) => authority.accountOpenPinned(mount, op),
    publishExclusive: (op, stream) => authority.accountPublishExclusive(mount, op, stream),
    probe: (op) => authority.accountProbe(mount, op),
    deletePinned: (op) => authority.accountDeletePinned(mount, op),
  };
  return {
    transfer: accountTransfer(rpc.authority, root, () => rpc),
    maxFileBytes: () => COMPUTER_MAX_FILE_BYTES,
    get: (target) => authority.accountGet(mount, target),
    children: (target) => authority.accountChildren(mount, target),
    openRange: (row, offset, length) => authority.accountOpenRange(mount, row, offset, length),
    load: (row) => authority.accountLoad(mount, row),
    async writeSpaceStream(target, body, { signal, ...options }) {
      signal?.throwIfAborted();
      // Signals cannot cross the RPC boundary. Propagate cancellation on the transferred stream.
      const stream = signal ? body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>(), { signal }) : body;
      const result = await authority.accountUpload(mount, target, stream, options);
      if ('status' in result) {
        throw new SpaceUploadError({ status: result.status, message: result.message });
      }
      return result;
    },
    async put(target, kind, data, onlyNew) {
      checkWrite(await authority.accountPut(mount, target, kind, data, onlyNew), target);
    },
    async delete(target) {
      checkWrite(await authority.accountDelete(mount, target), target);
    },
    async move(source, destination, onlyNew) {
      checkWrite(await authority.accountMove(mount, source, destination, onlyNew), destination);
    },
  };
}

function checkWrite(result: boolean | void, target: string) {
  if (result === false) throw new DestinationTaken({ target });
}

export async function accountWrite(operation: Promise<void>): Promise<boolean> {
  try {
    await operation;
    return true;
  } catch (error) {
    if (error instanceof DestinationTaken) return false;
    throw error;
  }
}

/** The virtual root is never a bucket prefix. Only the destination DO selects the physical layout. */
export function accountStore(
  bucket: R2Bucket,
  layout: StorageLayout,
  mount: AccountMount,
  storage?: DoFileStorage,
  mutations?: R2Mutations,
): WorkspaceRows {
  const { personKey, area, root } = mount;
  const key = r2Id(personKey);
  if (area !== 'personal' && area !== 'meta' && area !== 'scaffolds') throw new Error('Invalid account area');
  const legacy = area === 'scaffolds' ? 'scaffolds/people/' : area === 'meta' ? 'space/users/.meta/' : 'space/users/';
  const folder = area === 'personal' ? 'spaces/personal/' : area === 'meta' ? 'spaces/' : 'scaffolds/';
  const prefix = layout === 'v1' ? legacy + key + '/' : 'v2/accounts/' + key + '/' + folder;
  const rows = new R2FileStore(bucket, root, prefix, storage, mutations ? { mutations } : undefined);
  // On v2 custom and trash are siblings of meta rather than children.
  const physical = (target: string) => {
    if (layout !== 'v2' || area !== 'meta') return target;
    if (target === root) return root + '/meta';
    const relative = mountedKey(root, '', target);
    const [folder, id] = relative.split('/');
    if (folder === 'custom' || folder === 'trash') {
      if (id !== undefined) r2Id(id);
      return target;
    }
    return root + '/meta/' + relative;
  };
  return {
    transfer: accountTransfer(accountId(mount), root, () => rows.transfer, physical),
    maxFileBytes: () => rows.maxFileBytes(),
    async get(target) {
      if (target === root) return rows.get(root);
      const row = await rows.get(physical(target));
      return row && { ...row, path: target };
    },
    async children(target) {
      const dir = physical(target);
      return (await rows.children(dir)).map((row) => ({ ...row, path: target + row.path.slice(dir.length) }));
    },
    openRange: (row, offset, length) => rows.openRange({ ...row, path: physical(row.path) }, offset, length),
    load: (row) => rows.load({ ...row, path: physical(row.path) }),
    writeSpaceStream: (target, ...args) => rows.writeSpaceStream(physical(target), ...args),
    put: (target, ...args) => rows.put(physical(target), ...args),
    delete: (target) => rows.delete(physical(target)),
    move: (source, destination, onlyNew) => rows.move(physical(source), physical(destination), onlyNew),
  };
}
