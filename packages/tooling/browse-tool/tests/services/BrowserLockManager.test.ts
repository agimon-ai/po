/**
 * BrowserLockManager Tests
 *
 * TESTING PATTERNS:
 * - Unit tests with mocked dependencies
 * - Test each method independently
 * - Cover success cases, edge cases, and error handling
 *
 * CODING STANDARDS:
 * - Use descriptive test names (should...)
 * - Arrange-Act-Assert pattern
 * - Mock external dependencies
 * - Test behavior, not implementation
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { nodeLockFs } from '../../src/container/index';
import { BrowserSessionConflictError } from '../../src/dataTypes/BrowserSessionConflictError';
import { BrowserLockManager } from '../../src/services/BrowserLockManager';

describe('BrowserLockManager', () => {
  const service = new BrowserLockManager(path, nodeLockFs(), {
    platform: process.platform,
    isProcessAlive: (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        return typeof error === 'object' && error !== null && 'code' in error && error.code === 'EPERM';
      }
    },
  });
  let testDir: string;

  beforeEach(() => {
    // Create unique test directory for each test
    testDir = path.join(os.tmpdir(), `test-browser-lock-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  });

  afterEach(() => {
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  describe('checkLock', () => {
    it('should return not locked for non-existent directory', async () => {
      const result = await service.checkLock('/non/existent/path/that/does/not/exist');

      expect(result.isLocked).toBe(false);
    });

    it('should return not locked for directory without lock files', async () => {
      fs.mkdirSync(testDir, { recursive: true });

      const result = await service.checkLock(testDir);

      expect(result.isLocked).toBe(false);
    });

    it('should detect lock when SingletonLock exists with valid PID format', async () => {
      fs.mkdirSync(testDir, { recursive: true });
      const lockPath = path.join(testDir, 'SingletonLock');
      // Create a symlink with hostname-PID format (using a non-existent PID)
      fs.symlinkSync('testhost-99999999', lockPath);

      const result = await service.checkLock(testDir);

      expect(result.isLocked).toBe(true);
      expect(result.pid).toBe(99999999);
      expect(result.isProcessAlive).toBe(false);
    });

    it('should detect lock when SingletonSocket exists', async () => {
      fs.mkdirSync(testDir, { recursive: true });
      const socketPath = path.join(testDir, 'SingletonSocket');
      fs.writeFileSync(socketPath, '');

      const result = await service.checkLock(testDir);

      expect(result.isLocked).toBe(true);
    });
  });

  describe('cleanupOrphanedLocks', () => {
    it('should return true when no locks exist', async () => {
      fs.mkdirSync(testDir, { recursive: true });

      const result = await service.cleanupOrphanedLocks(testDir);

      expect(result).toBe(true);
    });

    it('should clean up orphaned SingletonLock from dead process', async () => {
      fs.mkdirSync(testDir, { recursive: true });
      const lockPath = path.join(testDir, 'SingletonLock');

      // Create lock file pointing to non-existent process
      fs.symlinkSync('testhost-99999999', lockPath);

      const result = await service.cleanupOrphanedLocks(testDir);

      expect(result).toBe(true);
      expect(fs.existsSync(lockPath)).toBe(false);
    });
  });

  describe('ensureAvailable', () => {
    it('should not throw for non-existent directory', async () => {
      await expect(service.ensureAvailable('/non/existent/path/that/does/not/exist')).resolves.not.toThrow();
    });

    it('should not throw for directory without locks', async () => {
      fs.mkdirSync(testDir, { recursive: true });

      await expect(service.ensureAvailable(testDir)).resolves.not.toThrow();
    });

    it('should throw BrowserSessionConflictError when locked by running process', async () => {
      fs.mkdirSync(testDir, { recursive: true });
      const lockPath = path.join(testDir, 'SingletonLock');

      // Create lock with current process PID (which is definitely running)
      fs.symlinkSync(`testhost-${process.pid}`, lockPath);

      try {
        await service.ensureAvailable(testDir);
        expect.fail('Should have thrown BrowserSessionConflictError');
      } catch (error) {
        expect(error).toBeInstanceOf(BrowserSessionConflictError);
        expect((error as BrowserSessionConflictError).pid).toBe(process.pid);
      }
    });

    it('should auto-cleanup and succeed for orphaned locks', async () => {
      fs.mkdirSync(testDir, { recursive: true });
      const lockPath = path.join(testDir, 'SingletonLock');

      // Create orphaned lock with non-existent PID
      fs.symlinkSync('testhost-99999999', lockPath);

      await expect(service.ensureAvailable(testDir)).resolves.not.toThrow();
      expect(fs.existsSync(lockPath)).toBe(false);
    });
  });

  describe('BrowserSessionConflictError', () => {
    it('should include PID and userDataDir in error', () => {
      const error = new BrowserSessionConflictError({ message: 'Test error', pid: 12345, userDataDir: '/test/dir' });

      expect(error.name).toBe('BrowserSessionConflictError');
      expect(error.pid).toBe(12345);
      expect(error.userDataDir).toBe('/test/dir');
      expect(error.message).toBe('Test error');
    });
  });
});
