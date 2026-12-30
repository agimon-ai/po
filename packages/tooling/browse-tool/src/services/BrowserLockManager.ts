/**
 * BrowserLockManager
 *
 * DESIGN PATTERNS:
 * - Service pattern for browser lock detection and cleanup
 * - Platform-aware lock file handling (macOS/Linux/Windows)
 * - Orphaned process detection and cleanup
 *
 * CODING STANDARDS:
 * - Use async/await for file system operations
 * - Throw descriptive errors for lock conflicts
 * - Keep methods focused on lock management
 *
 * AVOID:
 * - Forcefully killing active browser sessions without user consent
 * - Ignoring lock files that indicate legitimate active sessions
 */

import type { Path } from 'effect';

import { BrowserSessionConflictError } from '../dataTypes/BrowserSessionConflictError.js';

export interface LockInfo {
  /** Whether a lock exists */
  isLocked: boolean;
  /** Process ID holding the lock (if detectable) */
  pid?: number;
  /** Whether the locking process is still running */
  isProcessAlive?: boolean;
  /** Lock file path */
  lockFilePath?: string;
  /** Socket file path (Linux/macOS) */
  socketPath?: string;
}

export interface IBrowserLockManager {
  /**
   * Check if a user data directory is locked by another Chrome process
   */
  checkLock(userDataDir: string): Promise<LockInfo>;

  /**
   * Clean up orphaned locks from crashed processes
   * Returns true if cleanup was successful
   */
  cleanupOrphanedLocks(userDataDir: string): Promise<boolean>;

  /**
   * Ensure the user data directory is available for use
   * Throws an error if locked by an active process
   */
  ensureAvailable(userDataDir: string): Promise<void>;
}

export interface BrowserLockFs {
  access(path: string): Promise<void>;
  lstat(path: string): Promise<{ isSymbolicLink(): boolean }>;
  readFile(path: string, encoding: 'utf-8'): Promise<string>;
  readlink(path: string): Promise<string>;
  unlink(path: string): Promise<void>;
}

export interface BrowserLockOptions {
  readonly platform?: string;
  readonly isProcessAlive?: (pid: number) => boolean;
}

export class BrowserLockManager implements IBrowserLockManager {
  private readonly platform: string;
  private readonly isProcessAliveFn?: (pid: number) => boolean;

  constructor(
    private readonly paths: Pick<Path.Path, 'join'>,
    private readonly fs: BrowserLockFs,
    options: BrowserLockOptions = {},
  ) {
    this.platform = options.platform ?? 'linux';
    this.isProcessAliveFn = options.isProcessAlive;
  }

  /**
   * Check if a user data directory is locked by another Chrome process
   */
  async checkLock(userDataDir: string): Promise<LockInfo> {
    const lockInfo: LockInfo = {
      isLocked: false,
    };

    if (this.platform === 'win32') {
      return this.checkWindowsLock(userDataDir, lockInfo);
    }

    return this.checkUnixLock(userDataDir, lockInfo);
  }

  /**
   * Clean up orphaned locks from crashed processes
   */
  async cleanupOrphanedLocks(userDataDir: string): Promise<boolean> {
    const lockInfo = await this.checkLock(userDataDir);

    if (!lockInfo.isLocked) {
      return true;
    }

    if (lockInfo.isProcessAlive) {
      return false;
    }

    // Process is dead, clean up orphaned locks
    const filesToClean = [
      this.paths.join(userDataDir, 'SingletonLock'),
      this.paths.join(userDataDir, 'SingletonCookie'),
      this.paths.join(userDataDir, 'SingletonSocket'),
      this.paths.join(userDataDir, 'lockfile'),
      this.paths.join(userDataDir, 'Default', 'LOCK'),
    ];
    let cleaned = true;
    for (const file of filesToClean) {
      try {
        await this.fs.unlink(file);
      } catch (error) {
        // Missing locks are already clean. Finish the other files before reporting failure.
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) cleaned = false;
      }
    }
    return cleaned;
  }

  /**
   * Ensure the user data directory is available for use
   */
  async ensureAvailable(userDataDir: string): Promise<void> {
    const lockInfo = await this.checkLock(userDataDir);

    if (!lockInfo.isLocked) {
      return;
    }

    if (lockInfo.isProcessAlive) {
      throw new BrowserSessionConflictError({
        message: `Browser session conflict: Another Chrome process (PID: ${lockInfo.pid}) is using this profile.\nUser data directory: ${userDataDir}\n\nTo resolve:\n1. Close the existing browser session manually\n2. Or use a different profile name\n3. Or kill the process: kill ${lockInfo.pid}`,
        pid: lockInfo.pid,
        userDataDir,
      });
    }

    const cleaned = await this.cleanupOrphanedLocks(userDataDir);
    if (!cleaned) {
      throw new Error(`Failed to clean up orphaned browser lock in ${userDataDir}`);
    }
  }

  /**
   * Check Unix-style lock files (macOS/Linux)
   * Note: Chrome creates SingletonLock as a symlink where the TARGET string
   * contains the lock info (hostname-PID), not pointing to an actual file.
   * We must use lstat (not access) to detect the symlink itself.
   */
  private async checkUnixLock(userDataDir: string, lockInfo: LockInfo): Promise<LockInfo> {
    const singletonLockPath = this.paths.join(userDataDir, 'SingletonLock');
    const singletonSocketPath = this.paths.join(userDataDir, 'SingletonSocket');

    lockInfo.lockFilePath = singletonLockPath;
    lockInfo.socketPath = singletonSocketPath;

    // Check if SingletonLock symlink exists (don't follow the link)
    if (await this.symlinkExists(singletonLockPath)) {
      try {
        const lockTarget = await this.fs.readlink(singletonLockPath);
        // Format: hostname-PID
        const match = lockTarget.match(/-(\d+)$/);
        if (match) {
          lockInfo.isLocked = true;
          lockInfo.pid = Number.parseInt(match[1], 10);
          lockInfo.isProcessAlive = this.isProcessRunning(lockInfo.pid);
        }
      } catch (error) {
        // Chrome can release the lock between lstat and readlink. Still check the socket below.
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
      }
    }

    if (
      !lockInfo.isLocked &&
      (await this.fs.access(singletonSocketPath).then(
        () => true,
        () => false,
      ))
    ) {
      lockInfo.isLocked = true;
      lockInfo.isProcessAlive = true;
    }

    return lockInfo;
  }

  /**
   * Check if a symlink exists (without following it)
   */
  private async symlinkExists(symlinkPath: string): Promise<boolean> {
    try {
      const stats = await this.fs.lstat(symlinkPath);
      return stats.isSymbolicLink();
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false;
      throw error;
    }
  }

  /**
   * Check Windows-style lock files
   */
  private async checkWindowsLock(userDataDir: string, lockInfo: LockInfo): Promise<LockInfo> {
    const lockFilePath = this.paths.join(userDataDir, 'lockfile');

    lockInfo.lockFilePath = lockFilePath;

    try {
      const content = await this.fs.readFile(lockFilePath, 'utf-8');
      const pid = Number.parseInt(content.trim(), 10);
      if (!Number.isNaN(pid)) {
        lockInfo.isLocked = true;
        lockInfo.pid = pid;
        lockInfo.isProcessAlive = this.isProcessRunning(pid);
      }
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    }

    return lockInfo;
  }

  /**
   * Check if a process is running by PID
   */
  private isProcessRunning(pid: number): boolean {
    return this.isProcessAliveFn ? this.isProcessAliveFn(pid) : false;
  }
}
