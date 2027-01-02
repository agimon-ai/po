import type { PoOpenedRegisteredFile } from '@agimon-ai/po-core/packageApi';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import { Cache, Effect } from 'effect';

import {
  TEMP_TRIM_KEEP,
  TEMP_TRIM_MAX,
  TEMP_TRIM_MAX_AGE_MS,
  TEMP_TRIM_SKIP,
  WORKFLOW_ARTIFACT_DIRECTORIES,
} from '../../constants/artifacts';
import { ArtifactAccessError } from '../../dataTypes/artifactAccessErrors';
import { ScanFailure } from '../../dataTypes/artifactFilesErrors';
import type {
  ArtifactItem,
  ArtifactReadOptions,
  ArtifactSnapshot,
  ArtifactWorkflowVisibility,
} from '../../types/artifacts';
import type { ArtifactPath } from './artifactPaths';
import {
  artifactMimeType,
  artifactRoot,
  artifactSegments,
  validateArtifactRead,
  workflowHidden,
} from './artifactPaths';

export { artifactMimeType, artifactRoot, hostArtifactRoot, isArtifactAccessError } from './artifactPaths';
export { resolveWorkspaceArtifactRoot } from './customRoot';
export { validateArtifactParent } from './artifactPaths';

type ArtifactFilesDriver = NonNullable<FileSystem['artifactFiles']>;
export interface ArtifactFileStat {
  isDirectory(): boolean;
  isFile(): boolean;
  isSymbolicLink(): boolean;
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
}
export interface ArtifactFileHandle {
  stat(): Promise<ArtifactFileStat>;
  read(buffer: Uint8Array, offset: number, length: number, position: number): Promise<{ readonly bytesRead: number }>;
  toWebStream?(start: number, end: number): ReadableStream<Uint8Array>;
  close(): Promise<void>;
}
export type ArtifactFilesCapability = FileSystem | ArtifactFilesDriver;

function isArtifactFilesDriver(value: ArtifactFilesCapability | undefined): value is ArtifactFilesDriver {
  return typeof value === 'object' && value !== null && 'openContainedRead' in value && 'openExclusiveWrite' in value;
}

function resolveDriverOptional(fs: ArtifactFilesCapability | undefined): ArtifactFilesDriver | undefined {
  if (isArtifactFilesDriver(fs)) return fs;
  return fs?.artifactFiles;
}

function resolveDriver(fs: ArtifactFilesCapability | undefined): ArtifactFilesDriver {
  const driver = resolveDriverOptional(fs);
  if (!driver) throw new ArtifactAccessError({ message: 'Artifacts are unavailable on this host.', status: 503 });
  return driver;
}

/** Other processes write to the disk, so the session rescans its folder on a timer. */
export const ARTIFACTS_CHANGE_OUTSIDE_SESSION = true;

export function artifactFileSystemAvailable(fs?: ArtifactFilesCapability): boolean {
  return resolveDriverOptional(fs) !== undefined;
}

/** A copy still being written: promoters write `.<name>.tmp` and rename it into place. */
const IN_FLIGHT_COPY = /^\..+\.tmp$/u;
function inside(path: ArtifactPath, root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function codeOf(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error ? String(error.code) : undefined;
}

/** The owned directories must not redirect artifact access through a symlink. */
async function checkedRoot(driver: ArtifactFilesDriver, path: ArtifactPath, root: string): Promise<string> {
  const base = path.dirname(root);
  for (const directory of [base, root]) {
    const stat = await driver.lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink())
      throw new ArtifactAccessError({ message: 'The artifact folder is unavailable.', status: 403 });
  }
  const realBase = await driver.realpath(base);
  const realRoot = await driver.realpath(root);
  if (!inside(path, realBase, realRoot))
    throw new ArtifactAccessError({ message: 'The artifact folder is outside its storage directory.', status: 403 });
  return realRoot;
}

export async function ensureArtifactRoot(
  path: ArtifactPath,
  root: string,
  fs?: ArtifactFilesCapability,
): Promise<void> {
  const driver = resolveDriver(fs);
  await driver.mkdir(path.dirname(root), { recursive: true, mode: 0o700 });
  await driver.mkdir(root, { recursive: true, mode: 0o700 });
  await checkedRoot(driver, path, root);
}

/** Open without following mutable ancestors. Node exposes no portable openat API. */
async function openContained(
  driver: ArtifactFilesDriver,
  root: string,
  segments: string[],
): Promise<ArtifactFileHandle> {
  if (driver.platform !== 'darwin' && driver.platform !== 'linux')
    throw new ArtifactAccessError({ message: 'Secure artifact reads require macOS or Linux.', status: 403 });
  return driver.openContainedRead(root, segments);
}

function accessError(error: unknown, action: string): Error {
  if (error instanceof ArtifactAccessError) return error;
  if (codeOf(error) === 'ENOENT' || codeOf(error) === 'ENOTDIR')
    return new ArtifactAccessError({ message: 'The artifact no longer exists.', status: 404 });
  if (codeOf(error) === 'EACCES' || codeOf(error) === 'EPERM' || codeOf(error) === 'ELOOP')
    return new ArtifactAccessError({ message: `The artifact cannot be ${action}.`, status: 403 });
  return error instanceof Error ? error : new Error(`The artifact could not be ${action}.`, { cause: error });
}

async function cleanUpArtifact(driver: ArtifactFilesDriver, work: Promise<void>, action: string): Promise<void> {
  try {
    await work;
  } catch (error) {
    // These low-level Node helpers also run without a Po service context. Do not log private paths.
    driver.emitWarning(
      `Artifact cleanup could not ${action} (${codeOf(error) ?? 'unknown error'}).`,
      'PO_ARTIFACT_CLEANUP',
    );
  }
}

async function unlinkIfPresent(driver: ArtifactFilesDriver, file: string): Promise<void> {
  try {
    await driver.unlink(file);
  } catch (error) {
    if (codeOf(error) !== 'ENOENT') throw error;
  }
}

/** One guarded open shared by metadata, text and byte reads. The caller closes the handle. */
export async function openArtifact(
  path: ArtifactPath,
  root: string,
  requested: string | undefined,
  workflowVisible?: ArtifactWorkflowVisibility,
  fs?: ArtifactFilesCapability,
  options?: ArtifactReadOptions,
): Promise<{ handle: ArtifactFileHandle; stat: ArtifactFileStat; path: string; mimeType: string }> {
  const segments = validateArtifactRead(requested, workflowVisible);
  try {
    const driver = resolveDriver(fs);
    const realRoot = await checkedRoot(driver, path, root);
    const candidate = path.resolve(realRoot, requested!);
    if (!inside(path, realRoot, candidate))
      throw new ArtifactAccessError({ message: 'The artifact is outside this session folder.', status: 403 });
    let current = realRoot;
    let target: string | undefined;
    for (let index = 0; index < segments.length; index += 1) {
      current = path.join(current, segments[index]!);
      const stat = await driver.lstat(current);
      const leaf = index === segments.length - 1;
      if (stat.isSymbolicLink()) {
        if (!leaf || !options?.followFileSymlinks)
          throw new ArtifactAccessError({ message: 'Artifact symlinks cannot be read here.', status: 403 });
        const link = await driver.readlink(candidate).catch((error: unknown) => {
          if (codeOf(error) === 'EINVAL')
            throw new ArtifactAccessError({
              message: 'The artifact link changed while it was opened. Try again.',
              status: 403,
            });
          throw error;
        });
        target = path.isAbsolute(link) ? link : `${path.dirname(candidate)}/${link}`;
      } else if (leaf ? !stat.isFile() : !stat.isDirectory()) {
        // Reached only inside the session folder and past the workflow privacy check, so naming a folder reveals nothing new.
        if (leaf && stat.isDirectory())
          throw new ArtifactAccessError({ message: 'This is a folder.', status: 404, code: 'folder' });
        throw new ArtifactAccessError({ message: 'The artifact is not a regular file.', status: 404 });
      }
    }
    // Resolve the link payload, not the original path: a swapped ancestor alone cannot redirect a normal file read.
    const real = await driver.realpath(target ?? candidate);
    const contained = inside(path, realRoot, real);
    if (target === undefined && !contained)
      throw new ArtifactAccessError({ message: 'The artifact is outside this session folder.', status: 403 });
    const expected = await driver.lstat(real);
    let targetRoot = realRoot;
    let targetSegments = segments;
    if (target !== undefined) {
      if (!expected.isFile() || IN_FLIGHT_COPY.test(path.basename(real)))
        throw new ArtifactAccessError({
          message: 'The artifact link does not point to a previewable file.',
          status: 404,
        });
      if (contained) {
        targetSegments = validateArtifactRead(path.relative(realRoot, real).split(path.sep).join('/'), workflowVisible);
      } else {
        // This session's visibility callback cannot authorize another session's workflow files.
        const storageRoot = path.dirname(realRoot);
        if (
          inside(path, storageRoot, real) &&
          WORKFLOW_ARTIFACT_DIRECTORIES.includes(path.relative(storageRoot, real).split(path.sep)[1] ?? '')
        )
          throw new ArtifactAccessError({ message: 'This workflow file is private.', status: 403 });
        targetRoot = path.parse(real).root;
        targetSegments = path.relative(targetRoot, real).split(path.sep);
      }
    }
    // Open the checked target, never the mutable link, using the same no-follow walk as ordinary files.
    const handle = await openContained(driver, targetRoot, targetSegments);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.dev !== expected.dev || stat.ino !== expected.ino)
        throw new ArtifactAccessError({ message: 'The artifact changed while it was opened. Try again.', status: 403 });
      return { handle, stat, path: requested!, mimeType: artifactMimeType(path, requested!) };
    } catch (error) {
      await handle.close();
      throw error;
    }
  } catch (error) {
    throw accessError(error, 'read');
  }
}

/** Bound allocation and read length even when the file grows after its metadata was read. */
export async function readArtifactBytes(handle: ArtifactFileHandle, size: number, offset = 0): Promise<Uint8Array> {
  const bytes = new Uint8Array(size);
  let read = 0;
  while (read < size) {
    const result = await handle.read(bytes, read, size - read, offset + read);
    if (result.bytesRead === 0) break;
    read += result.bytesRead;
  }
  return bytes.subarray(0, read);
}

export interface CreateArtifactTextOptions {
  readonly mode?: number;
  readonly dirMode?: number;
  readonly createRoot?: boolean;
}

/** Walk to the parent folder without following symlinks, creating missing folders on request. */
async function containedParent(
  driver: ArtifactFilesDriver,
  path: ArtifactPath,
  realRoot: string,
  segments: string[],
  create: boolean,
  dirMode = 0o700,
): Promise<string> {
  let directory = realRoot;
  for (const segment of segments.slice(0, -1)) {
    directory = path.join(directory, segment);
    if (create)
      await driver.mkdir(directory, { mode: dirMode }).catch((error: unknown) => {
        if (codeOf(error) !== 'EEXIST') throw error;
      });
    const stat = await driver.lstat(directory);
    if (stat.isSymbolicLink() || !stat.isDirectory())
      throw new ArtifactAccessError({ message: 'The artifact folder is not a directory.', status: 403 });
  }
  return directory;
}

async function sameText(
  driver: ArtifactFilesDriver,
  path: ArtifactPath,
  root: string,
  requested: string,
  bytes: Uint8Array,
): Promise<boolean> {
  try {
    const file = await openArtifact(path, root, requested, undefined, driver);
    try {
      if (file.stat.size !== bytes.length) return false;
      const existing = await readArtifactBytes(file.handle, file.stat.size);
      return existing.length === bytes.length && bytes.every((byte, index) => byte === existing[index]);
    } finally {
      await file.handle.close();
    }
  } catch (error) {
    if (error instanceof ArtifactAccessError) return false;
    throw error;
  }
}

/**
 * Publish text through a same-folder temp file and rename, skipping identical content so mtimes stay stable.
 * ponytail: best-effort same-user guards, not race-resistant. Linux checks ancestors with lstat only;
 * walk with openat-style /proc/self/fd handles like openContained if artifacts cross a trust boundary.
 */
export async function writeArtifactText(
  path: ArtifactPath,
  root: string,
  requested: string,
  text: string | Uint8Array,
  fs?: ArtifactFilesCapability,
): Promise<void> {
  const segments = artifactSegments(requested);
  const driver = resolveDriver(fs);
  if (driver.platform !== 'darwin' && driver.platform !== 'linux')
    throw new ArtifactAccessError({ message: 'Secure artifact writes require macOS or Linux.', status: 403 });
  const bytes = typeof text === 'string' ? new TextEncoder().encode(text) : new Uint8Array(text);
  try {
    await ensureArtifactRoot(path, root, driver);
    const directory = await containedParent(driver, path, await checkedRoot(driver, path, root), segments, true);
    if (await sameText(driver, path, root, requested, bytes)) return;
    const temp = path.join(directory, `.${segments.at(-1)!}.${crypto.randomUUID()}.tmp`);
    // Darwin O_NOFOLLOW_ANY refuses a symlink in any component; O_EXCL refuses one at the leaf.
    const handle = await driver.openExclusiveWrite(temp, 0o600);
    try {
      await handle.writeFile(bytes);
      await handle.close();
      await driver.rename(temp, path.join(directory, segments.at(-1)!));
      invalidateArtifactListCache(path, root);
    } catch (error) {
      await cleanUpArtifact(driver, handle.close(), 'close the temporary file');
      await cleanUpArtifact(driver, unlinkIfPresent(driver, temp), 'remove the temporary file');
      throw error;
    }
  } catch (error) {
    throw accessError(error, 'written');
  }
}

/**
 * Create a new artifact without ever replacing an existing file across writers:
 * writes an O_CREAT | O_EXCL temp file and publishes via linkNoClobber() (409 on EEXIST).
 */
export async function createArtifactText(
  path: ArtifactPath,
  root: string,
  requested: string,
  text: string | Uint8Array,
  fs?: ArtifactFilesCapability,
  options?: CreateArtifactTextOptions,
): Promise<void> {
  const segments = artifactSegments(requested);
  const driver = resolveDriver(fs);
  if (driver.platform !== 'darwin' && driver.platform !== 'linux')
    throw new ArtifactAccessError({ message: 'Secure artifact writes require macOS or Linux.', status: 403 });
  const mode = options?.mode ?? 0o600;
  const dirMode = options?.dirMode ?? 0o700;
  const createRoot = options?.createRoot ?? true;
  const bytes = typeof text === 'string' ? new TextEncoder().encode(text) : new Uint8Array(text);
  try {
    if (createRoot) await ensureArtifactRoot(path, root, driver);
    const directory = await containedParent(
      driver,
      path,
      await checkedRoot(driver, path, root),
      segments,
      true,
      dirMode,
    );
    const destination = path.join(directory, segments.at(-1)!);
    const temp = path.join(directory, `.${segments.at(-1)!}.${crypto.randomUUID()}.tmp`);
    const handle = await driver.openExclusiveWrite(temp, mode);
    try {
      await handle.writeFile(bytes);
      await handle.sync();
      await handle.close();
      try {
        await linkNoClobber(driver, temp, destination);
        invalidateArtifactListCache(path, root);
      } catch (linkError) {
        const code = codeOf(linkError);
        if (!createRoot && (code === 'EPERM' || code === 'ENOTSUP' || code === 'EOPNOTSUPP')) {
          throw new ArtifactAccessError({
            message: 'Exclusive confined writes are unavailable on this filesystem.',
            status: 503,
          });
        }
        throw linkError;
      }
    } finally {
      await cleanUpArtifact(driver, handle.close(), 'close the temporary file');
      await cleanUpArtifact(driver, unlinkIfPresent(driver, temp), 'remove the temporary file');
    }
  } catch (error) {
    throw accessError(error, 'created');
  }
}

/** True if removed or already absent; false if a non-empty folder was kept. Never deletes recursively. */
export async function removeArtifact(
  path: ArtifactPath,
  root: string,
  requested: string,
  fs?: ArtifactFilesCapability,
): Promise<boolean> {
  const segments = artifactSegments(requested);
  try {
    const driver = resolveDriver(fs);
    const target = path.join(
      await containedParent(driver, path, await checkedRoot(driver, path, root), segments, false),
      segments.at(-1)!,
    );
    const stat = await driver.lstat(target);
    if (stat.isFile()) await driver.unlink(target);
    else if (!stat.isDirectory())
      throw new ArtifactAccessError({ message: 'The artifact is not a file or folder.', status: 403 });
    else await driver.rmdir(target);
    invalidateArtifactListCache(path, root);
    return true;
  } catch (error) {
    const code = codeOf(error);
    if (code === 'ENOENT') return true;
    if (code === 'ENOTEMPTY' || code === 'EEXIST') return false;
    throw accessError(error, 'removed');
  }
}

const COPY_CHUNK_BYTES = 1024 * 1024;

/** Publish without replacing: link() refuses an existing name, unlike rename(). */
async function linkNoClobber(driver: ArtifactFilesDriver, source: string, destination: string): Promise<void> {
  await driver.link(source, destination).catch((error: unknown) => {
    if (codeOf(error) === 'EEXIST')
      throw new ArtifactAccessError({
        message: 'Artifacts already has a file with this name. Rename one first.',
        status: 409,
      });
    throw error;
  });
}

/**
 * Move one file between artifact roots, keeping its relative path. It never overwrites and never deletes
 * the source before the destination is published. Across mounts (EXDEV) it copies, checks the size, then
 * publishes. If the source changed or cannot be removed afterwards, it stays and `partial` says why.
 * ponytail: best-effort same-user guards like writeArtifactText; ancestors are checked with lstat only.
 */
export async function moveArtifact(
  path: ArtifactPath,
  sourceRoot: string,
  targetRoot: string,
  requested: string,
  workflowVisible?: ArtifactWorkflowVisibility,
  fs?: ArtifactFilesCapability,
): Promise<{ partial?: string }> {
  const segments = validateArtifactRead(requested, workflowVisible);
  const driver = resolveDriver(fs);
  if (driver.platform !== 'darwin' && driver.platform !== 'linux')
    throw new ArtifactAccessError({ message: 'Secure artifact moves require macOS or Linux.', status: 403 });
  const file = await openArtifact(path, sourceRoot, requested, workflowVisible, driver);
  try {
    const source = path.join(await checkedRoot(driver, path, sourceRoot), ...segments);
    await ensureArtifactRoot(path, targetRoot, driver);
    const directory = await containedParent(driver, path, await checkedRoot(driver, path, targetRoot), segments, true);
    const destination = path.join(directory, segments.at(-1)!);
    try {
      await linkNoClobber(driver, source, destination);
      const linked = await driver.lstat(destination);
      if (linked.dev !== file.stat.dev || linked.ino !== file.stat.ino) {
        try {
          await unlinkIfPresent(driver, destination);
        } catch (error) {
          throw new ArtifactAccessError({
            message: `The artifact changed during the move and the destination could not be removed (${codeOf(error) ?? 'unknown error'}). The source was kept. Check the destination before retrying.`,
            status: 503,
          });
        }
        throw new ArtifactAccessError({ message: 'The artifact changed while it was moved. Try again.', status: 403 });
      }
    } catch (error) {
      if (!['EXDEV', 'ENOTSUP', 'EOPNOTSUPP'].includes(codeOf(error) ?? '')) throw error;
      const temp = path.join(directory, `.${segments.at(-1)!}.${crypto.randomUUID()}.tmp`);
      const output = await driver.openExclusiveWrite(temp, 0o600);
      try {
        let copied = 0;
        for (;;) {
          const chunk = await readArtifactBytes(file.handle, COPY_CHUNK_BYTES, copied);
          if (chunk.byteLength === 0) break;
          await output.write(chunk, 0, chunk.byteLength, copied);
          copied += chunk.byteLength;
        }
        await output.sync();
        await output.close();
        if (copied !== file.stat.size)
          throw new ArtifactAccessError({
            message: 'The artifact changed while it was moved. Try again.',
            status: 403,
          });
        await linkNoClobber(driver, temp, destination);
      } finally {
        await cleanUpArtifact(driver, output.close(), 'close the temporary file');
        await cleanUpArtifact(driver, unlinkIfPresent(driver, temp), 'remove the temporary file');
      }
    }
    const now = await driver.lstat(source).catch(() => undefined);
    if (
      !now ||
      now.dev !== file.stat.dev ||
      now.ino !== file.stat.ino ||
      now.size !== file.stat.size ||
      now.mtimeMs !== file.stat.mtimeMs
    )
      return { partial: 'The session copy changed during the move, so it was kept.' };
    try {
      await driver.unlink(source);
    } catch (error) {
      // The reason reaches the browser, so it names the error code, never the local path.
      return {
        partial: `The session copy could not be removed (${codeOf(error) ?? 'unknown error'}), so it was kept.`,
      };
    }
    invalidateArtifactListCache(path, sourceRoot);
    invalidateArtifactListCache(path, targetRoot);
    return {};
  } catch (error) {
    throw accessError(error, 'moved');
  } finally {
    await file.handle.close();
  }
}
/** Discover persisted session roots without admitting symlinked or malformed owners. */
export async function listArtifactSessions(
  path: ArtifactPath,
  environment: Readonly<Record<string, string | undefined>>,
  fs?: ArtifactFilesCapability,
  homeDirectory?: string,
): Promise<readonly string[]> {
  const parent = path.dirname(artifactRoot(path, 'discovery', environment, homeDirectory));
  try {
    const driver = resolveDriver(fs);
    const stat = await driver.lstat(parent);
    if (!stat.isDirectory() || stat.isSymbolicLink())
      throw new ArtifactAccessError({ message: 'The artifact storage directory is unavailable.', status: 403 });
    const entries = await driver.readdir(parent);
    return entries
      .filter((entry) => entry.isDirectory() && /^[a-zA-Z0-9_-]+$/u.test(entry.name))
      .map((entry) => entry.name);
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return [];
    throw error;
  }
}

interface CachedArtifactScan {
  readonly regularItems: readonly ArtifactItem[];
  readonly symlinkEntries: readonly { readonly relativePath: string; readonly name: string }[];
  readonly truncated: boolean;
  readonly expiresAt: number;
}

const MAX_ARTIFACT_LIST_CACHE_ENTRIES = 128;
// Count file references too: one large workflow directory must not pin an arbitrary number of items.
const MAX_CACHED_ARTIFACT_ITEMS = 16_384;
/** Entries one walk may visit. Staying within the cache limit keeps even a partial scan reusable. */
const MAX_SCANNED_ARTIFACT_ENTRIES = MAX_CACHED_ARTIFACT_ITEMS;
const ARTIFACT_LIST_CACHE_TTL_MS = 2_000;
const artifactListCache = new Map<string, CachedArtifactScan>();
interface ScanKey {
  readonly driver: ArtifactFilesDriver;
  readonly path: ArtifactPath;
  readonly generation: symbol;
  readonly key: string;
  readonly realRoot: string;
  readonly trackSymlinks: boolean;
}
// Identity fences invalidation: old readers may finish but cannot repopulate the cache after a write.
const inFlightArtifactScans = new Map<string, ScanKey>();

export function invalidateArtifactListCache(path: ArtifactPath, root?: string): void {
  if (root === undefined) {
    artifactListCache.clear();
    inFlightArtifactScans.clear();
    return;
  }
  const normalized = path.resolve(root);
  const forget = (key: string) => {
    const cachedRoot = key.slice(0, key.indexOf('\0'));
    if (cachedRoot === root || cachedRoot === normalized || cachedRoot.endsWith(normalized)) {
      artifactListCache.delete(key);
      inFlightArtifactScans.delete(key);
    }
  };
  for (const key of artifactListCache.keys()) forget(key);
  for (const key of inFlightArtifactScans.keys()) forget(key);
}

function rememberScan(key: string, result: CachedArtifactScan) {
  const now = Date.now();
  let items = result.regularItems.length + result.symlinkEntries.length;
  if (items > MAX_CACHED_ARTIFACT_ITEMS) return;
  for (const [id, scan] of artifactListCache) {
    if (scan.expiresAt <= now) artifactListCache.delete(id);
    else items += scan.regularItems.length + scan.symlinkEntries.length;
  }
  for (const [id, scan] of artifactListCache) {
    if (items <= MAX_CACHED_ARTIFACT_ITEMS && artifactListCache.size < MAX_ARTIFACT_LIST_CACHE_ENTRIES) break;
    items -= scan.regularItems.length + scan.symlinkEntries.length;
    artifactListCache.delete(id);
  }
  artifactListCache.set(key, result);
}

function isArtifactPathVisible(relativePath: string, workflowVisible?: ArtifactWorkflowVisibility): boolean {
  const segments = relativePath.split('/');
  for (let index = 1; index < segments.length; index++) {
    if (workflowHidden(segments.slice(0, index), 'directory', workflowVisible)) return false;
  }
  return !workflowHidden(segments, 'file', workflowVisible);
}

function diskRead<A>(read: () => Promise<A>) {
  return Effect.tryPromise({ try: read, catch: (cause) => new ScanFailure({ cause }) });
}

function scanArtifactDirectory({ driver, path, realRoot, trackSymlinks }: ScanKey) {
  return Effect.gen(function* () {
    const regularItems: ArtifactItem[] = [];
    const symlinkEntries: { relativePath: string; name: string }[] = [];
    const directories = [realRoot];
    let remaining = MAX_SCANNED_ARTIFACT_ENTRIES;
    let truncated = false;
    // Breadth first, so a deep dependency tree cannot use up the limit before shallow files are listed.
    for (const directory of directories) {
      if (remaining === 0) {
        truncated = true;
        break;
      }
      const found = yield* diskRead(() => driver.readdir(directory));
      const entries = found.slice(0, remaining);
      if (entries.length < found.length) truncated = true;
      remaining -= entries.length;
      // Never nest parallel walks: even a deeply branching tree has only eight metadata reads in flight.
      yield* Effect.forEach(
        entries,
        (entry) => {
          const location = path.join(directory, entry.name);
          const relativePath = path.relative(realRoot, location).split(path.sep).join('/');
          if (entry.isDirectory()) {
            return Effect.gen(function* () {
              // Recheck each directory rather than trusting a readdir entry across a rename.
              const stat = yield* diskRead(() => driver.lstat(location));
              if (!stat.isDirectory() || stat.isSymbolicLink()) return;
              const real = yield* diskRead(() => driver.realpath(location));
              if (inside(path, realRoot, real)) directories.push(real);
            });
          }
          if (IN_FLIGHT_COPY.test(entry.name)) return Effect.void;
          if (entry.isFile()) {
            return diskRead(async () => {
              artifactSegments(relativePath);
              const stat = await driver.lstat(location);
              if (!stat.isFile() || stat.isSymbolicLink()) return;
              const real = await driver.realpath(location);
              if (inside(path, realRoot, real))
                regularItems.push({ path: relativePath, name: entry.name, size: stat.size, modifiedAt: stat.mtimeMs });
            }).pipe(
              Effect.catch((failure) => {
                const error = failure.cause;
                if (error instanceof ArtifactAccessError && [400, 403, 404].includes(error.status)) return Effect.void;
                if (['ENOENT', 'EACCES', 'EPERM', 'ENOTDIR'].includes(codeOf(error) ?? '')) return Effect.void;
                return Effect.fail(failure);
              }),
            );
          }
          if (trackSymlinks && entry.isSymbolicLink()) symlinkEntries.push({ relativePath, name: entry.name });
          return Effect.void;
        },
        { concurrency: 8, discard: true },
      );
    }
    return { regularItems, symlinkEntries, truncated, expiresAt: Date.now() + ARTIFACT_LIST_CACHE_TTL_MS };
  });
}

function makeScanCache() {
  return Effect.runSync(
    Cache.make({
      capacity: 128,
      timeToLive: 0,
      lookup: (scan: ScanKey) =>
        scanArtifactDirectory(scan).pipe(
          Effect.tap((result) =>
            Effect.sync(() => {
              if (inFlightArtifactScans.get(scan.key) !== scan) return;
              rememberScan(scan.key, result);
            }),
          ),
          Effect.ensuring(
            Effect.sync(() => {
              if (inFlightArtifactScans.get(scan.key) === scan) inFlightArtifactScans.delete(scan.key);
            }),
          ),
        ),
    }),
  );
}

const scans = makeScanCache();

export async function listArtifacts(
  path: ArtifactPath,
  root: string,
  workflowVisible?: ArtifactWorkflowVisibility,
  signal?: AbortSignal,
  fs?: ArtifactFilesCapability,
  options?: ArtifactReadOptions,
): Promise<ArtifactSnapshot> {
  try {
    signal?.throwIfAborted();
    const driver = resolveDriver(fs);
    const realRoot = await checkedRoot(driver, path, root);
    const followSymlinks = Boolean(options?.followFileSymlinks);
    const cacheKey = `${realRoot}\0${followSymlinks ? '1' : '0'}`;
    for (let attempt = 0; attempt < 3; attempt++) {
      signal?.throwIfAborted();
      const policyRevBefore = options?.workflowPolicyRevision?.();
      const walkStarted = performance.now();
      let cacheHit = false;
      const now = Date.now();
      let scan = artifactListCache.get(cacheKey);
      if (scan !== undefined && now < scan.expiresAt) {
        artifactListCache.delete(cacheKey);
        artifactListCache.set(cacheKey, scan);
        cacheHit = true;
      } else {
        if (scan !== undefined) artifactListCache.delete(cacheKey);
        let pending = inFlightArtifactScans.get(cacheKey);
        if (pending === undefined) {
          pending = { driver, path, generation: Symbol(), key: cacheKey, realRoot, trackSymlinks: followSymlinks };
          inFlightArtifactScans.set(cacheKey, pending);
        }
        scan = await Effect.runPromise(Cache.get(scans, pending), { signal });
      }
      signal?.throwIfAborted();
      const localWalkMs = performance.now() - walkStarted;

      const items: ArtifactItem[] = [];
      for (const item of scan.regularItems) {
        if (isArtifactPathVisible(item.path, workflowVisible)) items.push(item);
      }

      const symlinkStarted = performance.now();
      if (followSymlinks && scan.symlinkEntries.length > 0) {
        for (const entry of scan.symlinkEntries) {
          signal?.throwIfAborted();
          if (!isArtifactPathVisible(entry.relativePath, workflowVisible)) continue;
          try {
            // Symlinks always bypass metadata caching so resolved targets are checked against live workflowVisible.
            const file = await openArtifact(path, root, entry.relativePath, workflowVisible, driver, options);
            try {
              items.push({
                path: entry.relativePath,
                name: entry.name,
                size: file.stat.size,
                modifiedAt: file.stat.mtimeMs,
              });
            } finally {
              await file.handle.close();
            }
          } catch (error) {
            if (error instanceof ArtifactAccessError && [400, 403, 404].includes(error.status)) continue;
            throw error;
          }
        }
      }
      const symlinkOpenMs = performance.now() - symlinkStarted;
      signal?.throwIfAborted();

      const policyRevAfter = options?.workflowPolicyRevision?.();
      if (policyRevBefore !== undefined && policyRevAfter !== policyRevBefore && attempt < 2) {
        artifactListCache.delete(cacheKey);
        continue;
      }

      items.sort(
        (left, right) =>
          right.modifiedAt - left.modifiedAt || (left.path < right.path ? -1 : left.path > right.path ? 1 : 0),
      );
      options?.onListTiming?.({
        scope: 'artifacts',
        localWalkMs,
        linkedFanoutMs: 0,
        spacesMs: 0,
        symlinkOpenMs,
        cacheHit,
      });
      return scan.truncated ? { items, truncated: true } : { items };
    }
    return { items: [] };
  } catch (failure) {
    signal?.throwIfAborted();
    const error = failure instanceof ScanFailure ? failure.cause : failure;
    if (codeOf(error) === 'ENOENT') return { items: [] };
    return { items: [], error: error instanceof Error ? error.message : 'The artifact folder could not be read.' };
  }
}

/** Races with the session's own writers are expected: a file that vanished or changed is simply left alone. */
const TRIM_IGNORED = new Set(['ENOENT', 'ENOTEMPTY', 'EEXIST', 'EACCES', 'EPERM']);
/** Codemode numbers its next script from the highest existing one, so that script must outlive every trim. */
const CODEMODE_SCRIPT = /^codemode[\\/]exec-(\d+)\.ts$/u;

async function unlessRaced<T>(work: Promise<T>): Promise<T | undefined> {
  try {
    return await work;
  } catch (error) {
    if (TRIM_IGNORED.has(codeOf(error) ?? '')) return undefined;
    throw error;
  }
}

/** Admit only `<tmp>/po-<hash24>/sessions/<sessionId>` made of real directories, as core's session temp guard does. */
async function checkedTemporaryRoot(
  driver: ArtifactFilesDriver,
  path: ArtifactPath,
  root: string,
  sessionId: string,
): Promise<string | undefined> {
  if (!/^[a-zA-Z0-9_-]+$/u.test(sessionId) || root.includes('\0') || !path.isAbsolute(root)) return undefined;
  if (path.resolve(root) !== root) return undefined;
  const sessions = path.dirname(root);
  const owner = path.dirname(sessions);
  if (path.basename(root) !== sessionId || path.basename(sessions) !== 'sessions') return undefined;
  if (!/^po-[a-f0-9]{24}$/u.test(path.basename(owner))) return undefined;
  for (const directory of [owner, sessions, root]) {
    const stat = await unlessRaced(driver.lstat(directory));
    if (!stat?.isDirectory() || stat.isSymbolicLink()) return undefined;
  }
  const realRoot = await unlessRaced(driver.realpath(root));
  const realOwner = await unlessRaced(driver.realpath(owner));
  return realRoot && realOwner && realRoot === path.join(realOwner, 'sessions', sessionId) ? realRoot : undefined;
}

/**
 * Bound one session's temp tree so listing it stays cheap. Files are ranked by last-modified time across the whole
 * tree: the newest `keep` stay, anything past `max` goes, and the rest go once idle longer than `maxAgeMs`.
 * ponytail: anything outside the newest 50 temp files is lost, including uncopied images and renders, idle temporary
 * canvases and older `session:exec-N` scripts; the prompt already says temp files may be removed. Upgrade path: a
 * config field, or writers pinning their live files.
 * Resolves to the number of files removed; a root that fails the guard removes nothing.
 */
export async function trimTemporaryFiles(
  path: ArtifactPath,
  root: string,
  sessionId: string,
  options: {
    now?: number;
    maxAgeMs?: number;
    keep?: number;
    max?: number;
    signal?: AbortSignal;
    fs?: ArtifactFilesCapability;
  } = {},
): Promise<number> {
  const {
    now = Date.now(),
    maxAgeMs = TEMP_TRIM_MAX_AGE_MS,
    keep = TEMP_TRIM_KEEP,
    max = TEMP_TRIM_MAX,
    signal,
    fs,
  } = options;
  signal?.throwIfAborted();
  const driver = resolveDriverOptional(fs);
  if (!driver) return 0;
  const realRoot = await checkedTemporaryRoot(driver, path, root, sessionId);
  if (!realRoot) return 0;
  const files: { location: string; relativePath: string; mtimeMs: number }[] = [];
  const directories: { location: string; mtimeMs: number; depth: number }[] = [];
  const visit = async (directory: string, depth: number): Promise<void> => {
    for (const entry of (await unlessRaced(driver.readdir(directory))) ?? []) {
      signal?.throwIfAborted();
      if (depth === 0 && TEMP_TRIM_SKIP.includes(entry.name)) continue;
      const location = path.join(directory, entry.name);
      const stat = await unlessRaced(driver.lstat(location));
      if (!stat || stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        // The walk starts canonical, so a directory resolving anywhere else was swapped mid-walk.
        if ((await unlessRaced(driver.realpath(location))) !== location) continue;
        // Captured before descending: removing children bumps the folder's own mtime.
        directories.push({ location, mtimeMs: stat.mtimeMs, depth });
        await visit(location, depth + 1);
      } else if (stat.isFile()) {
        files.push({ location, relativePath: path.relative(realRoot, location), mtimeMs: stat.mtimeMs });
      }
    }
  };
  await visit(realRoot, 0);
  const pinned = files.reduce<{ index: number; number: number } | undefined>((best, file, index) => {
    const number = Number(CODEMODE_SCRIPT.exec(file.relativePath)?.[1] ?? Number.NaN);
    return Number.isFinite(number) && (!best || number > best.number) ? { index, number } : best;
  }, undefined);
  const ranked = files
    .filter((_file, index) => index !== pinned?.index)
    .sort(
      (left, right) =>
        right.mtimeMs - left.mtimeMs ||
        (left.relativePath < right.relativePath ? -1 : left.relativePath > right.relativePath ? 1 : 0),
    );
  if (pinned) ranked.unshift(files[pinned.index]!);
  let removed = 0;
  for (const [rank, file] of ranked.entries()) {
    signal?.throwIfAborted();
    if (rank < keep || (rank < max && now - file.mtimeMs <= maxAgeMs)) continue;
    if (await unlessRaced(driver.unlink(file.location).then(() => true))) removed += 1;
  }
  // Deepest first, so a chain of old empty folders goes in one pass; the root itself is never listed.
  for (const directory of directories.sort((left, right) => right.depth - left.depth)) {
    signal?.throwIfAborted();
    if (now - directory.mtimeMs > maxAgeMs) await unlessRaced(driver.rmdir(directory.location));
  }
  return removed;
}
/**
 * Resolve a regular current-session artifact to its canonical host path for local desktop reveal.
 * Rejects reserved workflow directories so revealing a published file cannot expose private siblings.
 */
export async function resolveArtifactRevealPath(
  path: ArtifactPath,
  root: string,
  requested: string | undefined,
  fs?: ArtifactFilesCapability,
): Promise<string> {
  const segments = artifactSegments(requested);
  if (WORKFLOW_ARTIFACT_DIRECTORIES.includes(segments[0] ?? ''))
    throw new ArtifactAccessError({ message: 'Workflow files cannot be revealed here.', status: 403 });
  const driver = resolveDriver(fs);
  const file = await openArtifact(path, root, requested, () => false, driver);
  try {
    if (!file.stat.isFile())
      throw new ArtifactAccessError({ message: 'The artifact is not a regular file.', status: 404 });
    const realRoot = await checkedRoot(driver, path, root);
    const canonical = path.join(realRoot, ...segments);
    const real = await driver.realpath(canonical);
    if (real !== canonical || !inside(path, realRoot, real))
      throw new ArtifactAccessError({ message: 'The artifact changed while it was opened. Try again.', status: 403 });
    return canonical;
  } catch (error) {
    throw accessError(error, 'revealed');
  } finally {
    await file.handle.close();
  }
}

/** Guarded, bounded download opener for trusted server-side registered artifacts. */
export async function openArtifactDownload(
  path: ArtifactPath,
  root: string,
  requested: string,
  fs?: ArtifactFilesCapability,
  workflowVisible?: ArtifactWorkflowVisibility,
  maxBytes?: number,
): Promise<PoOpenedRegisteredFile> {
  const driver = resolveDriver(fs);
  const { handle, stat } = await openArtifact(path, root, requested, workflowVisible, driver);
  if (maxBytes !== undefined && stat.size > maxBytes) {
    await handle.close();
    throw new ArtifactAccessError({ message: 'This artifact is too large to share.', status: 413 });
  }
  return {
    identity: [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':'),
    size: stat.size,
    close: () => handle.close(),
    stream: () => {
      if (stat.size === 0) {
        return new ReadableStream<Uint8Array>({
          async start(controller) {
            await handle.close();
            controller.close();
          },
        });
      }
      if (handle.toWebStream) return handle.toWebStream(0, stat.size - 1);
      let offset = 0;
      return new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (offset >= stat.size) {
            await handle.close();
            controller.close();
            return;
          }
          const length = Math.min(COPY_CHUNK_BYTES, stat.size - offset);
          const chunk = await readArtifactBytes(handle, length, offset);
          offset += chunk.byteLength;
          if (chunk.byteLength === 0) {
            await handle.close();
            controller.close();
            return;
          }
          controller.enqueue(chunk);
        },
        async cancel() {
          await handle.close();
        },
      });
    },
  };
}
