import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { userInfo } from 'node:os';
import path from 'node:path';

const DIGEST_RE = /^[0-9a-f]{64}$/;
const IS_POSIX = process.platform !== 'win32';

export interface WorkspaceCachePaths {
  readonly workspaceKey: string;
  readonly rootDir: string;
  readonly indexPath: string;
  readonly objectsDir: string;
  readonly tmpDir: string;
}

function isErrno(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

function unlessErrno(code: string, error: unknown): void {
  if (!(error instanceof Error)) throw new Error(String(error), { cause: error });
  if (!isErrno(error, code)) throw error;
}

/** Deterministic, filesystem-safe workspace key independent of session ID and symlink aliases. */
export function computeWorkspaceKey(workspaceId: string): string {
  if (typeof workspaceId !== 'string' || workspaceId.trim().length === 0) {
    throw new Error('Workspace cache requires a non-empty workspaceId.');
  }
  return createHash('sha256').update(workspaceId).digest('hex');
}

export function resolveWorkspaceCachePaths(poHomeDirectory: string, workspaceId: string): WorkspaceCachePaths {
  if (typeof poHomeDirectory !== 'string' || poHomeDirectory.trim().length === 0) {
    throw new Error('Workspace cache requires a non-empty poHomeDirectory.');
  }
  const workspaceKey = computeWorkspaceKey(workspaceId);
  const rootDir = path.join(poHomeDirectory, 'cache', 'workspaces', workspaceKey, 'v1');
  return {
    workspaceKey,
    rootDir,
    indexPath: path.join(rootDir, 'index.sqlite'),
    objectsDir: path.join(rootDir, 'objects'),
    tmpDir: path.join(rootDir, 'tmp'),
  };
}

export function verifyContainment(baseDir: string, candidate: string): void {
  const relative = path.relative(baseDir, candidate);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('Workspace cache path escapes its admitted root.');
  }
}

export function objectPathForDigest(objectsDir: string, digest: string): string {
  if (!DIGEST_RE.test(digest)) {
    throw new Error('Workspace cache object digest must be 64-character lowercase hex SHA-256.');
  }
  const candidate = path.join(objectsDir, digest.slice(0, 2), digest.slice(2, 4), digest);
  verifyContainment(objectsDir, candidate);
  return candidate;
}

function verifyDirectoryStats(info: Stats, uid: number | undefined): void {
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new Error('Unsafe workspace cache directory: symlink or non-directory detected.');
  }
  if (IS_POSIX && uid !== undefined && (info.uid !== uid || (info.mode & 0o077) !== 0)) {
    throw new Error('Unsafe workspace cache directory permissions or ownership.');
  }
}

async function verifyDirectoryRealpath(current: string): Promise<void> {
  const resolved = await realpath(current);
  if (resolved !== current) {
    throw new Error('Workspace cache directory changed during access.');
  }
}

async function ensureOwnedDirectory(current: string, uid: number | undefined): Promise<void> {
  try {
    await mkdir(current, { mode: 0o700 });
  } catch (error) {
    unlessErrno('EEXIST', error);
  }
  const info = await lstat(current);
  verifyDirectoryStats(info, uid);
  await verifyDirectoryRealpath(current);
}

/** Checks that an existing directory is a real, non-symlink directory owned with mode 0700 on POSIX. Returns undefined on ENOENT. */
export async function assertOwnedNoSymlinkDirectory(
  current: string,
  uid: number | undefined = IS_POSIX ? userInfo().uid : undefined,
): Promise<Stats | undefined> {
  let info: Stats;
  try {
    info = await lstat(current);
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return undefined;
    throw error;
  }
  verifyDirectoryStats(info, uid);
  await verifyDirectoryRealpath(current);
  return info;
}

/**
 * Ensures the workspace cache directory tree exists under the admitted Po home with
 * mode 0700, no symlinks, and strict root containment.
 */
export async function ensureWorkspaceCacheDirectories(
  poHomeDirectory: string,
  workspaceId: string,
): Promise<WorkspaceCachePaths> {
  const planned = resolveWorkspaceCachePaths(poHomeDirectory, workspaceId);
  try {
    await mkdir(poHomeDirectory, { recursive: true, mode: 0o700 });
  } catch (error) {
    unlessErrno('EEXIST', error);
  }
  const base = await realpath(poHomeDirectory);
  const uid = IS_POSIX ? userInfo().uid : undefined;

  const segments = ['cache', 'workspaces', planned.workspaceKey, 'v1'];
  let current = base;
  for (const segment of segments) {
    current = path.join(current, segment);
    await ensureOwnedDirectory(current, uid);
  }

  const rootDir = current;
  verifyContainment(base, rootDir);

  const objectsDir = path.join(rootDir, 'objects');
  await ensureOwnedDirectory(objectsDir, uid);
  verifyContainment(rootDir, objectsDir);

  const tmpDir = path.join(rootDir, 'tmp');
  await ensureOwnedDirectory(tmpDir, uid);
  verifyContainment(rootDir, tmpDir);

  return {
    workspaceKey: planned.workspaceKey,
    rootDir,
    indexPath: path.join(rootDir, 'index.sqlite'),
    objectsDir,
    tmpDir,
  };
}

/** Creates and verifies the two-level shard directory for a digest and returns the full object path. */
export async function ensureObjectShardDir(objectsDir: string, digest: string): Promise<string> {
  const target = objectPathForDigest(objectsDir, digest);
  const uid = IS_POSIX ? userInfo().uid : undefined;
  await ensureOwnedDirectory(objectsDir, uid);
  const level1 = path.join(objectsDir, digest.slice(0, 2));
  const level2 = path.join(level1, digest.slice(2, 4));
  await ensureOwnedDirectory(level1, uid);
  await ensureOwnedDirectory(level2, uid);
  verifyContainment(objectsDir, target);
  return target;
}

/**
 * Verifies existing parent shard directories for a digest without creating directories
 * or traversing symlinks. Returns undefined if any parent directory does not exist.
 */
export async function verifyExistingObjectShards(objectsDir: string, digest: string): Promise<string | undefined> {
  const target = objectPathForDigest(objectsDir, digest);
  const uid = IS_POSIX ? userInfo().uid : undefined;
  if (!(await assertOwnedNoSymlinkDirectory(objectsDir, uid))) return undefined;
  const level1 = path.join(objectsDir, digest.slice(0, 2));
  if (!(await assertOwnedNoSymlinkDirectory(level1, uid))) return undefined;
  const level2 = path.join(level1, digest.slice(2, 4));
  if (!(await assertOwnedNoSymlinkDirectory(level2, uid))) return undefined;
  verifyContainment(objectsDir, target);
  return target;
}

/** Checks that a file is a regular non-symlink file. Returns undefined on ENOENT. */
export async function assertRegularNoSymlinkFile(filePath: string): Promise<Stats | undefined> {
  try {
    const info = await lstat(filePath);
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new Error('Unsafe workspace cache object: symlink or non-regular file detected.');
    }
    return info;
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return undefined;
    throw error;
  }
}

/** Checks that index.sqlite and its WAL/SHM sidecars are not symlinks or non-regular files. */
export async function assertIndexSidecarsSafe(indexPath: string): Promise<void> {
  await assertRegularNoSymlinkFile(indexPath);
  await assertRegularNoSymlinkFile(`${indexPath}-wal`);
  await assertRegularNoSymlinkFile(`${indexPath}-shm`);
}

export function isDigestHex(value: string): boolean {
  return DIGEST_RE.test(value);
}
