import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import { type PoGuardedFiles, type PoLocalFileHandle, RootBoundReplaceError } from '@agimon-ai/po-contract';

// Darwin rejects symlinks in every component with this flag, not O_NOFOLLOW.
const DARWIN_NOFOLLOW_ANY = 0x20000000;
const LINUX_O_PATH = 0x200000;
const STREAM_CHUNK_BYTES = 64 * 1024;
const DEFAULT_MAX_CONFLICT_SUFFIX = 50;
function inside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

const digest = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const sameInode = (a: { dev: number; ino: number }, b: { dev: number; ino: number }): boolean =>
  a.dev === b.dev && a.ino === b.ino;
const codeOf = (error: unknown): string | undefined =>
  error instanceof Error && 'code' in error ? String(error.code) : undefined;
const errnoError = (code: string, message: string): NodeJS.ErrnoException => {
  const error = new Error(message) as NodeJS.ErrnoException;
  error.code = code;
  return error;
};

const open: PoGuardedFiles['open'] = async (filePath, options = {}) => {
  if (process.platform !== 'darwin' && process.platform !== 'linux') {
    throw new Error('Guarded file access is not supported on this host.');
  }
  const root = options.root === undefined ? undefined : await fs.realpath(options.root);
  // Resolve only the parent, preserving system aliases such as /var but never granting a final symlink.
  const parent = await fs.realpath(path.dirname(filePath));
  const target = path.join(parent, path.basename(filePath));
  if (root !== undefined && !inside(root, target)) throw new Error('The file leaves its allowed directory.');
  const noFollow = process.platform === 'darwin' ? DARWIN_NOFOLLOW_ANY : constants.O_NOFOLLOW;
  const mode = options.write === true ? constants.O_RDWR : constants.O_RDONLY;
  const handle = await fs.open(target, mode | constants.O_NONBLOCK | noFollow);
  try {
    const opened = await handle.stat();
    const current = await fs.lstat(target);
    // Linux must inspect the descriptor, not re-resolve the name an attacker can restore after open.
    const actual = await fs.realpath(process.platform === 'linux' ? `/proc/self/fd/${handle.fd}` : target);
    if (
      !opened.isFile() ||
      !current.isFile() ||
      opened.dev !== current.dev ||
      opened.ino !== current.ino ||
      actual !== target ||
      (options.write === true && opened.nlink !== 1) ||
      (root !== undefined && !inside(root, actual))
    ) {
      throw new Error('The file changed or cannot be safely accessed.');
    }
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
};

const replace: PoGuardedFiles['replace'] = async ({ target, bytes, expectedSha256, maxBytes, signal }) => {
  if (process.platform !== 'darwin' && process.platform !== 'linux')
    throw new RootBoundReplaceError({ message: 'Secure saves require macOS or Linux.', status: 403 });
  const parent = path.dirname(target);
  const darwin = process.platform === 'darwin';
  const noFollow = darwin ? DARWIN_NOFOLLOW_ANY : constants.O_NOFOLLOW;
  const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | noFollow;
  let directory = await fs.open(darwin ? parent : '/', directoryFlags);
  try {
    if (!darwin) {
      for (const segment of parent.split('/').filter(Boolean)) {
        const child = await fs.open(`/proc/self/fd/${directory.fd}/${segment}`, directoryFlags);
        await directory.close();
        directory = child;
      }
    }
    const parentStat = await directory.stat();
    const checkParent = async (): Promise<void> => {
      const current = await fs.lstat(parent);
      if (!current.isDirectory() || !sameInode(parentStat, current) || (await fs.realpath(parent)) !== parent)
        throw new RootBoundReplaceError({ message: 'The save directory changed.', status: 403 });
    };
    await checkParent();
    const guardedParent = darwin ? parent : `/proc/self/fd/${directory.fd}`;
    const guardedTarget = path.join(guardedParent, path.basename(target));
    const openFlags = constants.O_RDONLY | constants.O_NONBLOCK | noFollow;
    const original = await fs.open(guardedTarget, openFlags);
    try {
      const stat = await original.stat();
      const current = await fs.lstat(guardedTarget);
      if (!stat.isFile() || !current.isFile() || !sameInode(stat, current))
        throw new RootBoundReplaceError({ message: 'The save target is not an unchanged regular file.', status: 403 });
      if (stat.size > maxBytes)
        throw new RootBoundReplaceError({ message: 'File exceeds the save limit.', status: 413 });
      const currentBytes = Buffer.alloc(stat.size + 1);
      let length = 0;
      while (length < currentBytes.length) {
        const read = await original.read(currentBytes, length, currentBytes.length - length, length);
        if (!read.bytesRead) break;
        length += read.bytesRead;
      }
      const after = await original.stat();
      if (
        length !== stat.size ||
        after.size !== stat.size ||
        after.mtimeMs !== stat.mtimeMs ||
        digest(currentBytes.subarray(0, length)) !== expectedSha256
      )
        throw new RootBoundReplaceError({
          message: 'This file changed elsewhere. Reopen it before saving.',
          status: 409,
        });
      const temp = path.join(guardedParent, `.${path.basename(target)}.${randomUUID()}.tmp`);
      const handle = await fs.open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow, 0o600);
      try {
        await handle.writeFile(bytes);
        await handle.chmod(stat.mode & 0o7777);
        await handle.sync();
        const written = await handle.stat();
        await checkParent();
        if (!sameInode(stat, await fs.lstat(guardedTarget)))
          throw new RootBoundReplaceError({
            message: 'This file changed elsewhere. Reopen it before saving.',
            status: 409,
          });
        signal?.throwIfAborted();
        // ponytail: the caller's queue excludes cooperating writers, not another process owned by this user.
        // Darwin has no Node renameat: a same-user ancestor swap between this check and rename can
        // redirect rename (unlike the guarded opens). Post-rename checks detect it, but cannot undo it.
        // A same-user directory rename can also hide Darwin's temp from path-based cleanup.
        // Linux pins the parent inode; a same-user rename can still move that directory out of the root.
        await fs.rename(temp, guardedTarget);
        const reopened = await fs.open(guardedTarget, openFlags);
        try {
          if (!sameInode(written, await reopened.stat()))
            throw new RootBoundReplaceError({ message: 'The saved file changed during replacement.', status: 403 });
          await checkParent();
        } finally {
          await reopened.close();
        }
      } finally {
        try {
          await handle.close();
        } finally {
          await fs.unlink(temp).catch((error: unknown) => {
            if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
          });
        }
      }
    } finally {
      await original.close();
    }
  } finally {
    await directory.close();
  }
};

const createExclusive: NonNullable<PoGuardedFiles['createExclusive']> = async (root, filePath, bytes) => {
  if (process.platform !== 'darwin' && process.platform !== 'linux') {
    throw errnoError('ENOTSUP', 'Exclusive guarded file creation is not supported on this host.');
  }
  if (
    !path.isAbsolute(root) ||
    !path.isAbsolute(filePath) ||
    filePath.endsWith(path.sep) ||
    filePath.split(path.sep).some((segment) => segment === '.' || segment === '..')
  ) {
    throw errnoError('ELOOP', 'The file target must be an absolute path inside its canonical root.');
  }
  if ((await fs.realpath(root)) !== root) {
    throw errnoError('ELOOP', 'The file root changed or contains a symlink.');
  }
  const relative = path.relative(root, filePath);
  if (relative === '' || !inside(root, filePath)) {
    throw errnoError('ELOOP', 'The file leaves its allowed directory.');
  }
  const segments = relative.split(path.sep);
  const fileName = segments.at(-1);
  if (fileName === undefined || fileName === '') {
    throw errnoError('ELOOP', 'The file target must name a file inside its canonical root.');
  }
  const parentSegments = segments.slice(0, -1);
  const parent = path.dirname(filePath);
  const darwin = process.platform === 'darwin';
  const noFollow = darwin ? DARWIN_NOFOLLOW_ANY : constants.O_NOFOLLOW;
  const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | noFollow;
  let directory = await fs.open(darwin ? root : '/', directoryFlags);
  try {
    if (!darwin) {
      for (const segment of root.split('/').filter(Boolean)) {
        const child = await fs.open(`/proc/self/fd/${directory.fd}/${segment}`, directoryFlags);
        const previous = directory;
        directory = child;
        await previous.close();
      }
      if ((await fs.realpath(`/proc/self/fd/${directory.fd}`)) !== root) {
        throw errnoError('ELOOP', 'The file root changed or contains a symlink.');
      }
    }
    let currentPath = root;
    for (const segment of parentSegments) {
      currentPath = path.join(currentPath, segment);
      const childPath = darwin ? currentPath : `/proc/self/fd/${directory.fd}/${segment}`;
      try {
        await fs.mkdir(childPath);
      } catch (error) {
        if (codeOf(error) !== 'EEXIST') throw error;
      }
      let child: fs.FileHandle;
      try {
        child = await fs.open(childPath, directoryFlags);
      } catch (error) {
        const code = codeOf(error);
        if (code === 'ELOOP' || code === 'ENOTDIR') {
          throw errnoError('ELOOP', 'The target directory is not a plain directory.');
        }
        throw error;
      }
      const previous = directory;
      directory = child;
      await previous.close();
    }
    const parentStat = await directory.stat();
    const checkParent = async (): Promise<void> => {
      const current = await fs.lstat(parent);
      if (!current.isDirectory() || !sameInode(parentStat, current) || (await fs.realpath(parent)) !== parent) {
        throw errnoError('ELOOP', 'The target directory changed or contains a symlink.');
      }
      if (!darwin && (await fs.realpath(`/proc/self/fd/${directory.fd}`)) !== parent) {
        throw errnoError('ELOOP', 'The target directory changed or contains a symlink.');
      }
    };
    await checkParent();
    const guardedParent = darwin ? parent : `/proc/self/fd/${directory.fd}`;
    const guardedTarget = path.join(guardedParent, fileName);
    const handle = await fs.open(
      guardedTarget,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow,
      0o644,
    );
    let created: { dev: number; ino: number } | undefined;
    let closed = false;
    try {
      created = await handle.stat();
      await handle.writeFile(bytes);
      await handle.sync();
      closed = true;
      await handle.close();
    } catch (error) {
      if (!closed) await handle.close().catch(() => undefined);
      if (created !== undefined) {
        try {
          await checkParent();
          const current = await fs.lstat(guardedTarget);
          if (current.isFile() && sameInode(created, current)) {
            await fs.unlink(guardedTarget);
          }
        } catch {
          // Never mask the original error or unlink a replacement.
        }
      }
      throw error;
    }
  } finally {
    await directory.close();
  }
};

/** Existing parents only, pinned by identity before and after exclusive creation. */
const createPrivateFileUnderExistingParent: NonNullable<
  PoGuardedFiles['createPrivateFileUnderExistingParent']
> = async (cwd, relative, bytes) => {
  if (
    !relative ||
    path.posix.isAbsolute(relative) ||
    path.isAbsolute(relative) ||
    relative.includes('\\') ||
    relative.includes('\0') ||
    relative.split('/').some((part) => !part || part === '.' || part === '..')
  )
    throw new Error('Path must be relative without traversal.');
  const root = await fs.realpath(cwd);
  const target = path.join(root, relative);
  const parents = [root];
  for (const segment of relative.split('/').slice(0, -1)) parents.push(path.join(parents.at(-1)!, segment));
  const identities = await Promise.all(
    parents.map(async (parent) => {
      const stat = await fs.lstat(parent);
      if (!stat.isDirectory() || stat.isSymbolicLink() || (await fs.realpath(parent)) !== parent)
        throw new Error('Unsafe parent directory.');
      return stat;
    }),
  );
  const check = async () => {
    for (let i = 0; i < parents.length; i += 1) {
      const stat = await fs.lstat(parents[i]);
      if (
        stat.dev !== identities[i].dev ||
        stat.ino !== identities[i].ino ||
        (await fs.realpath(parents[i])) !== parents[i]
      )
        throw new Error('Parent directory changed.');
    }
  };
  await check();
  const handle = await fs.open(
    target,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    const identity = await handle.stat();
    const checkFile = async () => {
      const named = await fs.lstat(target);
      if (named.dev !== identity.dev || named.ino !== identity.ino || (await fs.realpath(target)) !== target)
        throw new Error('File identity changed.');
    };
    await check();
    await checkFile();
    await handle.writeFile(bytes);
    await check();
    await checkFile();
    return target;
  } catch (error) {
    // Only our exclusively-created inode is truncated, even if its parents moved.
    await handle.truncate(0);
    // Never unlink through a mutable pathname: Node cannot atomically prove the
    // name still identifies this descriptor. Failed writes may leave an empty file.
    throw error;
  } finally {
    await handle.close();
  }
};

const isIgnoredDirectorySyncCode = (code: string | undefined): boolean =>
  code === 'EINVAL' ||
  code === 'ENOTSUP' ||
  code === 'EOPNOTSUPP' ||
  code === 'EISDIR' ||
  (process.platform === 'win32' && code === 'EPERM');

const syncDirectory = async (directory: string): Promise<void> => {
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(directory, 'r');
  } catch (error) {
    if (isIgnoredDirectorySyncCode(codeOf(error))) return;
    throw error;
  }
  try {
    await handle.sync();
  } catch (error) {
    if (isIgnoredDirectorySyncCode(codeOf(error))) return;
    throw error;
  } finally {
    await handle.close();
  }
};

const publishPrivate: NonNullable<PoGuardedFiles['publishPrivate']> = async ({
  directory,
  filename,
  content,
  replace: shouldReplace,
  admitDirectory,
}) => {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const canonical = await fs.realpath(directory);
  if (admitDirectory) await admitDirectory(canonical);
  const parent = await fs.lstat(canonical);
  const destination = path.join(canonical, filename);
  const temporary = `${destination}.${randomUUID()}.tmp`;
  let staged = true;
  const handle = await fs.open(temporary, 'wx', 0o600);
  try {
    await handle.writeFile(content, 'utf8');
    await handle.sync();
    const opened = await handle.stat();
    const current = await fs.lstat(temporary);
    const currentParent = await fs.lstat(canonical);
    if (
      !current.isFile() ||
      current.nlink !== 1 ||
      opened.dev !== current.dev ||
      opened.ino !== current.ino ||
      !currentParent.isDirectory() ||
      currentParent.dev !== parent.dev ||
      currentParent.ino !== parent.ino ||
      (await fs.realpath(directory)) !== canonical
    ) {
      throw errnoError('ELOOP', 'The plan publication path changed.');
    }
    if (shouldReplace) {
      await fs.rename(temporary, destination);
      staged = false;
    } else {
      await fs.link(temporary, destination);
    }
  } finally {
    try {
      if (staged) {
        const opened = await handle.stat();
        const current = await fs.lstat(temporary).catch((error: unknown) => {
          if (codeOf(error) === 'ENOENT') return undefined;
          throw error;
        });
        if (current && current.dev === opened.dev && current.ino === opened.ino) {
          await fs.unlink(temporary);
        }
      }
    } finally {
      await handle.close();
    }
  }
  await syncDirectory(canonical);
};

const removePrivate: NonNullable<PoGuardedFiles['removePrivate']> = async (directory, filename) => {
  let removed = true;
  try {
    await fs.unlink(path.join(directory, filename));
  } catch (error) {
    if (codeOf(error) === 'ENOENT') removed = false;
    else throw error;
  }
  if (removed) await syncDirectory(directory);
};

const writeNoFollow: NonNullable<PoGuardedFiles['writeNoFollow']> = async (filePath, data) => {
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0);
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(filePath, flags, 0o644);
    await handle.writeFile(data);
  } finally {
    await handle?.close();
  }
};

const openContainedRead: NonNullable<PoGuardedFiles['openContainedRead']> = async (root, segments) => {
  if (process.platform !== 'darwin' && process.platform !== 'linux') {
    throw errnoError('ENOTSUP', 'Secure file access requires macOS or Linux.');
  }
  if ((await fs.realpath(root)) !== root) {
    throw errnoError('ELOOP', 'Workspace root changed or contains a symlink.');
  }
  if (process.platform === 'darwin') {
    return await fs.open(path.join(root, ...segments), constants.O_RDONLY | constants.O_NONBLOCK | DARWIN_NOFOLLOW_ANY);
  }
  const dirFlags = LINUX_O_PATH | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  let directory = await fs.open(root, dirFlags);
  try {
    for (const segment of segments.slice(0, -1)) {
      const child = await fs.open(`/proc/self/fd/${directory.fd}/${segment}`, dirFlags);
      await directory.close();
      directory = child;
    }
    return await fs.open(
      `/proc/self/fd/${directory.fd}/${segments.at(-1)!}`,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } finally {
    await directory.close();
  }
};

const hashHandle: NonNullable<PoGuardedFiles['hashHandle']> = async (handle, maxBytes, signal) => {
  const hash = createHash('sha256');
  const chunk = new Uint8Array(STREAM_CHUNK_BYTES);
  let total = 0;
  for (;;) {
    signal?.throwIfAborted();
    const { bytesRead } = await handle.read(chunk, 0, chunk.byteLength, total);
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > maxBytes) {
      throw errnoError('EFBIG', 'File exceeds the maximum byte limit.');
    }
    hash.update(chunk.subarray(0, bytesRead));
  }
  return { sha256: hash.digest('hex'), size: total };
};

const streamHandleToDest = async (
  sourceHandle: PoLocalFileHandle,
  destHandle: fs.FileHandle,
  header: Uint8Array,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<{ readonly sha256: string; readonly size: number }> => {
  const hash = createHash('sha256');
  let total = header.byteLength;
  if (total > maxBytes) {
    throw errnoError('EFBIG', 'File exceeds the maximum byte limit.');
  }
  if (total > 0) {
    await destHandle.write(header, 0, header.byteLength);
    hash.update(header);
  }
  const chunk = new Uint8Array(STREAM_CHUNK_BYTES);
  for (;;) {
    signal?.throwIfAborted();
    const { bytesRead } = await sourceHandle.read(chunk, 0, chunk.byteLength, total);
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > maxBytes) {
      throw errnoError('EFBIG', 'File exceeds the maximum byte limit.');
    }
    const slice = chunk.subarray(0, bytesRead);
    await destHandle.write(slice, 0, bytesRead);
    hash.update(slice);
  }
  return { sha256: hash.digest('hex'), size: total };
};

const cleanUpGuarded = async (
  work: Promise<void>,
  action: string,
  onCleanupWarning?: (action: string, code: string | undefined) => void,
): Promise<void> => {
  try {
    await work;
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return;
    onCleanupWarning?.(action, codeOf(error));
  }
};

const findSuggestedConflictName = async (
  targetName: string,
  maxConflictSuffix: number,
  candidateName: ((index: number) => string) | undefined,
  exists: (candidate: string) => Promise<boolean>,
): Promise<string | undefined> => {
  const ext = path.extname(targetName);
  const stem = targetName.slice(0, targetName.length - ext.length);
  for (let index = 2; index <= maxConflictSuffix; index += 1) {
    const candidate = candidateName ? candidateName(index) : `${stem}-${index}${ext}`;
    if (!(await exists(candidate))) return candidate;
  }
  return undefined;
};

const lstatExistsNoFollow = async (
  filePath: string,
): Promise<{ exists: boolean; isSymlink: boolean; isDirectory: boolean }> => {
  try {
    const info = await fs.lstat(filePath);
    return { exists: true, isSymlink: info.isSymbolicLink(), isDirectory: info.isDirectory() };
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return { exists: false, isSymlink: false, isDirectory: false };
    throw error;
  }
};

const copyExclusiveStream: NonNullable<PoGuardedFiles['copyExclusiveStream']> = async ({
  sourceHandle,
  header,
  destRoot,
  destParentSegments,
  subdir,
  targetName,
  maxBytes,
  maxConflictSuffix = DEFAULT_MAX_CONFLICT_SUFFIX,
  candidateName,
  signal,
  onCleanupWarning,
}) => {
  if (process.platform !== 'darwin' && process.platform !== 'linux') {
    throw errnoError('ENOTSUP', 'Secure asset import requires macOS or Linux.');
  }
  signal?.throwIfAborted();

  if (process.platform === 'linux') {
    if ((await fs.realpath(destRoot)) !== destRoot) {
      throw errnoError('ELOOP', 'Destination root changed or contains a symlink.');
    }
    const dirFlags = LINUX_O_PATH | constants.O_DIRECTORY | constants.O_NOFOLLOW;
    let dirHandle = await fs.open(destRoot, dirFlags);
    try {
      for (const segment of destParentSegments) {
        const child = await fs.open(`/proc/self/fd/${dirHandle.fd}/${segment}`, dirFlags);
        await dirHandle.close();
        dirHandle = child;
      }
      const subdirFdPath = `/proc/self/fd/${dirHandle.fd}/${subdir}`;
      try {
        await fs.mkdir(subdirFdPath);
      } catch (error) {
        if (codeOf(error) !== 'EEXIST') throw error;
      }
      const subdirHandle = await fs.open(subdirFdPath, dirFlags);
      await dirHandle.close();
      dirHandle = subdirHandle;

      const tempName = `.import-${randomUUID()}.tmp`;
      const tempPath = `/proc/self/fd/${dirHandle.fd}/${tempName}`;
      const targetPath = `/proc/self/fd/${dirHandle.fd}/${targetName}`;
      const tempHandle = await fs.open(
        tempPath,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o644,
      );
      let streamed: { readonly sha256: string; readonly size: number };
      try {
        streamed = await streamHandleToDest(sourceHandle, tempHandle, header, maxBytes, signal);
        await tempHandle.sync();
      } finally {
        await tempHandle.close();
      }
      try {
        await fs.link(tempPath, targetPath);
        return { status: 'copied', size: streamed.size };
      } catch (error) {
        if (codeOf(error) !== 'EEXIST') throw error;
        const existingHandle = await fs.open(
          targetPath,
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        );
        try {
          const existingStat = await existingHandle.stat();
          if (!existingStat.isFile()) {
            throw errnoError('EISDIR', 'Destination path is not a regular file.');
          }
          const existingHash = await hashHandle(existingHandle, maxBytes, signal);
          if (existingHash.size === streamed.size && existingHash.sha256 === streamed.sha256) {
            return { status: 'already_present', size: streamed.size };
          }
        } finally {
          await existingHandle.close();
        }
        const suggestedName = await findSuggestedConflictName(
          targetName,
          maxConflictSuffix,
          candidateName,
          async (candidate) => {
            try {
              await fs.lstat(`/proc/self/fd/${dirHandle.fd}/${candidate}`);
              return true;
            } catch (statError) {
              if (codeOf(statError) === 'ENOENT') return false;
              return true;
            }
          },
        );
        return { status: 'conflict', ...(suggestedName === undefined ? {} : { suggestedName }) };
      } finally {
        await cleanUpGuarded(fs.unlink(tempPath), 'remove temporary import file', onCleanupWarning);
      }
    } finally {
      await dirHandle.close();
    }
  }

  // Darwin path: O_NOFOLLOW_ANY (never combined with O_NOFOLLOW) + post-open fstat identity check.
  if ((await fs.realpath(destRoot)) !== destRoot) {
    throw errnoError('ELOOP', 'Destination root changed or contains a symlink.');
  }
  let current = destRoot;
  for (const segment of destParentSegments) {
    current = path.join(current, segment);
    const info = await lstatExistsNoFollow(current);
    if (!info.exists || info.isSymlink || !info.isDirectory) {
      throw errnoError('ENOTDIR', 'Destination folder is not a plain directory.');
    }
  }
  const subdirPath = path.join(current, subdir);
  try {
    await fs.mkdir(subdirPath);
  } catch (error) {
    if (codeOf(error) !== 'EEXIST') throw error;
  }
  const subdirInfo = await lstatExistsNoFollow(subdirPath);
  if (!subdirInfo.exists || subdirInfo.isSymlink || !subdirInfo.isDirectory) {
    throw errnoError('ENOTDIR', `${subdir} must be a regular directory.`);
  }
  if ((await fs.realpath(subdirPath)) !== subdirPath) {
    throw errnoError('ELOOP', 'Destination folder changed or contains a symlink.');
  }

  const destPath = path.join(subdirPath, targetName);
  let destHandle: fs.FileHandle;
  try {
    destHandle = await fs.open(
      destPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | DARWIN_NOFOLLOW_ANY,
      0o644,
    );
  } catch (error) {
    const code = codeOf(error);
    if (code !== 'EEXIST') throw error;

    const existingHandle = await fs.open(destPath, constants.O_RDONLY | constants.O_NONBLOCK | DARWIN_NOFOLLOW_ANY);
    try {
      const existingStat = await existingHandle.stat();
      if (!existingStat.isFile()) {
        throw errnoError('EISDIR', 'Destination path is not a regular file.');
      }
      const [sourceHash, existingHash] = await Promise.all([
        hashHandle(sourceHandle, maxBytes, signal),
        hashHandle(existingHandle, maxBytes, signal),
      ]);
      if (sourceHash.size === existingHash.size && sourceHash.sha256 === existingHash.sha256) {
        return { status: 'already_present', size: sourceHash.size };
      }
    } finally {
      await existingHandle.close();
    }
    const suggestedName = await findSuggestedConflictName(
      targetName,
      maxConflictSuffix,
      candidateName,
      async (candidate) => (await lstatExistsNoFollow(path.join(subdirPath, candidate))).exists,
    );
    return { status: 'conflict', ...(suggestedName === undefined ? {} : { suggestedName }) };
  }

  let writtenSize = 0;
  let writtenDev: number;
  let writtenIno: number;
  try {
    const streamed = await streamHandleToDest(sourceHandle, destHandle, header, maxBytes, signal);
    writtenSize = streamed.size;
    await destHandle.sync();
    const writtenStat = await destHandle.stat();
    writtenDev = writtenStat.dev;
    writtenIno = writtenStat.ino;
    await destHandle.close();
  } catch (error) {
    await cleanUpGuarded(destHandle.close(), 'close destination handle', onCleanupWarning);
    await cleanUpGuarded(fs.unlink(destPath), 'remove partial destination file', onCleanupWarning);
    throw error;
  }

  // Post-open fstat identity verification via fresh O_NOFOLLOW_ANY open.
  let verifyHandle: fs.FileHandle | undefined;
  try {
    verifyHandle = await fs.open(destPath, constants.O_RDONLY | constants.O_NONBLOCK | DARWIN_NOFOLLOW_ANY);
    const verifyStat = await verifyHandle.stat();
    if (!verifyStat.isFile() || verifyStat.dev !== writtenDev || verifyStat.ino !== writtenIno) {
      await cleanUpGuarded(fs.unlink(destPath), 'remove mismatched destination file', onCleanupWarning);
      throw errnoError('ELOOP', 'Destination changed during write.');
    }
  } catch (error) {
    if (codeOf(error) === 'ELOOP' && error instanceof Error && error.message === 'Destination changed during write.') {
      throw error;
    }
    await cleanUpGuarded(fs.unlink(destPath), 'remove unverified destination file', onCleanupWarning);
    const wrapped = errnoError('ELOOP', 'Destination verification failed.');
    wrapped.cause = error;
    throw wrapped;
  } finally {
    await verifyHandle?.close();
  }

  return { status: 'copied', size: writtenSize };
};

/** This host's descriptor-checked local disk (macOS and Linux only). */
export const nodeGuardedFiles: PoGuardedFiles = {
  realpath: (filePath) => fs.realpath(filePath),
  lstat: (filePath) => fs.lstat(filePath),
  open,
  replace,
  createExclusive,
  createPrivateFileUnderExistingParent,
  publishPrivate,
  removePrivate,
  writeNoFollow,
  openContainedRead,
  hashHandle,
  copyExclusiveStream,
};
