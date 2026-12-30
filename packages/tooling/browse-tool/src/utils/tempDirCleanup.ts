/**
 * Startup sweep for browser temp directories.
 *
 * Browser launches create temp directories that are removed when the browser
 * closes, but a daemon that is SIGKILLed or crashes never gets to do that. The
 * daemon is shared and long-lived, so those leftovers accumulate, including
 * proxy-auth extensions holding plaintext credentials.
 *
 * Reclaims a directory only when its ownership marker confirms the owning
 * process is no longer alive (never age-only).
 */

import type { Path } from 'effect';

import { STEALTH_USER_DATA_PREFIX } from '../services/StealthLauncher.js';
import { browseLog } from './logger.js';
import { PROXY_AUTH_EXTENSION_PREFIX } from './proxyAuthExtension.js';

/** Prefix used for generated extension-mode user-data directories. */
export const EXTENSION_USER_DATA_PREFIX = 'extension-chrome-';

/** Prefix used for profile-less cloak engine user-data directories. */
export const CLOAK_USER_DATA_PREFIX = 'cloak-chrome-';

/** Private marker recording the daemon process that owns a generated temp dir. */
export const TEMP_DIR_OWNER_FILE = '.po-browse-owner.json';

export interface TempDirOwnerMetadata {
  pid: number;
  createdAt: string;
}

export interface TempDirOwnerFs {
  chmod(path: string, mode: number): Promise<void>;
  writeFile(path: string, data: string, options: { readonly mode: number }): Promise<void>;
  pid?(): number;
}

export interface TempDirCleanupFs {
  readdir(path: string): Promise<string[]>;
  stat(path: string): Promise<{ isDirectory(): boolean }>;
  readFile(path: string, encoding: 'utf8'): Promise<string>;
  rm(path: string, options: { readonly recursive: boolean; readonly force: boolean }): Promise<void>;
}

export interface CleanupOrphanedTempDirsOptions {
  /** Override temp root directory (primarily for tests). */
  tempRoot?: string;
  /** Host temp-directory resolver used when `tempRoot` is omitted. */
  tmpdir?: () => string;
  /** Override liveness check (primarily for tests). */
  isProcessAlive?: (pid: number) => boolean;
}

/**
 * Record ownership of a generated browser temp directory and enforce private
 * permissions (0700 on the directory, 0600 on the marker).
 */
export async function writeTempDirOwner(
  dir: string,
  paths: Pick<Path.Path, 'join'>,
  fs: TempDirOwnerFs,
  pid?: number,
): Promise<void> {
  const ownerPid = pid ?? fs.pid?.();
  if (typeof ownerPid !== 'number' || !Number.isInteger(ownerPid) || ownerPid <= 0) {
    throw new Error('writeTempDirOwner requires a positive owner PID or fs.pid().');
  }
  await fs.chmod(dir, 0o700);
  const metadata: TempDirOwnerMetadata = {
    pid: ownerPid,
    createdAt: new Date().toISOString(),
  };
  await fs.writeFile(paths.join(dir, TEMP_DIR_OWNER_FILE), JSON.stringify(metadata), { mode: 0o600 });
}

async function readVerifiedOwnerPid(
  dir: string,
  paths: Pick<Path.Path, 'join'>,
  fs: Pick<TempDirCleanupFs, 'readFile'>,
): Promise<number | null> {
  try {
    const raw = await fs.readFile(paths.join(dir, TEMP_DIR_OWNER_FILE), 'utf8');
    const parsed = JSON.parse(raw) as Partial<TempDirOwnerMetadata>;
    if (typeof parsed.pid !== 'number' || !Number.isInteger(parsed.pid) || parsed.pid <= 0) {
      return null;
    }
    return parsed.pid;
  } catch {
    return null;
  }
}

function getSweepPrefixes(): readonly string[] {
  return [PROXY_AUTH_EXTENSION_PREFIX, STEALTH_USER_DATA_PREFIX, EXTENSION_USER_DATA_PREFIX, CLOAK_USER_DATA_PREFIX];
}

/**
 * Remove abandoned browser temp directories whose recorded owner process is
 * confirmed dead. Directories without a valid ownership marker or whose owner
 * is still alive (or indeterminate) are left untouched.
 *
 * Never throws: a sweep failure must not stop the daemon from starting.
 *
 * @returns Number of directories removed
 */
export async function cleanupOrphanedBrowserTempDirs(
  options: CleanupOrphanedTempDirsOptions | number | undefined,
  paths: Pick<Path.Path, 'join'>,
  fs: TempDirCleanupFs,
): Promise<number> {
  const resolved = typeof options === 'object' && options !== null ? options : {};
  const tempRoot = resolved.tempRoot ?? resolved.tmpdir?.();
  if (!tempRoot) {
    return 0;
  }
  const isProcessAlive = resolved.isProcessAlive;
  if (!isProcessAlive) {
    return 0;
  }
  const prefixes = getSweepPrefixes();
  let removed = 0;

  let entries: string[];
  try {
    entries = await fs.readdir(tempRoot);
  } catch {
    return 0;
  }

  for (const entry of entries) {
    if (!prefixes.some((prefix) => entry.startsWith(prefix))) {
      continue;
    }

    const target = paths.join(tempRoot, entry);
    try {
      const stats = await fs.stat(target);
      if (!stats.isDirectory()) {
        continue;
      }

      const ownerPid = await readVerifiedOwnerPid(target, paths, fs);
      if (ownerPid === null || isProcessAlive(ownerPid)) {
        continue;
      }

      await fs.rm(target, { recursive: true, force: true });
      removed += 1;
    } catch {
      // Skip anything we cannot stat, verify, or remove; the next sweep retries.
    }
  }

  if (removed > 0) {
    browseLog.debug(`[TempCleanup] Removed ${removed} orphaned browser temp director${removed === 1 ? 'y' : 'ies'}`);
  }

  return removed;
}
