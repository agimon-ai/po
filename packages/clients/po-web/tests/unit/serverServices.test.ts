import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { parseServeOptions } from '../../src/services/serveOptions';
import { contentTypeFor, resolveAssetPath } from '../../src/services/staticAssets';

describe('parseServeOptions', () => {
  beforeEach(() => {
    vi.stubEnv('PO_WEB_CLOUD_KEY', undefined);
  });
  afterEach(() => vi.unstubAllEnvs());
  it('defaults to a loopback presentation server and the local headless endpoint', () => {
    expect(parseServeOptions([])).toEqual({
      port: 7533,
      host: '127.0.0.1',
      assetsDir: undefined,
      headlessUrl: undefined,
      headlessToken: undefined,
      headlessPort: 7534,
      help: false,
      version: false,
    });
  });

  it('reads presentation and headless endpoint overrides', () => {
    expect(
      parseServeOptions([
        '--port',
        '9000',
        '--host',
        '0.0.0.0',
        '--assets',
        '/srv/web',
        '--headless-url',
        'http://127.0.0.1:7440',
        '--headless-token',
        'secret',
      ]),
    ).toMatchObject({
      port: 9000,
      host: '0.0.0.0',
      assetsDir: '/srv/web',
      headlessUrl: 'http://127.0.0.1:7440',
      headlessToken: 'secret',
    });
  });

  it('rejects malformed input rather than guessing', () => {
    expect(() => parseServeOptions(['--port', 'http'])).toThrow(/expects a port number/);
    expect(() => parseServeOptions(['--port', '70000'])).toThrow(/expects a port number/);
    expect(() => parseServeOptions(['--headless-url', '--port'])).toThrow(/needs a value/);
    expect(() => parseServeOptions(['--nonsense'])).toThrow(/Unknown option/);
  });
});

describe('static assets', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-web-assets-'));
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  it('maps a request onto a file inside the root', () => {
    expect(resolveAssetPath(root, '/assets/app.js', path, path.posix)).toBe(path.join(root, 'assets', 'app.js'));
  });

  it('keeps a traversal attempt inside the root', () => {
    // Normalising at the posix root is what neutralises the escape: the result
    // is a path that simply does not exist, never one outside the bundle.
    for (const attempt of ['/../../etc/passwd', '/%2e%2e/%2e%2e/etc/passwd', '/assets/../../../etc/passwd']) {
      const resolved = resolveAssetPath(root, attempt, path, path.posix);
      expect(resolved).toBeDefined();
      expect(resolved?.startsWith(`${root}${path.sep}`)).toBe(true);
    }
  });

  it('resolves URL segments inside Windows drive and share roots', () => {
    for (const directory of ['C:\\web', '\\\\server\\share\\web']) {
      expect(resolveAssetPath(directory, '/assets/../app.js', path.win32, path.posix)).toBe(
        path.win32.join(directory, 'app.js'),
      );
      expect(resolveAssetPath(directory, '/..%5cweb-other%5csecret', path.win32, path.posix)).toBeUndefined();
    }
  });

  it('refuses input it cannot safely interpret', () => {
    expect(resolveAssetPath(root, '/%ZZ', path, path.posix)).toBeUndefined();
    expect(resolveAssetPath(root, '/a\0b', path, path.posix)).toBeUndefined();
  });

  it('labels the types a bundle actually ships', () => {
    expect(contentTypeFor('/x/index.html', path)).toBe('text/html; charset=utf-8');
    expect(contentTypeFor('/x/app.JS', path)).toBe('text/javascript; charset=utf-8');
    expect(contentTypeFor('/x/po-feature.webp', path)).toBe('image/webp');
    expect(contentTypeFor('/x/font.woff2', path)).toBe('font/woff2');
    expect(contentTypeFor('/x/runtime.wasm', path)).toBe('application/wasm');
    expect(contentTypeFor('/x/thing.bin', path)).toBe('application/octet-stream');
  });
});
