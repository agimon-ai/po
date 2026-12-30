/**
 * Theme Path Tests
 *
 * TESTING PATTERNS:
 * - Unit tests with mocked file system
 * - Cover candidate ordering, the legacy fallback, and error reporting
 */

import type { PathLike } from 'node:fs';
import type { Mock } from 'vitest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

interface MockFs {
  promises: {
    readFile: Mock;
    access: Mock;
  };
}

vi.mock('node:fs', (): MockFs => ({
  promises: {
    readFile: vi.fn(),
    access: vi.fn(),
  },
}));

vi.mock('../../src/utils/log', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../../src/utils/TemplatesManagerService', () => ({
  TemplatesManagerService: {
    getWorkspaceRoot: vi.fn(async (): Promise<string> => '/mock/workspace'),
  },
}));

import { promises as fs } from 'node:fs';
import { createNodeStyleSystemHost } from '../../src/bin/nodeHost';
import type { StyleSystemHost } from '../../src/services/host';
import { readExpoColorScheme, resolveStyleSystemThemePath } from '../../src/config/themePath';
import { log } from '../../src/utils/log';
import { TemplatesManagerService } from '../../src/utils/TemplatesManagerService';

const testHost: StyleSystemHost = {
  ...createNodeStyleSystemHost(),
  fs: fs as unknown as StyleSystemHost['fs'],
};

describe('resolveStyleSystemThemePath', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('resolves a worktree theme from the requested app, not the launching checkout', async () => {
    vi.mocked(TemplatesManagerService.getWorkspaceRoot).mockImplementation(async (startPath) =>
      startPath?.startsWith('/external/worktree/') ? '/external/worktree' : '/mock/workspace',
    );
    vi.mocked(fs.access).mockImplementation(async (candidate: PathLike) => {
      if (candidate === '/external/worktree/themes/theme.css') return;
      throw new Error('ENOENT');
    });
    await expect(
      resolveStyleSystemThemePath({
        appPath: '/external/worktree/apps/demo',
        themePath: 'themes/theme.css',
        host: testHost,
      }),
    ).resolves.toBe('/external/worktree/themes/theme.css');
  });

  it('should prefer workspace-root relative theme paths', async () => {
    vi.mocked(fs.access).mockImplementation(async (candidate: PathLike) => {
      if (candidate === '/mock/workspace/packages/frontend/web-theme/dist/agiflow-theme.css') return;
      throw new Error('ENOENT');
    });

    const result = await resolveStyleSystemThemePath({
      appPath: 'apps/agiflow-app',
      themePath: 'packages/frontend/web-theme/dist/agiflow-theme.css',
      host: testHost,
    });

    expect(result).toBe('/mock/workspace/packages/frontend/web-theme/dist/agiflow-theme.css');
    expect(vi.mocked(log.warn)).not.toHaveBeenCalled();
  });

  it('should fall back to legacy app-relative theme paths', async () => {
    vi.mocked(fs.access).mockImplementation(async (candidate: PathLike) => {
      if (candidate === '/mock/workspace/packages/frontend/web-theme/src/legacy-theme.css') return;
      throw new Error('ENOENT');
    });

    const result = await resolveStyleSystemThemePath({
      appPath: 'apps/test-app',
      themePath: '../../packages/frontend/web-theme/src/legacy-theme.css',
      host: testHost,
    });

    expect(result).toBe('/mock/workspace/packages/frontend/web-theme/src/legacy-theme.css');
  });

  it('should warn when the legacy app-relative candidate is the one that resolves', async () => {
    vi.mocked(fs.access).mockImplementation(async (candidate: PathLike) => {
      if (candidate === '/mock/workspace/packages/frontend/web-theme/src/legacy-theme.css') return;
      throw new Error('ENOENT');
    });

    await resolveStyleSystemThemePath({
      appPath: 'apps/test-app',
      themePath: '../../packages/frontend/web-theme/src/legacy-theme.css',
      host: testHost,
    });

    expect(vi.mocked(log.warn)).toHaveBeenCalledWith(expect.stringContaining('resolved app-relative'));
  });

  it('should report all attempted paths when theme path cannot be resolved', async () => {
    vi.mocked(fs.access).mockRejectedValue(new Error('ENOENT'));

    await expect(
      resolveStyleSystemThemePath({
        appPath: 'apps/test-app',
        themePath: 'missing/theme.css',
        host: testHost,
      }),
    ).rejects.toThrow(
      'Theme file not found or not readable. Tried: "/mock/workspace/missing/theme.css", "/mock/workspace/apps/test-app/missing/theme.css"',
    );
  });

  it('should resolve relative to the workspace root when no appPath is given', async () => {
    vi.mocked(fs.access).mockImplementation(async (candidate: PathLike) => {
      if (candidate === '/mock/workspace/theme.css') return;
      throw new Error('ENOENT');
    });

    const result = await resolveStyleSystemThemePath({ themePath: 'theme.css', host: testHost });

    expect(result).toBe('/mock/workspace/theme.css');
  });
});

describe('readExpoColorScheme', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns the Expo userInterfaceStyle when supported', async () => {
    vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify({ expo: { userInterfaceStyle: 'dark' } }));

    await expect(readExpoColorScheme('/mock/workspace/apps/demo', testHost)).resolves.toBe('dark');
  });

  it('ignores an unsupported userInterfaceStyle', async () => {
    vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify({ expo: { userInterfaceStyle: 'sepia' } }));

    await expect(readExpoColorScheme('/mock/workspace/apps/demo', testHost)).resolves.toBeUndefined();
  });

  it('stays quiet when app.json is absent', async () => {
    const error = new Error('ENOENT') as NodeJS.ErrnoException;
    error.code = 'ENOENT';
    vi.mocked(fs.readFile).mockRejectedValue(error);

    await expect(readExpoColorScheme('/mock/workspace/apps/demo', testHost)).resolves.toBeUndefined();
    expect(vi.mocked(log.warn)).not.toHaveBeenCalled();
  });
});
