import { path as workerPaths } from 'virtual:po-worker-path';
import { sha256 } from 'virtual:po-worker-sha256';

import {
  encodeFileTagFromDigest,
  fileUrlToPath,
  formatDisplayPath,
  normalizeInputPath,
  type FileAccessCheck,
  type FilePaths,
  type FileTagCrypto,
  type ResolveInputPathOptions,
  type ResolveReadInputPathOptions,
} from './portable';

// The edge form of ./index: the Worker's file namespace is one Durable Object's virtual filesystem, so there is no
// operating-system home, no permission bits and no look-alike file names to probe for.
export {
  decodeUtf8,
  type FileAccessCheck,
  type FileAccessResult,
  type FilePaths,
  type FileTagCrypto,
  type ResolveInputPathOptions,
  type ResolveReadInputPathOptions,
} from './portable';

export function computeFileTag(bytes: Uint8Array, crypto?: FileTagCrypto): string {
  if (typeof crypto?.sha256Sync === 'function') {
    return encodeFileTagFromDigest(crypto.sha256Sync(bytes));
  }
  // Eight base64url characters encode the first six digest bytes exactly.
  const hex = sha256(bytes);
  let prefix = '';
  for (let i = 0; i < 12; i += 2) prefix += String.fromCharCode(Number.parseInt(hex.slice(i, i + 2), 16));
  return btoa(prefix).replaceAll('+', '-').replaceAll('/', '_');
}

export function displayPath(absolutePath: string, cwd: string, paths: FilePaths = workerPaths): string {
  return formatDisplayPath(absolutePath, cwd, paths);
}

/** The edge host's home, as po-core's edge nodeHost and the Durable Object filesystem lay it out. */
const EDGE_HOME = '/home/po';

/**
 * Every path is reported writable: the platform exposes no way to ask, and nodeHost.fileMode answers undefined on the
 * edge so callers skip their permission checks. A write the filesystem refuses (such as under /bundle) fails with its
 * own permission_denied error when the edit is applied.
 */
export async function isWritableFile(_path: string, _checkAccess?: FileAccessCheck): Promise<boolean> {
  return true;
}

export function resolveInputPath(
  input: string,
  cwd: string,
  paths: FilePaths = workerPaths,
  options?: ResolveInputPathOptions,
): string {
  const home = options?.homeDirectory ?? EDGE_HOME;
  let path = normalizeInputPath(input);
  if (path === '~') path = home;
  else if (path.startsWith('~/')) path = `${home}/${path.slice(2)}`;
  else if (path.startsWith('file://')) path = fileUrlToPath(path, false);
  return paths.resolve(cwd, path);
}

/** Without a filesystem argument there is nothing to probe, so this is the plain resolution. */
export async function resolveReadInputPath(
  input: string,
  cwd: string,
  paths: FilePaths = workerPaths,
  options?: ResolveReadInputPathOptions,
): Promise<string> {
  return resolveInputPath(input, cwd, paths, options);
}
