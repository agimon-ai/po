import {
  encodeFileTagFromDigest,
  fileUrlToPath,
  normalizeInputPath,
  type FileAccessCheck,
  type FilePaths,
  type FileTagCrypto,
  type ResolveInputPathOptions,
  type ResolveReadInputPathOptions,
} from './portable';

export {
  decodeUtf8,
  formatDisplayPath as displayPath,
  type FileAccessCheck,
  type FileAccessResult,
  type FilePaths,
  type FileTagCrypto,
  type ResolveInputPathOptions,
  type ResolveReadInputPathOptions,
} from './portable';

const ACCESS_W_OK = 2;
const NARROW_NO_BREAK_SPACE = '\u202f';

export function computeFileTag(bytes: Uint8Array, crypto: FileTagCrypto): string {
  if (typeof crypto?.sha256Sync !== 'function') {
    throw new Error('computeFileTag requires a host sha256Sync capability.');
  }
  return encodeFileTagFromDigest(crypto.sha256Sync(bytes));
}

/** Return whether the current process can edit an existing file. */
export async function isWritableFile(path: string, checkAccess: FileAccessCheck): Promise<boolean> {
  try {
    const result = await checkAccess(path, ACCESS_W_OK);
    if (typeof result === 'boolean') return result;
    if (result.ok) return true;
    return result.error?.code === 'not_supported';
  } catch {
    return false;
  }
}

export function resolveInputPath(
  input: string,
  cwd: string,
  paths: FilePaths,
  options?: ResolveInputPathOptions,
): string {
  let path = normalizeInputPath(input);
  const windows = paths.sep === '\\';
  if (windows) path = normalizeWindowsShellPath(path);
  if (path === '~') {
    if (!options?.homeDirectory) {
      throw new Error('Cannot expand home directory (~) without a homeDirectory capability.');
    }
    path = options.homeDirectory;
  } else if (path.startsWith(`~${paths.sep}`)) {
    if (!options?.homeDirectory) {
      throw new Error('Cannot expand home directory (~) without a homeDirectory capability.');
    }
    path = paths.resolve(options.homeDirectory, path.slice(2));
  } else if (path.startsWith('file://')) {
    path = fileUrlToPath(path, windows);
  }
  return paths.isAbsolute(path) ? paths.resolve(path) : paths.resolve(cwd, path);
}

/** Resolve the same existing-file variants as Pi's native read tool. */
export async function resolveReadInputPath(
  input: string,
  cwd: string,
  paths: FilePaths,
  options?: ResolveReadInputPathOptions,
): Promise<string> {
  const resolved = resolveInputPath(input, cwd, paths, options);
  const exists = options?.exists;
  if (!exists) return resolved;
  if (await exists(resolved)) return resolved;

  const variants = [
    resolved.replace(/ (AM|PM)\./giu, `${NARROW_NO_BREAK_SPACE}$1.`),
    resolved.normalize('NFD'),
    resolved.replaceAll("'", '\u2019'),
    resolved.normalize('NFD').replaceAll("'", '\u2019'),
  ];
  for (const candidate of variants) {
    if (candidate !== resolved && (await exists(candidate))) return candidate;
  }
  return resolved;
}

function normalizeWindowsShellPath(path: string): string {
  if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\')) return path;
  const match = /^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/iu.exec(path);
  if (!match?.[1]) return path;
  const suffix = match[2]?.replaceAll('/', '\\');
  return `${match[1].toUpperCase()}:\\${suffix ?? ''}`;
}
