import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, test, vi } from 'vitest';

import { loadConfig } from '../config.js';
import { configureBridgeLogger, flushBridgeLogs, shutdownBridgeLogs } from '../debug.js';
import type { ConfigFileSystem } from '../fs.js';
import {
  bridgeArgs,
  bridgeHome,
  prepareHome,
  readCatalogCache,
  removeSessionArtifacts,
  writeCatalogCache,
} from '../home.js';
import { createNodeBridgeFileSystem } from '../src/bin/fsHost.js';

const fs = createNodeBridgeFileSystem();
const dirs: string[] = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'agb-home-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('bridge home', () => {
  test('installs the read_file-only agent that the arguments select', () => {
    const home = temp();
    prepareHome(fs, home, {}, temp());
    const agent = readFileSync(join(home, 'config/plugins/pi-bridge/agents/pi-bridge.md'), 'utf8');
    expect(agent).toContain('tools:\n  - read_file\n');
    expect(agent).toContain('excludeDefaultComponents: true');
    expect(JSON.parse(readFileSync(join(home, 'config/plugins/pi-bridge/plugin.json'), 'utf8'))).toEqual({
      name: 'pi-bridge',
    });
    expect(bridgeArgs(home)).toEqual([
      'acp',
      '--gemini-dir',
      home,
      '--app-data-dir',
      'agy',
      '--agent',
      'pi-bridge',
      '--process-per-session',
      '--include-default-customizations=false',
    ]);
  });

  test('selects a tool-free agent for isolated summaries', () => {
    const home = temp();
    prepareHome(fs, home, {}, temp());
    const agent = readFileSync(join(home, 'config/plugins/pi-bridge/agents/pi-summary.md'), 'utf8');
    expect(agent).toContain('tools: []');
    expect(agent).toContain('excludeDefaultComponents: true');
    expect(bridgeArgs(home, true)).toContain('pi-summary');
  });

  test('copies a file-stored sign-in privately and keeps a newer refreshed copy', () => {
    const home = temp();
    const user = temp();
    const source = join(user, '.gemini/antigravity-cli/antigravity-oauth-token');
    mkdirSync(join(source, '..'), { recursive: true });
    writeFileSync(source, 'old');
    prepareHome(fs, home, {}, user);
    const target = join(home, 'agy/antigravity-oauth-token');
    expect(readFileSync(target, 'utf8')).toBe('old');
    expect(statSync(target).mode & 0o777).toBe(0o600);

    writeFileSync(target, 'refreshed');
    utimesSync(source, new Date(0), new Date(0));
    prepareHome(fs, home, {}, user);
    expect(readFileSync(target, 'utf8')).toBe('refreshed');
  });

  test('removes only the finished session, and refuses ids that leave the home', () => {
    const home = temp();
    for (const path of [
      'agy/conversations/s1.db',
      'agy/conversations/s2.db',
      'agy/brain/s1/x.png',
      'agy/annotations/s1.pbtxt',
    ]) {
      mkdirSync(join(home, path, '..'), { recursive: true });
      writeFileSync(join(home, path), '');
    }
    removeSessionArtifacts(fs, home, '../agy');
    expect(existsSync(join(home, 'agy/conversations/s1.db'))).toBe(true);
    removeSessionArtifacts(fs, home, 's1');
    expect(existsSync(join(home, 'agy/conversations/s1.db'))).toBe(false);
    expect(existsSync(join(home, 'agy/brain/s1'))).toBe(false);
    expect(existsSync(join(home, 'agy/annotations/s1.pbtxt'))).toBe(false);
    expect(existsSync(join(home, 'agy/conversations/s2.db'))).toBe(true);
  });

  test('round-trips a normalized model catalog with 0o600 permissions and strips extra fields', () => {
    const home = temp();
    writeCatalogCache(fs, home, [
      { value: 'default', name: 'Ignored default' },
      { value: '  model-a  ', name: '  Model A  ', description: 'extra' } as never,
      { value: 'model-a', name: 'Duplicate A' },
      { value: 'model-b', name: '   ' },
      { value: '   ', name: 'Blank' },
    ]);

    const target = join(home, 'catalog-v1.json');
    expect(statSync(target).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual({
      version: 1,
      models: [{ value: 'model-a', name: 'Model A' }, { value: 'model-b' }],
    });
    expect(readCatalogCache(fs, home)).toEqual([{ value: 'model-a', name: 'Model A' }, { value: 'model-b' }]);
  });

  test('returns undefined on missing, empty, corrupt, unsupported-version, or symlinked catalog cache', () => {
    const home = temp();
    expect(readCatalogCache(fs, home)).toBeUndefined();

    const target = join(home, 'catalog-v1.json');
    writeFileSync(target, '');
    expect(readCatalogCache(fs, home)).toBeUndefined();

    writeFileSync(target, '{not valid json');
    expect(readCatalogCache(fs, home)).toBeUndefined();

    writeFileSync(target, JSON.stringify({ version: 2, models: [{ value: 'model-a' }] }));
    expect(readCatalogCache(fs, home)).toBeUndefined();

    writeFileSync(target, JSON.stringify({ version: 1, models: [{ value: 'default' }] }));
    expect(readCatalogCache(fs, home)).toBeUndefined();

    const outside = join(temp(), 'outside.json');
    writeFileSync(outside, JSON.stringify({ version: 1, models: [{ value: 'model-a' }] }));
    rmSync(target);
    symlinkSync(outside, target);
    expect(readCatalogCache(fs, home)).toBeUndefined();
  });

  test('replaces snapshots without unioning and preserves an existing cache on empty writes', () => {
    const home = temp();
    writeCatalogCache(fs, home, [{ value: 'model-a', name: 'Model A' }, { value: 'model-b' }]);
    writeCatalogCache(fs, home, [{ value: 'model-c', name: 'Model C' }]);
    expect(readCatalogCache(fs, home)).toEqual([{ value: 'model-c', name: 'Model C' }]);

    writeCatalogCache(fs, home, []);
    writeCatalogCache(fs, home, [{ value: 'default' }]);
    expect(readCatalogCache(fs, home)).toEqual([{ value: 'model-c', name: 'Model C' }]);
  });

  test('treats cache write failures as nonfatal and leaves no temp file behind', () => {
    const home = temp();
    mkdirSync(join(home, 'catalog-v1.json'));
    expect(() => writeCatalogCache(fs, home, [{ value: 'model-a' }])).not.toThrow();
    expect(readdirSync(home)).toEqual(['catalog-v1.json']);
  });

  test('loads config and computes bridgeHome purely through injected filesystem, path, and homedir', async () => {
    let currentHome = 'C:\\Users\\alice';
    const files = new Map<string, string>([
      [
        'C:\\Users\\alice\\.pi\\agent\\antigravity-bridge.json',
        JSON.stringify({ command: 'global-agy', cancelTimeoutMs: 1000 }),
      ],
      ['C:\\work\\repo\\.pi\\antigravity-bridge.json', JSON.stringify({ cancelTimeoutMs: 2500, authMethod: 'oauth' })],
    ]);
    const fakeFs: ConfigFileSystem = {
      existsSync: (path) => files.has(path),
      readFileSync: (path) => files.get(path)!,
      join: (...parts) => parts.join('\\'),
      homedir: () => currentHome,
    };

    expect(bridgeHome(fakeFs)).toBe('C:\\Users\\alice\\.pi\\agent\\antigravity-bridge');
    expect(loadConfig(fakeFs, 'C:\\work\\repo')).toEqual({
      command: 'global-agy',
      cancelTimeoutMs: 2500,
      authMethod: 'oauth',
    });

    currentHome = 'C:\\Users\\bob';
    expect(bridgeHome(fakeFs)).toBe('C:\\Users\\bob\\.pi\\agent\\antigravity-bridge');
    expect(loadConfig(fakeFs, undefined)).toEqual({});

    const errorSpy = vi.fn();
    const debugSpy = vi.fn();
    configureBridgeLogger(
      {},
      async () =>
        ({
          backend: 'otlp',
          logger: { trace: vi.fn(), debug: debugSpy, info: vi.fn(), warn: vi.fn(), error: errorSpy },
          flush: async () => {},
          shutdown: async () => {},
        }) as never,
    );
    try {
      files.set('C:\\Users\\bob\\.pi\\agent\\antigravity-bridge.json', '[1,2,3]');
      expect(loadConfig(fakeFs, undefined)).toEqual({});
      await flushBridgeLogs();
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(debugSpy).not.toHaveBeenCalled();
    } finally {
      await shutdownBridgeLogs();
    }
  });
});
