import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { configScopeOf, isPortableConfigKey, mergePoConfigs, parsePoConfig } from '../src/services/configPolicy';
import {
  findPluginManifestPathAsync,
  loadPluginCatalogAsync,
  marketplaceSnapshotPath,
  marketplaceSnapshotEntries,
  pluginDirectoryForSource,
  readHostMarketplaceOrigin,
} from '../src/services/pluginCatalog';
import { testFs, ioContext } from './testFs';

const AGENT_PLUGIN_SCHEMA = 'https://agent-plugins.org/schemas/plugin-v1.json';
let root: string;

function write(relativePath: string, contents: string): string {
  const filePath = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, contents);
  return filePath;
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-plugin-catalog-')));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('pluginCatalog async API matches the workspace-independent reader', () => {
  it('finds manifests with the same precedence', async () => {
    const env = createNodePlatform().env(root);
    const pluginRoot = path.join(root, 'plugin');
    const missing = path.join(root, 'missing');
    expect(await findPluginManifestPathAsync(env, missing, BACKGROUND_CONTEXT, path)).toBe(
      await findPluginManifestPathAsync(testFs, missing, ioContext, path),
    );

    const codex = write('plugin/.codex-plugin/plugin.json', '{"name":"codex"}');
    write('plugin/plugin.json', '{"name":"unrelated"}');
    expect(await findPluginManifestPathAsync(testFs, pluginRoot, ioContext, path)).toBe(codex);
    expect(await findPluginManifestPathAsync(env, pluginRoot, BACKGROUND_CONTEXT, path)).toBe(codex);

    const rootManifest = write('plugin/plugin.json', JSON.stringify({ $schema: AGENT_PLUGIN_SCHEMA }));
    expect(await findPluginManifestPathAsync(testFs, pluginRoot, ioContext, path)).toBe(rootManifest);
    expect(await findPluginManifestPathAsync(env, pluginRoot, BACKGROUND_CONTEXT, path)).toBe(rootManifest);

    fs.rmSync(rootManifest);
    fs.symlinkSync(path.join(root, 'elsewhere.json'), rootManifest);
    expect(await findPluginManifestPathAsync(testFs, pluginRoot, ioContext, path)).toBeUndefined();
    expect(await findPluginManifestPathAsync(env, pluginRoot, BACKGROUND_CONTEXT, path)).toBeUndefined();
  });

  it('loads marketplaces, discovered roots, configured entries, and diagnostics identically', async () => {
    write(
      'repo/.agents/plugins/marketplace.json',
      JSON.stringify({
        name: 'market',
        plugins: [
          { name: 'local', source: './plugins/local' },
          { name: 'remote', source: { source: 'npm', package: '@scope/tool' } },
          { name: 'local', source: './plugins/duplicate' },
          { name: 'bad name!', source: './x' },
        ],
      }),
    );
    write('repo/plugins/local/.claude-plugin/plugin.json', '{"name":"local","description":"From manifest"}');
    write('roots/folder/alpha/.codex-plugin/plugin.json', '{"name":"alpha","version":"1.0.0"}');
    write('roots/folder/broken/.codex-plugin/plugin.json', '{not json');
    fs.mkdirSync(path.join(root, 'roots/empty'), { recursive: true });
    fs.symlinkSync(path.join(root, 'roots/folder/alpha'), path.join(root, 'roots/folder/linked'));
    write('configured/one/.cursor-plugin/plugin.json', '{"description":"Configured"}');
    const sources = [
      {
        filePath: path.join(root, 'config.yaml'),
        baseDirectory: root,
        value: {
          roots: ['roots/folder', 'roots/empty', 'roots/missing'],
          entries: { one: 'configured/one', git: { source: 'url', url: 'owner/repo', ref: 'main' } },
        },
      },
    ];
    const repo = path.join(root, 'repo');
    const home = path.join(root, 'home');

    const expected = await loadPluginCatalogAsync(path, testFs, sources, repo, home, ioContext, undefined, undefined);
    const actual = await loadPluginCatalogAsync(
      path,
      createNodePlatform().env(root),
      sources,
      repo,
      home,
      BACKGROUND_CONTEXT,
    );

    expect(Object.keys(expected.entries).sort()).toEqual(['alpha', 'git', 'local@market', 'one', 'remote@market']);
    expect(expected.diagnostics.length).toBeGreaterThan(0);
    expect(actual).toEqual(expected);
  });
});

describe('trusted marketplace snapshots', () => {
  const origin = 'https://plugins.example';
  const integrity = `sha512-${'A'.repeat(86)}==`;
  const npmSource = { source: 'npm', package: '@third/agent', version: '1.0.0', integrity };
  const snapshot = (plugins: unknown[], authority = origin) =>
    JSON.stringify({
      origin: authority,
      document: { version: 1, marketplace: { name: 'po', plugins } },
    });

  it('uses host config only and loads the same pinned entries in sync and async discovery', async () => {
    const home = path.join(root, 'home');
    const repo = path.join(root, 'repo');
    write('home/.po/config.yaml', `marketplace:\n  url: ${origin}\n`);
    write('repo/.po/config.yaml', 'marketplace:\n  url: https://untrusted.example\n');
    const file = marketplaceSnapshotPath(home, {}, origin, path);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      snapshot([{ name: 'agent', source: { ...npmSource, registry: 'https://ignored.example' } }]),
    );
    const nodeFs = createNodePlatform().env(root);
    expect(await readHostMarketplaceOrigin(nodeFs, home, {}, BACKGROUND_CONTEXT, path)).toBe(origin);
    const sync = await loadPluginCatalogAsync(path, testFs, [], repo, home, ioContext, undefined, undefined);
    const asyncCatalog = await loadPluginCatalogAsync(path, nodeFs, [], repo, home, BACKGROUND_CONTEXT);
    expect(asyncCatalog).toEqual(sync);
    expect(sync.diagnostics).toEqual([]);
    expect(sync.entries['agent@po']?.source).toEqual({
      type: 'npm',
      package: '@third/agent',
      version: '1.0.0',
      integrity,
      registry: `${origin}/registry`,
    });
    const oldPath = pluginDirectoryForSource({ type: 'npm', package: '@third/agent', version: '1.0.0' }, root, path);
    const pinnedPath = pluginDirectoryForSource(
      { type: 'npm', package: '@third/agent', version: '1.0.0', integrity },
      root,
      path,
    );
    expect(pinnedPath).not.toBe(oldPath);
  });

  it('does not overwrite locally discovered or explicitly configured entries', async () => {
    const home = path.join(root, 'home');
    write('home/.po/config.yaml', `marketplace:\n  url: ${origin}\n`);
    write(
      'home/.claude-plugin/marketplace.json',
      JSON.stringify({ name: 'po', plugins: [{ name: 'agent', source: './agent' }] }),
    );
    const file = marketplaceSnapshotPath(home, {}, origin, path);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, snapshot([{ name: 'agent', source: npmSource }]));
    const result = await loadPluginCatalogAsync(path, testFs, [], root, home, ioContext, undefined, undefined);
    expect(result.entries['agent@po']?.source).toEqual({ type: 'local', path: path.join(home, 'agent') });
  });

  it('makes marketplace.url host-only and requires an HTTPS origin', () => {
    const host = parsePoConfig(`marketplace:\n  url: ${origin}\n`, 'host.yaml');
    const empty = parsePoConfig('', 'repo.yaml');
    expect(mergePoConfigs(host, empty).marketplace?.url).toBe(origin);
    expect(() => mergePoConfigs(empty, host)).toThrow(/host-only/);
    expect(configScopeOf(['marketplace', 'url'])).toBe('host');
    expect(isPortableConfigKey(['marketplace', 'url'])).toBe(false);
    for (const url of ['http://plugins.example', `${origin}/path`, 'https://name:password@plugins.example']) {
      expect(() => parsePoConfig(JSON.stringify({ marketplace: { url } }), 'host.yaml')).toThrow(/HTTPS origin/);
    }
  });

  it('rejects wrong origins, unpinned sources and malformed pins atomically', () => {
    expect(() => marketplaceSnapshotEntries(snapshot([], 'https://other.example'), origin, path)).toThrow(/authority/);
    for (const source of [
      './local',
      { ...npmSource, integrity: undefined },
      { ...npmSource, version: 'latest' },
      { ...npmSource, integrity: 'bad' },
    ]) {
      expect(() =>
        marketplaceSnapshotEntries(
          snapshot([
            { name: 'ok', source: npmSource },
            { name: 'bad', source },
          ]),
          origin,
          path,
        ),
      ).toThrow();
    }
  });
});
