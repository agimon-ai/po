import { artifactRoot, hostArtifactRoot } from '@agimon-ai/po-artifact/artifactFiles';
import { piAgentDirectory } from '@agimon-ai/po-core/piSettings';

import { DestinationTaken } from '../dataTypes/doFileSystemErrors';
import { artifactPath } from './artifactPath';
import { COMPUTER_MAX_FILE_BYTES, type FileRoute, type WorkspaceRows } from './computerFileStore';
import { DO_HOME, type DoFileStorage, type FileRow } from './doFileSystem';
// One folder of the session's file system in an R2 bucket (`PO_ARTIFACTS`): the artifact folders, so their files
// outlive the object's 1 MiB rows and can be read from outside it. `DoFileSystem` keeps the path and error rules.
import { durableObjectPath } from './durableObjectPath';
import { mountedKey, r2Id, r2WriteMetadata } from './r2Keys';
import { moveR2 } from './r2Moves';
import { r2Transfer } from './r2Transfer';
import { SessionObjectMutations } from './sessionObjectMutations';
import { firstVisible, uploadSpaceFile, type SpaceUploadOptions } from './spaceUpload';
import type { TransferEndpoint } from './transferAdapter';

export interface R2Mutations {
  blocked?(key: string): boolean | Promise<boolean>;
  hidden(key: string): boolean | Promise<boolean>;
  put(
    key: string,
    value: Parameters<R2Bucket['put']>[1],
    size: number,
    options?: R2PutOptions,
    movePeerKey?: string,
    peerVersion?: string,
  ): Promise<Pick<R2Object, 'key' | 'version' | 'size' | 'etag' | 'uploaded' | 'customMetadata'> | null>;
  /** Compare expectedVersion under the owning key lock and quarantine uncertain deletes. */
  delete(key: string, expectedVersion?: string, movePeerKey?: string): Promise<void>;
}

/** R2 lists and deletes at most this many keys a call. */
const R2_PAGE = 1000;

// Routes can be constructed afresh on every RPC to the same Durable Object.
const mutationTails = new WeakMap<DoFileStorage | R2FileStore, Promise<void>>();

/**
 * Files are objects under `prefix`, named by their path below `root`. A folder is a zero-byte object whose key ends
 * with `/`, so an empty folder persists; a folder that only has objects below it, such as one uploaded from outside,
 * is still a folder. `root` itself always exists.
 * ponytail: files are read and written whole, up to 32 MiB. Add ranged reads in `DoBinaryReader` for larger ones.
 */
export class R2FileStore implements WorkspaceRows {
  private readonly mutations?: R2Mutations;
  readonly transfer: TransferEndpoint;

  constructor(
    private readonly bucket: R2Bucket,
    private readonly root: string,
    /** Ends with `/`. Everything this store reads or writes is under it. */
    private readonly prefix: string,
    private readonly storage?: DoFileStorage,
    options?: {
      /** Every writer to this prefix uses the same local storage queue. */
      exclusiveWriter?: true;
      /** Every writer routes through the same version-checking mutation authority. */
      fencedSource?: true;
      mutations?: R2Mutations;
    },
  ) {
    this.mutations = options?.mutations;
    this.transfer = r2Transfer(
      bucket,
      prefix,
      (target) => {
        const key = this.key(target);
        if (target === root || this.memberContainer(key)) throw new Error('Invalid R2 transfer target');
        return key;
      },
      (run) => this.mutate(run),
      (!!storage && options?.exclusiveWriter === true) || (!!this.mutations && options?.fencedSource === true),
      this.mutations,
    );
  }

  maxFileBytes(): number {
    return COMPUTER_MAX_FILE_BYTES;
  }

  writeSpaceStream(target: string, body: ReadableStream<Uint8Array>, options: SpaceUploadOptions) {
    if (target === this.root) throw new Error('Invalid Space upload target');
    return this.mutate(() => uploadSpaceFile(this.bucket, this.key(target), body, options, this.mutations));
  }

  private key(target: string): string {
    return mountedKey(this.root, this.prefix, target);
  }

  // Recursive mkdir walks through the member and incarnation container before reaching a
  // ledger-owned directory. These structural ancestors must never become bucket objects.
  private memberContainer(key: string): boolean {
    if (!/^v2\/orgs\/[A-Za-z0-9_-]+\/members\/$/.test(this.prefix)) return false;
    return /^[A-Za-z0-9_-]{1,128}(?:\/incarnations)?$/.test(key.slice(this.prefix.length));
  }

  // R2 has no conditional delete. Keep local writes out of the version-check/delete window.
  private mutate<T>(run: () => Promise<T>): Promise<T> {
    const owner = this.storage ?? this;
    const result = (mutationTails.get(owner) ?? Promise.resolve()).then(run);
    mutationTails.set(
      owner,
      result.then(
        () => undefined,
        () => undefined,
      ),
    );
    return result;
  }

  async get(target: string): Promise<FileRow | undefined> {
    if (target === this.root) return { path: target, kind: 'directory', size: 0, mtimeMs: 0 };
    const key = this.key(target);
    if (this.memberContainer(key)) return { path: target, kind: 'directory', size: 0, mtimeMs: 0 };
    const file = (await this.mutations?.hidden(key)) ? null : await this.bucket.head(key);
    if (file)
      return {
        path: target,
        kind: 'file',
        ...(file.version && { r2Version: file.version, r2Etag: file.etag }),
        size: file.size,
        mtimeMs: file.uploaded.getTime(),
      };
    const first = await firstVisible(this.bucket, key + '/', this.mutations);
    return first ? { path: target, kind: 'directory', size: 0, mtimeMs: first.uploaded.getTime() } : undefined;
  }

  async children(directory: string): Promise<FileRow[]> {
    const prefix = `${this.key(directory)}/`;
    const rows: FileRow[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.bucket.list({ prefix, delimiter: '/', limit: R2_PAGE, ...(cursor ? { cursor } : {}) });
      for (const object of page.objects) {
        // The folder's own marker is not one of its children.
        if (object.key === prefix || (await this.mutations?.hidden(object.key))) continue;
        rows.push({
          path: durableObjectPath.join(directory, object.key.slice(prefix.length)),
          kind: 'file',
          size: object.size,
          mtimeMs: object.uploaded.getTime(),
        });
      }
      for (const folder of page.delimitedPrefixes) {
        if (this.mutations && !(await firstVisible(this.bucket, folder, this.mutations))) continue;
        rows.push({
          path: durableObjectPath.join(directory, folder.slice(prefix.length, -1)),
          kind: 'directory',
          size: 0,
          mtimeMs: 0,
        });
      }
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    return rows;
  }

  async openRange(row: FileRow, offset: number, length: number): Promise<Uint8Array> {
    const key = this.key(row.path);
    if (
      !row.r2Version ||
      !row.r2Etag ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isSafeInteger(length) ||
      length < 0 ||
      length > 1024 * 1024 ||
      offset > row.size - length
    )
      throw new RangeError('Invalid R2 range');
    if (await this.mutations?.hidden(key)) throw Object.assign(new Error('R2 version unavailable'), { code: 'ESTALE' });
    if (!length) return new Uint8Array();
    const object = await this.bucket.get(key, { range: { offset, length }, onlyIf: { etagMatches: row.r2Etag } });
    if (!object || !('body' in object)) throw Object.assign(new Error('R2 version unavailable'), { code: 'ESTALE' });
    if (
      object.version !== row.r2Version ||
      object.size !== row.size ||
      !object.range ||
      !('length' in object.range) ||
      object.range.length !== length ||
      object.range.offset !== offset
    ) {
      await object.body.cancel();
      throw Object.assign(new Error('R2 version or range mismatch'), { code: 'ESTALE' });
    }
    const bytes = new Uint8Array(await object.arrayBuffer());
    if (bytes.length !== length) throw new Error('Truncated R2 range');
    return bytes;
  }

  async load(row: FileRow): Promise<Uint8Array> {
    const key = this.key(row.path);
    const object = (await this.mutations?.hidden(key)) ? null : await this.bucket.get(key);
    if (!object) throw new Error(`The file ${row.path} is no longer stored.`);
    return new Uint8Array(await object.arrayBuffer());
  }

  async put(target: string, kind: FileRow['kind'], content: Uint8Array | null, onlyNew?: boolean): Promise<void> {
    if (kind === 'directory' && this.memberContainer(this.key(target))) return;
    await this.mutate(() =>
      this.write(kind === 'directory' ? `${this.key(target)}/` : this.key(target), content, onlyNew, target),
    );
  }

  /** Storage-level conditional replacement: succeeds only if the current R2 object ETag matches `expectedEtag`. */
  async replaceIfEtagMatches(target: string, content: Uint8Array, expectedEtag: string): Promise<boolean> {
    return this.mutate(async () => {
      const key = this.key(target);
      const customMetadata = await r2WriteMetadata(key, content);
      const result = await this.putBytes(key, content, {
        onlyIf: { etagMatches: expectedEtag },
        ...(customMetadata && { customMetadata }),
      });
      return result !== null;
    });
  }

  /** Reads the current R2 ETag for a file, or undefined if absent. */
  async headEtag(target: string): Promise<string | undefined> {
    const key = this.key(target);
    if (await this.mutations?.hidden(key)) return undefined;
    const head = await this.bucket.head(key);
    return head?.etag;
  }

  private putBytes(key: string, bytes: Uint8Array | ArrayBuffer, options?: R2PutOptions) {
    return this.mutations
      ? this.mutations.put(key, bytes, bytes.byteLength, options)
      : this.bucket.put(key, bytes, options);
  }

  /** `onlyNew` writes only while the key is absent: R2 checks it in the same request, across every object. */
  private async write(key: string, content: Uint8Array | ArrayBuffer | null, onlyNew: boolean | undefined, at: string) {
    const options = onlyNew ? { onlyIf: { etagDoesNotMatch: '*' } } : undefined;
    const bytes = content ?? new Uint8Array();
    const customMetadata = await r2WriteMetadata(key, bytes);
    if ((await this.putBytes(key, bytes, customMetadata ? { ...options, customMetadata } : options)) === null)
      throw new DestinationTaken({ target: at });
  }

  /** A file, or a folder with everything below it. */
  async delete(target: string): Promise<void> {
    return this.mutate(() => this.clear(target));
  }

  private async clear(target: string): Promise<void> {
    const key = this.key(target);
    if (this.mutations) {
      if (target !== this.root) await this.mutations.delete(key);
    } else await this.bucket.delete([key]);
    // Restart at the prefix boundary after each batch so deleting a page cannot skip its successor.
    for (;;) {
      const page = await this.bucket.list({ prefix: `${key}/`, limit: R2_PAGE });
      if (this.mutations) {
        for (const obj of page.objects) await this.mutations.delete(obj.key, obj.version);
      } else if (page.objects.length) await this.bucket.delete(page.objects.map((object) => object.key));
      if (!page.truncated) return;
      if (!page.objects.length) throw new Error('R2 delete made no progress');
    }
  }

  /** R2 has no rename: each object is copied to its new key, then the old keys are deleted. */
  async move(source: string, destination: string, onlyNew?: boolean): Promise<void> {
    const from = this.key(source);
    const to = this.key(destination);
    if (from === to) return;
    if (from.startsWith(to + '/') || to.startsWith(from + '/')) throw new Error('Overlapping R2 move');
    const storage = this.storage;
    if (!storage) throw new Error('R2 move requires durable storage');
    return this.mutate(() =>
      moveR2(storage, this.bucket, from, to, destination, !!onlyNew, () => this.clear(destination), this.mutations),
    );
  }
}

/**
 * The artifact folders in the bucket. Keys start with the id of the owner object the caller resolves, one per org on
 * the hosted service, so a session and its owner name the same objects and no other owner's. The roots are the ones
 * po-artifact computes from the same empty environment. `sessionId` adds that session's own folder to the shared shelf.
 * A subagent passes its parent as `folderSessionId`: what it saves in its own folder lands in the parent's, where the
 * person looks.
 */
export function artifactRoutes(
  bucket: R2Bucket | undefined,
  ownerId: string,
  sessionId?: string,
  folderSessionId = sessionId,
  prefixes?: { shelf: string; artifacts: string },
  storage?: DoFileStorage,
  mutations?: SessionObjectMutations,
  shelfMutations?: R2Mutations,
): FileRoute[] {
  if (!bucket) return [];
  const shelf = hostArtifactRoot(artifactPath, {}, DO_HOME);
  const routes: FileRoute[] = [
    {
      root: shelf,
      rows: new R2FileStore(bucket, shelf, prefixes?.shelf ?? ownerId + '/shelf/', storage, {
        mutations: shelfMutations,
      }),
    },
  ];
  // A session id the artifact folder cannot be named after has no folder to route.
  if (sessionId !== undefined && folderSessionId !== undefined && /^[a-zA-Z0-9_-]+$/u.test(sessionId)) {
    const session = artifactRoot(artifactPath, sessionId, {}, DO_HOME);
    routes.push({
      root: session,
      rows: new R2FileStore(
        bucket,
        session,
        prefixes?.artifacts ?? sessionArtifactPrefix(ownerId, folderSessionId),
        storage,
        { mutations, fencedSource: mutations instanceof SessionObjectMutations ? true : undefined },
      ),
    });
  }
  return routes;
}

/** Where one session's artifact folder lives in the bucket. The session records it, so deleting the session can empty it. */
export function sessionArtifactPrefix(ownerId: string, sessionId: string): string {
  return `${ownerId}/sessions/${sessionId}/`;
}

/** Deletes every object of a deleted session's artifact folder. The shelf is not the session's to delete. */
export async function deleteArtifactFolder(bucket: R2Bucket, prefix: string): Promise<void> {
  await new R2FileStore(bucket, '/', prefix).delete('/');
}

/** Bytes one owner's artifacts hold in the bucket: its shelf and every session folder. */
export async function artifactBytes(bucket: R2Bucket, ownerId: string, hostedOrg?: string): Promise<number> {
  const prefix = hostedOrg === undefined ? `${ownerId}/` : `v2/orgs/${r2Id(hostedOrg)}/`;
  let bytes = 0;
  let cursor: string | undefined;
  // ponytail: sums a listing on every read, capped at 20 pages (20,000 objects) and low past that. Keep a running
  // total beside the usage tables once an owner holds that many.
  for (let page = 0; page < 20; page += 1) {
    const listed = await bucket.list({ prefix, limit: R2_PAGE, ...(cursor ? { cursor } : {}) });
    for (const object of listed.objects) {
      const relative = object.key.slice(prefix.length);
      if (
        hostedOrg === undefined ||
        relative.startsWith('shared/shelf/') ||
        /^workspaces\/[^/]+\/sessions\/[^/]+\/artifacts\//u.test(relative)
      )
        bytes += object.size;
    }
    if (!listed.truncated) break;
    cursor = listed.cursor;
  }
  return bytes;
}

/** po-runner keeps a session's finished runs for this long (its `EDGE_RUN_MAX_AGE_MS`). */
export const RUNNER_LOG_MAX_AGE_MS = 6 * 60 * 60_000;

/** Where one session's finished runs live in the bucket. Outside the owner's artifact keys, so usage does not count them. */
export function runnerLogPrefix(ownerId: string, sessionId: string): string {
  return `runner-logs/${ownerId}/${sessionId}/`;
}

/**
 * The folder po-runner writes finished runs to (its `edgeRunFolder` over the same empty environment), in the bucket.
 * Each package's tests pin `po-runner-logs/<sessionId>`, so neither can move it alone.
 */
export function runnerLogRoutes(
  bucket: R2Bucket | undefined,
  ownerId: string,
  sessionId: string,
  prefix?: string,
  storage?: DoFileStorage,
): FileRoute[] {
  if (!bucket || !/^[a-zA-Z0-9_-]+$/u.test(sessionId)) return [];
  const root = durableObjectPath.join(piAgentDirectory({}, DO_HOME, durableObjectPath), 'po-runner-logs', sessionId);
  return [{ root, rows: new R2FileStore(bucket, root, prefix ?? runnerLogPrefix(ownerId, sessionId), storage) }];
}

/** Deletes the run files under `prefix` uploaded before `before`. Returns when the oldest one left was uploaded. */
export async function pruneRunnerLogs(bucket: R2Bucket, prefix: string, before: number): Promise<number | undefined> {
  let oldest: number | undefined;
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix, limit: R2_PAGE, ...(cursor ? { cursor } : {}) });
    const expired: string[] = [];
    for (const object of page.objects) {
      const uploaded = object.uploaded.getTime();
      if (uploaded < before) expired.push(object.key);
      else oldest = Math.min(oldest ?? uploaded, uploaded);
    }
    if (expired.length) await bucket.delete(expired);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return oldest;
}
