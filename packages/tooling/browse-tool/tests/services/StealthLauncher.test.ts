/**
 * StealthLauncher Tests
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

import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { spawnMock } = vi.hoisted(() => ({
  spawnMock: vi.fn(),
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: spawnMock };
});

import { nodeLockFs, nodeStealthLauncherHost } from '../../src/container/index';
import { BrowserLockManager } from '../../src/services/BrowserLockManager';
import type { IPageRegistry } from '../../src/services/PageRegistry';
import type { IProfileService } from '../../src/services/ProfileService';
import { StealthLauncher } from '../../src/services/StealthLauncher';

describe('StealthLauncher', () => {
  let service: StealthLauncher;
  let mockProfileService: IProfileService;
  let mockPageRegistry: IPageRegistry;

  beforeEach(() => {
    mockProfileService = {
      get: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
      list: vi.fn(),
      getProfilesDir: vi.fn().mockReturnValue('/tmp/profiles'),
      loadStorageState: vi.fn(),
      saveStorageState: vi.fn(),
    };

    mockPageRegistry = {
      register: vi.fn(),
      registerExtensionPage: vi.fn(),
      get: vi.fn(),
      remove: vi.fn(),
      list: vi.fn(),
      findByOwner: vi.fn().mockReturnValue([]),
      findByBrowser: vi.fn(),
      findByProfile: vi.fn(),
      updateMetadata: vi.fn(),
      touchPage: vi.fn(),
      clear: vi.fn(),
    };

    service = new StealthLauncher(
      mockProfileService,
      mockPageRegistry,
      new BrowserLockManager(path, nodeLockFs()),
      {},
      undefined,
      path,
      { ...nodeStealthLauncherHost(), spawn: spawnMock },
    );
  });

  describe('findChromePath', () => {
    it('should return a string or null when finding Chrome path', async () => {
      const result = await service.findChromePath();

      expect(result === null || typeof result === 'string').toBe(true);
    });
  });

  describe('listBrowsers', () => {
    it('should return empty array when no browsers are launched', () => {
      const result = service.listBrowsers();

      expect(result).toEqual([]);
    });
  });

  describe('getBrowser', () => {
    it('should return undefined for non-existent browser', () => {
      const result = service.getBrowser('non-existent-id');

      expect(result).toBeUndefined();
    });
  });

  describe('lifecycle regressions', () => {
    it('rejects spawn failure before PID without unhandled error and removes temp dirs', async () => {
      const extensionDir = await fs.mkdtemp(path.join(os.tmpdir(), 'po-stealth-ext-'));
      await fs.writeFile(path.join(extensionDir, 'manifest.json'), '{}');
      const fakeChild = new EventEmitter() as ChildProcess;
      Object.assign(fakeChild, { pid: undefined });
      spawnMock.mockImplementationOnce(() => {
        queueMicrotask(() => fakeChild.emit('error', new Error('ENOENT')));
        return fakeChild;
      });
      vi.spyOn(service, 'findChromePath').mockResolvedValue('/fake/chrome');

      const beforeDirs = new Set(
        (await fs.readdir(os.tmpdir())).filter(
          (d) => d.startsWith('stealth-chrome-') || d.startsWith('proxy-auth-ext-'),
        ),
      );

      try {
        await expect(
          service.launch({
            extensionPath: extensionDir,
            proxy: { server: 'http://proxy.local:8080', username: 'u', password: 'p' },
          }),
        ).rejects.toThrow(/Failed to start Chrome process/);

        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(service.listBrowsers()).toEqual([]);
        const afterDirs = (await fs.readdir(os.tmpdir())).filter(
          (d) => d.startsWith('stealth-chrome-') || d.startsWith('proxy-auth-ext-'),
        );
        expect(afterDirs.filter((d) => !beforeDirs.has(d))).toEqual([]);
      } finally {
        await fs.rm(extensionDir, { recursive: true, force: true });
      }
    });

    it('rejects new launches after markDisposed and joins in-flight launch on closeAll', async () => {
      const extensionDir = await fs.mkdtemp(path.join(os.tmpdir(), 'po-stealth-ext-'));
      await fs.writeFile(path.join(extensionDir, 'manifest.json'), '{}');
      let releaseFind!: (value: string | null) => void;
      vi.spyOn(service, 'findChromePath').mockImplementationOnce(
        () =>
          new Promise<string | null>((resolve) => {
            releaseFind = resolve;
          }),
      );
      const fakeChild = new EventEmitter() as ChildProcess;
      Object.assign(fakeChild, { pid: 99999 });
      spawnMock.mockReturnValueOnce(fakeChild);
      vi.spyOn(service, 'close').mockResolvedValue(undefined);

      try {
        const launchPromise = service.launch({ extensionPath: extensionDir });
        service.markDisposed();
        await expect(service.launch({ extensionPath: extensionDir })).rejects.toThrow(/shutting down/i);

        const closeAllPromise = service.closeAll();
        releaseFind('/fake/chrome');
        await launchPromise;
        await closeAllPromise;
      } finally {
        await fs.rm(extensionDir, { recursive: true, force: true });
      }
    });
  });
});
