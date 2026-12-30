import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { nodeProxyConfigHost } from '../../src/container/index';
import { ProxyConfigService } from '../../src/services/ProxyConfigService';

function createProxyConfigDir(): string {
  return mkdtempSync(path.join(tmpdir(), 'browse-tool-proxy-config-'));
}

function writeProxyConfig(dir: string, name: string, content: string): void {
  writeFileSync(path.join(dir, `${name}.yaml`), content, 'utf8');
}

describe('ProxyConfigService', async () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns explicit proxy objects unchanged', async () => {
    const service = new ProxyConfigService({}, path, nodeProxyConfigHost());
    const proxy = { server: 'http://explicit.example:8080', username: 'u' };

    expect(await service.resolve({ proxy, proxyConfigDir: createProxyConfigDir() })).toBe(proxy);
  });

  it('prefers profile proxy over session and default configs', async () => {
    const dir = createProxyConfigDir();
    writeProxyConfig(dir, 'work', 'server: http://profile.example:8080\n');
    writeProxyConfig(dir, 'session', 'server: http://session.example:8080\n');
    writeProxyConfig(dir, 'default', 'server: http://default.example:8080\n');

    const service = new ProxyConfigService({}, path, nodeProxyConfigHost());

    expect(await service.resolve({ proxy: true, profileName: 'work', proxyConfigDir: dir })).toEqual({
      server: 'http://profile.example:8080',
    });
  });

  it('loads session.yaml when proxy is true and no profile config exists', async () => {
    const dir = createProxyConfigDir();
    writeProxyConfig(dir, 'session', 'server: http://session.example:8080\nbypass: localhost,127.0.0.1\n');

    const service = new ProxyConfigService({}, path, nodeProxyConfigHost());

    expect(await service.resolve({ proxy: true, profileName: 'missing', proxyConfigDir: dir })).toEqual({
      server: 'http://session.example:8080',
      bypass: 'localhost,127.0.0.1',
    });
  });

  it('throws when proxy is true and session.yaml is missing', async () => {
    const service = new ProxyConfigService({}, path, nodeProxyConfigHost());

    await expect(service.resolve({ proxy: true, proxyConfigDir: createProxyConfigDir() })).rejects.toThrow(
      /session\.yaml/,
    );
  });

  it('falls back to default.yaml when no explicit or profile proxy exists', async () => {
    const dir = createProxyConfigDir();
    writeProxyConfig(dir, 'default', 'server: http://default.example:8080\n');

    const service = new ProxyConfigService({}, path, nodeProxyConfigHost());

    expect(await service.resolve({ proxyConfigDir: dir })).toEqual({ server: 'http://default.example:8080' });
  });

  it('expands environment references in string fields', async () => {
    const dir = createProxyConfigDir();
    vi.stubEnv('PROXY_USER', 'alice');
    vi.stubEnv('PROXY_PASSWORD', 'secret');
    writeProxyConfig(
      dir,
      'default',
      'server: http://default.example:8080\nusername: ${PROXY_USER}\npassword: ${PROXY_PASSWORD}\n',
    );

    const service = new ProxyConfigService({ env: process.env }, path, nodeProxyConfigHost());

    expect(await service.resolve({ proxyConfigDir: dir })).toEqual({
      server: 'http://default.example:8080',
      username: 'alice',
      password: 'secret',
    });
  });

  it('fails when an environment reference is missing', async () => {
    const dir = createProxyConfigDir();
    writeProxyConfig(dir, 'default', 'server: http://default.example:8080\npassword: ${MISSING_PROXY_PASSWORD}\n');

    const service = new ProxyConfigService({}, path, nodeProxyConfigHost());

    await expect(service.resolve({ proxyConfigDir: dir })).rejects.toThrow(/MISSING_PROXY_PASSWORD/);
  });

  it('rejects unsafe profile names when resolving profile proxy configs', async () => {
    const service = new ProxyConfigService({}, path, nodeProxyConfigHost());

    await expect(service.resolve({ profileName: '../work', proxyConfigDir: createProxyConfigDir() })).rejects.toThrow(
      /Invalid proxy config name/,
    );
  });

  it('defaults proxy config directory beside the profiles directory', async () => {
    const profilesDir = path.join(tmpdir(), 'browse-tool-custom', 'profiles');
    const service = new ProxyConfigService({}, path, nodeProxyConfigHost());

    expect(service.getProxyConfigDir({ profilesDir })).toBe(path.join(tmpdir(), 'browse-tool-custom', 'proxy-config'));
  });
});
