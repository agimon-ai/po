import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import chromeForTestingConfig from '../../src/config/chrome-for-testing.json';
import cloakBrowserConfig from '../../src/config/cloakbrowser.json';
import {
  buildDockerChromeForTestingImage,
  type DockerChromeForTestingHost,
  dockerImageExistsLocally,
  ensureCloakBrowserImageAvailable,
  ensureManagedDockerChromeForTestingImageAvailable,
  resolveChromeForTestingArchivePlatform,
} from '../../src/utils/dockerChromeForTesting';

function createMockHost(overrides: Partial<DockerChromeForTestingHost> = {}): DockerChromeForTestingHost {
  return {
    access: vi.fn(async (target: string) => {
      if (target === '/workspace/pnpm-workspace.yaml') return;
      throw new Error('ENOENT');
    }),
    readFile: vi.fn(async (target: string) => {
      if (target === '/workspace/packages/tooling/browse-tool/package.json') {
        return JSON.stringify({ name: '@agimon-ai/po-browse-tool' });
      }
      throw new Error('ENOENT');
    }),
    fileURLToPath: vi.fn(() => '/workspace/packages/tooling/browse-tool/src/utils/dockerChromeForTesting.ts'),
    runDockerCommand: vi.fn(async () => ({ exitCode: 0, stderr: '' })),
    ...overrides,
  };
}

describe('dockerChromeForTesting', () => {
  it('checks local docker image existence via injected host', async () => {
    const runDockerCommand = vi.fn().mockResolvedValueOnce({ exitCode: 0, stderr: '' }).mockResolvedValueOnce({
      exitCode: 1,
      stderr: 'missing',
    });
    const host = createMockHost({ runDockerCommand });

    await expect(dockerImageExistsLocally('example:1', host)).resolves.toBe(true);
    await expect(dockerImageExistsLocally('example:2', host)).resolves.toBe(false);
    expect(runDockerCommand).toHaveBeenNthCalledWith(1, ['image', 'inspect', 'example:1'], 'ignore');
    expect(runDockerCommand).toHaveBeenNthCalledWith(2, ['image', 'inspect', 'example:2'], 'ignore');
  });

  it('resolves dockerfile, workspace build context, and archive platform when building managed images', async () => {
    const runDockerCommand = vi
      .fn()
      .mockResolvedValueOnce({ exitCode: 1, stderr: '' })
      .mockResolvedValueOnce({ exitCode: 0, stderr: '' });
    const host = createMockHost({ runDockerCommand });

    const built = await ensureManagedDockerChromeForTestingImageAvailable(
      {
        image: chromeForTestingConfig.dockerImage,
        platform: 'linux/arm64',
      },
      path.posix,
      host,
    );

    expect(built).toBe(true);
    expect(resolveChromeForTestingArchivePlatform('linux/arm64')).toBe('linux-arm64');
    expect(runDockerCommand).toHaveBeenNthCalledWith(
      2,
      expect.arrayContaining([
        'buildx',
        'build',
        '--platform',
        'linux/arm64',
        '-f',
        '/workspace/packages/tooling/browse-tool/docker/chrome-for-testing.Dockerfile',
        '/workspace',
      ]),
      'inherit',
    );
  });

  it('builds cloakbrowser image when managed and missing locally', async () => {
    const runDockerCommand = vi
      .fn()
      .mockResolvedValueOnce({ exitCode: 1, stderr: '' })
      .mockResolvedValueOnce({ exitCode: 0, stderr: '' });
    const host = createMockHost({ runDockerCommand });

    const built = await ensureCloakBrowserImageAvailable(
      { image: cloakBrowserConfig.dockerImage, platform: 'linux/amd64' },
      path.posix,
      host,
    );

    expect(built).toBe(true);
    expect(runDockerCommand).toHaveBeenNthCalledWith(
      2,
      expect.arrayContaining([
        '-f',
        '/workspace/packages/tooling/browse-tool/docker/cloakbrowser.Dockerfile',
        '/workspace',
      ]),
      'inherit',
    );
  });

  it('surfaces stderr when docker build fails', async () => {
    const host = createMockHost({
      runDockerCommand: vi.fn(async () => ({ exitCode: 1, stderr: 'daemon unavailable  ' })),
    });

    await expect(
      buildDockerChromeForTestingImage({ image: 'custom:146.0.7680.72', stdio: 'pipe' }, path.posix, host),
    ).rejects.toThrow('Failed to build Docker image custom:146.0.7680.72: daemon unavailable');
  });
});
