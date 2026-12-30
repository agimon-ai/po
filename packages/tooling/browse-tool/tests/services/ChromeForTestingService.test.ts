import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { nodeChromeForTestingHost } from '../../src/container/index';
import {
  CHROME_FOR_TESTING_PATH_ENV_VAR,
  ChromeForTestingService,
  getRequestedChromeForTestingVersion,
  isRecorderPageCleanupSafeChromeVersion,
  PINNED_CHROME_FOR_TESTING_VERSION,
  RECORDER_PAGE_CLEANUP_SAFE_MIN_VERSION,
  shouldCleanupRecorderPageAfterStop,
} from '../../src/services/ChromeForTestingService';

describe('ChromeForTestingService', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    for (const tempDir of tempDirs.splice(0)) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('should use an explicit Chrome for Testing executable path without fetching', async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'browse-tool-cft-'));
    tempDirs.push(tempDir);
    const executablePath = path.join(tempDir, 'chrome');
    writeFileSync(executablePath, '#!/bin/sh\n');
    chmodSync(executablePath, 0o755);
    const fetchMock = vi.spyOn(globalThis, 'fetch');

    const service = new ChromeForTestingService({ executablePath }, path, nodeChromeForTestingHost());

    await expect(service.getExecutablePath()).resolves.toBe(executablePath);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('should fail without fallback when an explicit Chrome for Testing path is invalid', async () => {
    const executablePath = path.join(tmpdir(), 'missing-chrome-for-testing');
    const fetchMock = vi.spyOn(globalThis, 'fetch');

    const service = new ChromeForTestingService({ executablePath }, path, nodeChromeForTestingHost());

    await expect(service.getExecutablePath()).rejects.toThrow(
      `Chrome for Testing executable configured by ${CHROME_FOR_TESTING_PATH_ENV_VAR} was not found or is not executable: ${executablePath}`,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('should resolve the pinned Chrome for Testing version from the known-good feed', async () => {
    const service = new ChromeForTestingService({}, path, nodeChromeForTestingHost());
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({
        timestamp: '2026-03-07T00:00:00.000Z',
        versions: [
          {
            version: '146.0.7680.66',
            revision: '1548870',
            downloads: { chrome: [] },
          },
          {
            version: PINNED_CHROME_FOR_TESTING_VERSION,
            revision: '1532585',
            downloads: {
              chrome: [
                {
                  platform: 'mac-arm64',
                  url: 'https://storage.googleapis.com/example/chrome-mac-arm64.zip',
                },
              ],
            },
          },
        ],
      }),
    } as Response);

    const versionInfo = await (
      service as unknown as { fetchVersionInfo(requestedVersion: string): Promise<{ version: string }> }
    ).fetchVersionInfo(PINNED_CHROME_FOR_TESTING_VERSION);

    expect(fetchMock).toHaveBeenCalledWith(
      expect.objectContaining({
        href: 'https://googlechromelabs.github.io/chrome-for-testing/known-good-versions-with-downloads.json',
      }),
      expect.objectContaining({ method: 'GET' }),
    );
    expect(versionInfo.version).toBe(PINNED_CHROME_FOR_TESTING_VERSION);
  });

  it('should fail when the pinned version is missing from the feed', async () => {
    const service = new ChromeForTestingService({}, path, nodeChromeForTestingHost());
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({
        timestamp: '2026-03-07T00:00:00.000Z',
        versions: [],
      }),
    } as Response);

    await expect(
      (
        service as unknown as { fetchVersionInfo(requestedVersion: string): Promise<{ version: string }> }
      ).fetchVersionInfo(PINNED_CHROME_FOR_TESTING_VERSION),
    ).rejects.toThrow(`Chrome for Testing version ${PINNED_CHROME_FOR_TESTING_VERSION} not found in feed`);
  });

  it('should prefer the configured version over the pinned config', async () => {
    const service = new ChromeForTestingService({ version: '146.0.7680.72' }, path, nodeChromeForTestingHost());
    vi.spyOn(service, 'getInstalledVersion').mockResolvedValue(null);
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url.includes('known-good-versions-with-downloads.json')) {
        return {
          ok: true,
          json: async () => ({
            timestamp: '2026-03-15T00:00:00.000Z',
            versions: [
              {
                version: PINNED_CHROME_FOR_TESTING_VERSION,
                revision: '1532585',
                downloads: { chrome: [] },
              },
              {
                version: '146.0.7680.72',
                revision: '1549444',
                downloads: {
                  chrome: [
                    {
                      platform: 'mac-arm64',
                      url: 'https://storage.googleapis.com/example/chrome-146-mac-arm64.zip',
                    },
                  ],
                },
              },
            ],
          }),
        } as Response;
      }

      return {
        ok: true,
        body: new ReadableStream({
          start(controller) {
            controller.close();
          },
        }),
      } as Response;
    });

    vi.spyOn(
      service as unknown as { extractZip(zipPath: string, extractDir: string): Promise<void> },
      'extractZip',
    ).mockResolvedValue(undefined);
    vi.spyOn(
      service as unknown as { getExpectedExecutablePath(): string },
      'getExpectedExecutablePath',
    ).mockReturnValue('/mock/chrome-for-testing');
    vi.spyOn(
      service as unknown as { download(versionInfo: { version: string }): Promise<string> },
      'download',
    ).mockImplementation(async (versionInfo) => versionInfo.version);

    await expect(service.getExecutablePath()).resolves.toBe('146.0.7680.72');
  });

  it('should compare recorder cleanup support by Chrome version', () => {
    expect(isRecorderPageCleanupSafeChromeVersion(RECORDER_PAGE_CLEANUP_SAFE_MIN_VERSION)).toBe(true);
    expect(isRecorderPageCleanupSafeChromeVersion('147.0.7727.2')).toBe(false);
    expect(isRecorderPageCleanupSafeChromeVersion('148.0.7730.2')).toBe(true);
  });

  it('should derive recorder cleanup support from the requested version', () => {
    expect(getRequestedChromeForTestingVersion()).toBe(PINNED_CHROME_FOR_TESTING_VERSION);
    expect(shouldCleanupRecorderPageAfterStop()).toBe(
      isRecorderPageCleanupSafeChromeVersion(PINNED_CHROME_FOR_TESTING_VERSION),
    );

    expect(getRequestedChromeForTestingVersion('147.0.7727.3')).toBe('147.0.7727.3');
    expect(shouldCleanupRecorderPageAfterStop('147.0.7727.3')).toBe(true);
  });

  it('should coalesce concurrent getExecutablePath calls into a single fetch and download', async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'browse-tool-cft-'));
    tempDirs.push(tempDir);
    const fakeExecPath = path.join(tempDir, 'chrome');
    writeFileSync(fakeExecPath, '#!/bin/sh\n');
    chmodSync(fakeExecPath, 0o755);

    const service = new ChromeForTestingService({ version: '146.0.7680.72' }, path, nodeChromeForTestingHost());
    vi.spyOn(service, 'getInstalledVersion').mockResolvedValue(null);
    vi.spyOn(
      service as unknown as { getExpectedExecutablePath(): string },
      'getExpectedExecutablePath',
    ).mockReturnValue(fakeExecPath);

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
      return {
        ok: true,
        json: async () => ({
          timestamp: '2026-03-15T00:00:00.000Z',
          versions: [
            {
              version: '146.0.7680.72',
              revision: '1549444',
              downloads: {
                chrome: [
                  {
                    platform: 'mac-arm64',
                    url: 'https://storage.googleapis.com/example/chrome-146-mac-arm64.zip',
                  },
                ],
              },
            },
          ],
        }),
      } as Response;
    });

    const downloadSpy = vi
      .spyOn(service as unknown as { download(versionInfo: { version: string }): Promise<string> }, 'download')
      .mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 15));
        return fakeExecPath;
      });

    const results = await Promise.all(Array.from({ length: 100 }, () => service.getExecutablePath()));
    expect(results).toHaveLength(100);
    expect(results.every((value) => value === fakeExecPath)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(downloadSpy).toHaveBeenCalledTimes(1);

    // Subsequent call hits the validated cache without re-fetching or re-downloading.
    await expect(service.getExecutablePath()).resolves.toBe(fakeExecPath);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(downloadSpy).toHaveBeenCalledTimes(1);
  });

  it('should retry after a failed executable resolution without caching the failure', async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'browse-tool-cft-'));
    tempDirs.push(tempDir);
    const fakeExecPath = path.join(tempDir, 'chrome');
    writeFileSync(fakeExecPath, '#!/bin/sh\n');
    chmodSync(fakeExecPath, 0o755);

    const service = new ChromeForTestingService({ version: '146.0.7680.72' }, path, nodeChromeForTestingHost());
    vi.spyOn(service, 'getInstalledVersion').mockResolvedValue(null);
    vi.spyOn(
      service as unknown as { getExpectedExecutablePath(): string },
      'getExpectedExecutablePath',
    ).mockReturnValue(fakeExecPath);

    let fetchCalls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      fetchCalls += 1;
      if (fetchCalls === 1) {
        return { ok: false, statusText: 'Service Unavailable' } as Response;
      }
      return {
        ok: true,
        json: async () => ({
          timestamp: '2026-03-15T00:00:00.000Z',
          versions: [
            {
              version: '146.0.7680.72',
              revision: '1549444',
              downloads: {
                chrome: [
                  {
                    platform: 'mac-arm64',
                    url: 'https://storage.googleapis.com/example/chrome-146-mac-arm64.zip',
                  },
                ],
              },
            },
          ],
        }),
      } as Response;
    });

    const downloadSpy = vi
      .spyOn(service as unknown as { download(versionInfo: { version: string }): Promise<string> }, 'download')
      .mockResolvedValue(fakeExecPath);

    // First call falls back to existing execPath only if it exists; remove it to force failure.
    rmSync(fakeExecPath);
    await expect(service.getExecutablePath()).rejects.toThrow('Service Unavailable');

    writeFileSync(fakeExecPath, '#!/bin/sh\n');
    chmodSync(fakeExecPath, 0o755);
    await expect(service.getExecutablePath()).resolves.toBe(fakeExecPath);
    expect(fetchCalls).toBe(2);
    expect(downloadSpy).toHaveBeenCalledTimes(1);
  });

  it('should invalidate a cached executable path when the binary is removed from disk', async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'browse-tool-cft-'));
    tempDirs.push(tempDir);
    const fakeExecPath = path.join(tempDir, 'chrome');
    writeFileSync(fakeExecPath, '#!/bin/sh\n');
    chmodSync(fakeExecPath, 0o755);

    const service = new ChromeForTestingService({ version: '146.0.7680.72' }, path, nodeChromeForTestingHost());
    vi.spyOn(service, 'getInstalledVersion').mockResolvedValue(null);
    vi.spyOn(
      service as unknown as { getExpectedExecutablePath(): string },
      'getExpectedExecutablePath',
    ).mockReturnValue(fakeExecPath);

    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({
        timestamp: '2026-03-15T00:00:00.000Z',
        versions: [
          {
            version: '146.0.7680.72',
            revision: '1549444',
            downloads: {
              chrome: [
                {
                  platform: 'mac-arm64',
                  url: 'https://storage.googleapis.com/example/chrome-146-mac-arm64.zip',
                },
              ],
            },
          },
        ],
      }),
    } as Response);

    const downloadSpy = vi
      .spyOn(service as unknown as { download(versionInfo: { version: string }): Promise<string> }, 'download')
      .mockImplementation(async () => {
        writeFileSync(fakeExecPath, '#!/bin/sh\n');
        chmodSync(fakeExecPath, 0o755);
        return fakeExecPath;
      });

    await expect(service.getExecutablePath()).resolves.toBe(fakeExecPath);
    expect(downloadSpy).toHaveBeenCalledTimes(1);

    rmSync(fakeExecPath);
    await expect(service.getExecutablePath()).resolves.toBe(fakeExecPath);
    expect(downloadSpy).toHaveBeenCalledTimes(2);
  });

  it('should invalidate cached executable and metadata entries on update', async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'browse-tool-cft-'));
    tempDirs.push(tempDir);
    const fakeCacheDir = path.join(tempDir, 'cache');
    const fakeExecPath = path.join(fakeCacheDir, 'chrome');

    const service = new ChromeForTestingService({ version: '146.0.7680.72' }, path, nodeChromeForTestingHost());
    (service as unknown as { cacheDir: string }).cacheDir = fakeCacheDir;
    vi.spyOn(service, 'getInstalledVersion').mockResolvedValue(null);
    vi.spyOn(
      service as unknown as { getExpectedExecutablePath(): string },
      'getExpectedExecutablePath',
    ).mockReturnValue(fakeExecPath);

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        ({
          ok: true,
          json: async () => ({
            timestamp: '2026-03-15T00:00:00.000Z',
            versions: [
              {
                version: '146.0.7680.72',
                revision: '1549444',
                downloads: {
                  chrome: [
                    {
                      platform: 'mac-arm64',
                      url: 'https://storage.googleapis.com/example/chrome-146-mac-arm64.zip',
                    },
                  ],
                },
              },
            ],
          }),
        }) as Response,
    );

    const downloadSpy = vi
      .spyOn(service as unknown as { download(versionInfo: { version: string }): Promise<string> }, 'download')
      .mockImplementation(async () => {
        const fs = await import('node:fs');
        fs.mkdirSync(fakeCacheDir, { recursive: true });
        writeFileSync(fakeExecPath, '#!/bin/sh\n');
        chmodSync(fakeExecPath, 0o755);
        return fakeExecPath;
      });

    await expect(service.getExecutablePath()).resolves.toBe(fakeExecPath);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(downloadSpy).toHaveBeenCalledTimes(1);

    const updates = Array.from({ length: 100 }, () => service.update());
    await expect(Promise.all([...updates, service.getExecutablePath()])).resolves.toEqual(
      Array(101).fill(fakeExecPath),
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(downloadSpy).toHaveBeenCalledTimes(2);
  });
});
