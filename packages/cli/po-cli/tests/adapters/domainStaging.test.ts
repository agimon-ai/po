import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  applyDomains: vi.fn(),
  applyMcpAllowlist: vi.fn(),
  persistMcpConfig: vi.fn(),
  collectResources: vi.fn(),
  files: vi.fn((root: string) => ({ root })),
  cwd: vi.fn(() => '/fallback/cwd'),
  pid: 4242,
  homeDirectory: '/home/tester',
  temporaryDirectory: '/host/tmp',
  environment: { PO_TEST_FLAG: '1' } as Record<string, string | undefined>,
  path: { sep: '/' },
}));

vi.mock('@agimon-ai/po-domain/apply', () => ({
  applyDomains: mocks.applyDomains,
}));
vi.mock('@agimon-ai/po-domain/mcp', () => ({
  applyMcpAllowlist: mocks.applyMcpAllowlist,
  persistMcpConfig: mocks.persistMcpConfig,
}));
vi.mock('@agimon-ai/po-domain/resources', () => ({
  collectResources: mocks.collectResources,
}));
vi.mock('../../src/bin/hostBootstrap', () => ({
  cliHost: {
    files: mocks.files,
    hostProcess: { cwd: mocks.cwd, pid: mocks.pid },
    runtime: {
      environment: mocks.environment,
      homeDirectory: mocks.homeDirectory,
      temporaryDirectory: mocks.temporaryDirectory,
    },
  },
  path: mocks.path,
}));

import {
  applyDomains,
  applyMcpAllowlist,
  collectResources,
  persistMcpConfig,
} from '../../src/composition/domainStaging';

describe('domainStaging host adapter', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('binds cliHost filesystem and path when collecting resources', async () => {
    const expected = { skillSources: [] };
    mocks.collectResources.mockResolvedValue(expected);
    const plugins = ['plugin-a'];
    const options = { mcpEnabled: false } as unknown as Parameters<typeof collectResources>[2];

    const result = await collectResources('/repo', plugins, options);

    expect(result).toBe(expected);
    expect(mocks.files).toHaveBeenCalledWith('/repo');
    expect(mocks.collectResources).toHaveBeenCalledWith('/repo', plugins, {
      ...options,
      fs: { root: '/repo' },
      path: mocks.path,
    });
  });

  it('uses temporaryDirectory, then root, then process cwd when applying domains', async () => {
    mocks.applyDomains.mockResolvedValue({ activeDomains: ['core'] });
    const hostConfig = {} as Parameters<typeof applyDomains>[2];

    await applyDomains(
      ['core'],
      { temporaryDirectory: '/tmp/stage', root: '/repo' } as Parameters<typeof applyDomains>[1],
      hostConfig,
    );
    expect(mocks.files).toHaveBeenLastCalledWith('/tmp/stage');
    expect(mocks.applyDomains).toHaveBeenLastCalledWith(
      ['core'],
      { temporaryDirectory: '/tmp/stage', root: '/repo' },
      hostConfig,
      mocks.path,
      {
        fs: { root: '/tmp/stage' },
        environment: mocks.environment,
        homeDirectory: mocks.homeDirectory,
        pid: mocks.pid,
        temporaryDirectory: mocks.temporaryDirectory,
      },
    );

    await applyDomains(['core'], { root: '/repo' } as Parameters<typeof applyDomains>[1]);
    expect(mocks.files).toHaveBeenLastCalledWith('/repo');
    expect(mocks.applyDomains).toHaveBeenLastCalledWith(['core'], { root: '/repo' }, undefined, mocks.path, {
      fs: { root: '/repo' },
      environment: mocks.environment,
      homeDirectory: mocks.homeDirectory,
      pid: mocks.pid,
      temporaryDirectory: mocks.temporaryDirectory,
    });

    await applyDomains(['core'], {} as Parameters<typeof applyDomains>[1]);
    expect(mocks.cwd).toHaveBeenCalledTimes(1);
    expect(mocks.files).toHaveBeenLastCalledWith('/fallback/cwd');
    expect(mocks.applyDomains).toHaveBeenLastCalledWith(['core'], {}, undefined, mocks.path, {
      fs: { root: '/fallback/cwd' },
      environment: mocks.environment,
      homeDirectory: mocks.homeDirectory,
      pid: mocks.pid,
      temporaryDirectory: mocks.temporaryDirectory,
    });
  });

  it('binds repoRoot filesystem when applying an MCP allowlist', async () => {
    const filtered = { mcpServers: {} };
    mocks.applyMcpAllowlist.mockResolvedValue(filtered);
    const config = { mcpServers: { alpha: {} } };
    const allowlist = { servers: ['alpha'] } as unknown as Parameters<typeof applyMcpAllowlist>[1];

    const result = await applyMcpAllowlist(config, allowlist, '/repo', '/tmp/stage');

    expect(result).toBe(filtered);
    expect(mocks.files).toHaveBeenCalledWith('/repo');
    expect(mocks.applyMcpAllowlist).toHaveBeenCalledWith(config, allowlist, '/repo', '/tmp/stage', mocks.path, {
      root: '/repo',
    });
  });

  it('binds targetDirectory filesystem when persisting MCP config', async () => {
    mocks.persistMcpConfig.mockResolvedValue('/target/.mcp.json');

    const result = await persistMcpConfig('/tmp/stage/.mcp.json', '/tmp/stage', '/target');

    expect(result).toBe('/target/.mcp.json');
    expect(mocks.files).toHaveBeenCalledWith('/target');
    expect(mocks.persistMcpConfig).toHaveBeenCalledWith('/tmp/stage/.mcp.json', '/tmp/stage', '/target', mocks.path, {
      root: '/target',
    });
  });
});
