import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createNodeProxyHost } from '../../src/bin/nodeHost';
import type { ProxyHostService } from '../../src/host';
import { findConfigFile } from '../../src/utils/findConfigFile';

const mockAccess = vi.fn<ProxyHostService['fs']['access']>();
const nodeHost = createNodeProxyHost();
const host: ProxyHostService = { ...nodeHost, fs: { ...nodeHost.fs, access: mockAccess } };
function filesAt(...paths: string[]): void {
  mockAccess.mockImplementation(async (filePath) => {
    if (!paths.includes(String(filePath))) throw Object.assign(new Error('Missing'), { code: 'ENOENT' });
  });
}

describe('findConfigFile', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('PROJECT_PATH', '/test/project');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each(['yaml', 'yml', 'json'])('finds a %s config in PROJECT_PATH', async (extension) => {
    const configPath = `/test/project/mcp-config.${extension}`;
    filesAt(configPath);
    expect(await findConfigFile(host)).toBe(configPath);
    expect(mockAccess).toHaveBeenCalledWith(configPath);
  });

  it('falls back to cwd when PROJECT_PATH is not set', async () => {
    vi.stubEnv('PROJECT_PATH', '');
    const configPath = `${process.cwd()}/mcp-config.yaml`;
    filesAt(configPath);
    expect(await findConfigFile(host)).toBe(configPath);
  });

  it('falls back to cwd when PROJECT_PATH has no config', async () => {
    const configPath = `${process.cwd()}/mcp-config.json`;
    filesAt(configPath);
    expect(await findConfigFile(host)).toBe(configPath);
  });

  it('returns null when no config exists', async () => {
    filesAt();
    expect(await findConfigFile(host)).toBeNull();
  });

  it('prioritizes PROJECT_PATH over cwd', async () => {
    filesAt('/test/project/mcp-config.yaml', `${process.cwd()}/mcp-config.yaml`);
    expect(await findConfigFile(host)).toBe('/test/project/mcp-config.yaml');
  });
});
