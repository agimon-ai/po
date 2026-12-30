import { existsSync, mkdtempSync, statSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { nodeProxyAuthExtensionHost } from '../../src/container/index';
import {
  createProxyAuthExtension,
  PROXY_AUTH_EXTENSION_PREFIX,
  removeProxyAuthExtension,
} from '../../src/utils/proxyAuthExtension';

const created: string[] = [];

const host = nodeProxyAuthExtensionHost();

const create = async (username = 'user', password = 'pa55word'): Promise<string> => {
  const dir = await createProxyAuthExtension(username, password, path, host);
  created.push(dir);
  return dir;
};

describe('createProxyAuthExtension', async () => {
  afterEach(async () => {
    await Promise.all(created.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
  });

  it('writes a loadable extension into a uniquely named directory', async () => {
    const dir = await create();

    expect(path.basename(dir).startsWith(PROXY_AUTH_EXTENSION_PREFIX)).toBe(true);
    expect(existsSync(path.join(dir, 'manifest.json'))).toBe(true);
    expect(existsSync(path.join(dir, 'background.js'))).toBe(true);
  });

  it('never reuses a directory across calls', async () => {
    expect(await create()).not.toBe(await create());
  });

  it('keeps the credential files readable only by this user', async () => {
    const dir = await create();

    // The background script embeds the proxy password in plaintext.
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(path.join(dir, 'background.js')).mode & 0o777).toBe(0o600);
    expect(statSync(path.join(dir, 'manifest.json')).mode & 0o777).toBe(0o600);
  });
});

describe('removeProxyAuthExtension', async () => {
  it('removes a directory it created', async () => {
    const dir = await createProxyAuthExtension('user', 'secret', path, host);

    await removeProxyAuthExtension(dir, path, host);

    expect(existsSync(dir)).toBe(false);
  });

  it('refuses to remove a directory it did not create', async () => {
    const foreign = mkdtempSync(path.join(os.tmpdir(), 'not-a-proxy-auth-dir-'));

    try {
      await removeProxyAuthExtension(foreign, path, host);
      expect(existsSync(foreign)).toBe(true);
    } finally {
      await fs.rm(foreign, { recursive: true, force: true });
    }
  });

  it('tolerates being called with nothing', async () => {
    expect(() => removeProxyAuthExtension(undefined, path, host)).not.toThrow();
  });
});
