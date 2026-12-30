import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { domainCompletionItems, domainCompletionPrefix } from '../src/exports/domains';
import { loadDomainsAsync } from '../src/services/domains';
import { listDomainNamesAsync } from '../src/services/domains';
import { resolvePluginEntriesAsync } from '../src/services/domains';
import { resolveSharedSkillsAsync } from '../src/services/domains';
import { resolvePluginDirectoriesAsync } from '../src/services/domains';
import { findPluginManifestPathAsync } from '../src/services/pluginCatalog';
import { testFs, ioContext } from './testFs';

const AGENT_PLUGIN_SCHEMA = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json';

describe('domain configuration', () => {
  let root: string;
  /** Isolated home, so a developer's own plugin marketplaces never reach these tests. */
  let home: string;
  let globalPo: string;

  function writeRepoDomains(contents: string): void {
    fs.mkdirSync(path.join(root, '.po'), { recursive: true });
    fs.writeFileSync(path.join(root, '.po', 'domains.yaml'), contents);
  }

  function writeGlobalDomains(contents: string): void {
    fs.mkdirSync(globalPo, { recursive: true });
    fs.writeFileSync(path.join(globalPo, 'domains.yaml'), contents);
  }

  function writeMarketplace(
    marketplaceRoot: string,
    contents: Record<string, unknown>,
    layout = '.agents/plugins/marketplace.json',
  ): string {
    const filePath = path.join(marketplaceRoot, layout);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(contents));
    return filePath;
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-domains-'));
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'po-domains-home-'));
    globalPo = path.join(home, '.po');
    fs.mkdirSync(path.join(root, 'plugins', 'one'), { recursive: true });
    fs.mkdirSync(path.join(root, 'plugins', 'two'), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('treats a workspace with no domains config as empty', async () => {
    expect(await loadDomainsAsync(testFs, root, ioContext, home, undefined, undefined, path)).toEqual({
      plugins: { roots: [], marketplaces: [], entries: {}, diagnostics: [] },
      domains: {},
      aliases: {},
    });
    expect(await listDomainNamesAsync(testFs, root, ioContext, home, undefined, path)).toEqual([]);
  });

  it('loads multiple defaults and lets the repository replace global defaults', async () => {
    writeGlobalDomains(
      'plugins: { roots: [], entries: {} }\ndefaultDomains: [shared]\ndomains:\n  shared:\n    description: Shared\n    plugins: []\naliases: {}\n',
    );
    expect((await loadDomainsAsync(testFs, root, ioContext, home, undefined, undefined, path)).defaultDomains).toEqual([
      'shared',
    ]);

    writeRepoDomains(
      'plugins: { roots: [], entries: {} }\ndefaultDomains: [development, quality]\ndomains:\n  development:\n    description: Development\n    plugins: []\n  qa:\n    description: Quality\n    plugins: []\naliases:\n  quality: [qa]\n',
    );

    expect((await loadDomainsAsync(testFs, root, ioContext, home, undefined, undefined, path)).defaultDomains).toEqual([
      'development',
      'quality',
    ]);
  });

  it('allows an explicitly empty default domain list', async () => {
    writeRepoDomains('plugins: { roots: [], entries: {} }\ndefaultDomains: []\ndomains: {}\naliases: {}\n');
    expect((await loadDomainsAsync(testFs, root, ioContext, home, undefined, undefined, path)).defaultDomains).toEqual(
      [],
    );
  });

  it.each([
    ['non-array', 'defaultDomains: default\ndomains: {}\n', 'must be an array'],
    ['blank', 'defaultDomains: [" "]\ndomains: {}\n', 'must be a non-empty string'],
    [
      'unknown',
      'defaultDomains: [missing]\ndomains:\n  default:\n    plugins: []\n',
      'Unknown default domain "missing"',
    ],
  ])('rejects %s configured default domains', async (_name, contents, message) => {
    writeRepoDomains(contents);
    await expect(loadDomainsAsync(testFs, root, ioContext, home, undefined, undefined, path)).rejects.toThrow(message);
  });

  it('expands aliases and preserves plugin subset metadata', async () => {
    writeRepoDomains(
      `plugins:
  entries:
    one: plugins/one
    two:
      path: plugins/two
domains:
  development:
    description: TypeScript development
    plugins:
      - name: one
        skills: [typescript]
        agents: [reviewer]
        hooks: false
        mcp: true
  qa:
    description: Quality assurance
    plugins: [two]
    sharedSkills: false
aliases:
  default: [development, qa]
`,
    );

    expect(await listDomainNamesAsync(testFs, root, ioContext, home, undefined, path)).toEqual([
      'default',
      'development',
      'qa',
    ]);
    expect(
      await resolvePluginEntriesAsync(testFs, root, ['default'], [], ioContext, home, undefined, undefined, path),
    ).toEqual([
      {
        name: 'one',
        directory: path.join(root, 'plugins', 'one'),
        domain: 'development',
        source: { type: 'local', path: path.join(root, 'plugins', 'one') },
        skills: ['typescript'],
        agents: ['reviewer'],
        hooks: false,
        mcp: true,
      },
      {
        name: 'two',
        directory: path.join(root, 'plugins', 'two'),
        domain: 'qa',
        source: { type: 'local', path: path.join(root, 'plugins', 'two') },
      },
    ]);
    expect(await resolveSharedSkillsAsync(testFs, root, ['qa'], ioContext, home, undefined, path, undefined)).toBe(
      false,
    );
    expect(
      await resolveSharedSkillsAsync(testFs, root, ['development', 'qa'], ioContext, home, undefined, path, undefined),
    ).toBe(true);
    expect(await resolveSharedSkillsAsync(testFs, root, [], ioContext, home, undefined, path, undefined)).toBe(true);
  });

  it('loads standalone plugins in every session and skips disabled ones everywhere', async () => {
    fs.mkdirSync(path.join(root, 'plugins', 'three'), { recursive: true });
    writeGlobalDomains('plugins:\n  disabled: [two]\n');
    writeRepoDomains(
      `plugins:
  entries:
    one: plugins/one
    two: plugins/two
    three: plugins/three
  standalone: [three, two, gone]
domains:
  development:
    plugins: [one, two]
`,
    );

    const manifest = await loadDomainsAsync(testFs, root, ioContext, home, undefined, undefined, path);
    expect(manifest.standalone).toEqual(['three', 'two', 'gone']);
    expect(manifest.disabled).toEqual(['two']);
    expect(
      (
        await resolvePluginEntriesAsync(testFs, root, ['development'], [], ioContext, home, undefined, undefined, path)
      ).map((entry) => [entry.name, entry.domain]),
    ).toEqual([
      ['one', 'development'],
      ['three', undefined],
    ]);
    expect(
      (await resolvePluginEntriesAsync(testFs, root, [], [], ioContext, home, undefined, undefined, path)).map(
        (entry) => entry.name,
      ),
    ).toEqual(['three']);
  });

  it('rejects a standalone list that is not an array of names', async () => {
    writeRepoDomains('plugins:\n  standalone: three\n');
    await expect(loadDomainsAsync(testFs, root, ioContext, home, undefined, undefined, path)).rejects.toThrow(
      'plugins.standalone',
    );
  });

  it('resolves a named plugin path anywhere under the repository', async () => {
    fs.mkdirSync(path.join(root, 'tools', 'bespoke'), { recursive: true });
    writeRepoDomains(
      'plugins:\n  entries:\n    bespoke: tools/bespoke\ndomains:\n  custom:\n    plugins: [bespoke]\naliases: {}\n',
    );
    expect(await resolvePluginDirectoriesAsync(testFs, root, ['custom'], [], ioContext, home, path)).toEqual([
      path.join(root, 'tools', 'bespoke'),
    ]);
  });

  it('resolves a global entry against the global config directory', async () => {
    fs.mkdirSync(path.join(globalPo, 'plugins', 'shared'), { recursive: true });
    writeGlobalDomains(
      'plugins:\n  entries:\n    shared: plugins/shared\ndomains:\n  shared:\n    plugins: [shared]\naliases: {}\n',
    );
    expect(await resolvePluginDirectoriesAsync(testFs, root, ['shared'], [], ioContext, home, path)).toEqual([
      path.join(globalPo, 'plugins', 'shared'),
    ]);
  });

  it('lets repository domains and entries replace global names while inheriting the rest', async () => {
    fs.mkdirSync(path.join(globalPo, 'plugins', 'shared'), { recursive: true });
    writeGlobalDomains(
      'plugins:\n  entries:\n    shared: plugins/shared\ndomains:\n  shared:\n    plugins: [shared]\n  default:\n    plugins: [shared]\naliases:\n  everything: [shared, default]\n',
    );
    writeRepoDomains(
      'plugins:\n  entries:\n    repository: plugins/one\ndomains:\n  default:\n    plugins: [repository]\naliases: {}\n',
    );

    expect(await listDomainNamesAsync(testFs, root, ioContext, home, undefined, path)).toEqual([
      'default',
      'everything',
      'shared',
    ]);
    expect(await resolvePluginDirectoriesAsync(testFs, root, ['everything'], [], ioContext, home, path)).toEqual([
      path.join(globalPo, 'plugins', 'shared'),
      path.join(root, 'plugins', 'one'),
    ]);
  });

  it('merges home and repository plugin roots while preserving domains from both layers', async () => {
    const homePlugin = path.join(globalPo, 'home-plugins', 'shared-directory');
    const repoPlugin = path.join(root, 'repo-plugins', 'local-directory');
    fs.mkdirSync(path.join(homePlugin, '.codex-plugin'), { recursive: true });
    fs.mkdirSync(path.join(repoPlugin, '.codex-plugin'), { recursive: true });
    fs.writeFileSync(path.join(homePlugin, '.codex-plugin', 'plugin.json'), '{"name":"home-tool"}');
    fs.writeFileSync(path.join(repoPlugin, '.codex-plugin', 'plugin.json'), '{"name":"repo-tool"}');
    writeGlobalDomains(
      'plugins:\n  roots: [home-plugins]\ndomains:\n  shared:\n    plugins: [home-tool]\naliases: {}\n',
    );
    writeRepoDomains(
      'plugins:\n  roots: [repo-plugins]\ndomains:\n  default:\n    plugins: [repo-tool]\naliases: {}\n',
    );

    const manifest = await loadDomainsAsync(testFs, root, ioContext, home, undefined, undefined, path);
    expect(manifest.plugins.roots).toEqual([path.join(globalPo, 'home-plugins'), path.join(root, 'repo-plugins')]);
    expect(await listDomainNamesAsync(testFs, root, ioContext, home, undefined, path)).toEqual(['default', 'shared']);
    expect(await resolvePluginDirectoriesAsync(testFs, root, ['shared', 'default'], [], ioContext, home, path)).toEqual(
      [homePlugin, repoPlugin],
    );
  });

  it('deduplicates domain and explicit plugin directories', async () => {
    const explicit = path.join(root, 'plugins', 'explicit');
    fs.mkdirSync(explicit);
    writeRepoDomains(
      'plugins:\n  entries:\n    one: plugins/one\n    two: plugins/two\ndomains:\n  default:\n    plugins: [one, two]\n  overlap:\n    plugins: [two]\naliases: {}\n',
    );
    expect(
      await resolvePluginDirectoriesAsync(
        testFs,
        root,
        ['default', 'overlap'],
        [explicit, explicit],
        ioContext,
        home,
        path,
      ),
    ).toEqual([path.join(root, 'plugins', 'one'), path.join(root, 'plugins', 'two'), explicit]);
  });

  it('validates requested domains, named references, and local paths', async () => {
    writeRepoDomains(
      'plugins:\n  entries:\n    broken: plugins/missing\ndomains:\n  broken:\n    plugins: [broken]\n  legacy:\n    plugins: [plugins/one]\naliases: {}\n',
    );
    await expect(resolvePluginDirectoriesAsync(testFs, root, ['missing'], [], ioContext, home, path)).rejects.toThrow(
      'Unknown domain: missing',
    );
    await expect(
      resolvePluginEntriesAsync(
        testFs,
        root,
        [],
        [path.join(root, 'missing')],
        ioContext,
        home,
        undefined,
        undefined,
        path,
      ),
    ).rejects.toThrow('Plugin directory does not exist');
    await expect(
      resolvePluginEntriesAsync(testFs, root, ['broken'], [], ioContext, home, undefined, undefined, path),
    ).rejects.toThrow('Plugin directory does not exist');
    await expect(
      resolvePluginEntriesAsync(testFs, root, ['legacy'], [], ioContext, home, undefined, undefined, path),
    ).rejects.toThrow('Unknown plugin "plugins/one"');
  });

  it('discovers personal and repository Codex marketplaces with first-marketplace precedence', async () => {
    const personalPlugin = path.join(home, 'personal-plugin');
    fs.mkdirSync(personalPlugin);
    writeMarketplace(home, {
      name: 'shared',
      plugins: [{ name: 'tool', source: './personal-plugin', description: 'Personal tool' }],
    });
    writeMarketplace(root, {
      name: 'shared',
      plugins: [{ name: 'tool', source: './plugins/one', description: 'Repository tool' }],
    });
    writeRepoDomains('domains:\n  default:\n    plugins: [tool@shared]\naliases: {}\n');

    const manifest = await loadDomainsAsync(testFs, root, ioContext, home, undefined, undefined, path);
    expect(manifest.plugins.marketplaces).toEqual([
      path.join(home, '.agents', 'plugins', 'marketplace.json'),
      path.join(root, '.agents', 'plugins', 'marketplace.json'),
    ]);
    expect(manifest.plugins.entries['tool@shared']).toMatchObject({
      source: { type: 'local', path: personalPlugin },
      marketplace: 'shared',
      description: 'Personal tool',
    });
    expect(await resolvePluginDirectoriesAsync(testFs, root, ['default'], [], ioContext, home, path)).toEqual([
      personalPlugin,
    ]);
  });

  it('discovers configured marketplace roots and lets explicit entries override catalog IDs', async () => {
    const marketplaceRoot = path.join(root, 'vendor');
    fs.mkdirSync(path.join(marketplaceRoot, 'plugin'), { recursive: true });
    writeMarketplace(marketplaceRoot, {
      name: 'vendor',
      plugins: [{ name: 'tool', source: './plugin' }],
    });
    writeRepoDomains(
      `plugins:
  roots: [vendor]
  entries:
    tool@vendor: plugins/two
domains:
  default:
    plugins: [tool@vendor]
aliases: {}
`,
    );

    const manifest = await loadDomainsAsync(testFs, root, ioContext, home, undefined, undefined, path);
    expect(manifest.plugins.roots).toEqual([marketplaceRoot]);
    expect(manifest.plugins.entries['tool@vendor'].source).toEqual({
      type: 'local',
      path: path.join(root, 'plugins', 'two'),
    });
  });

  it('normalizes Codex git and npm sources into persistent cache entries', async () => {
    writeRepoDomains(
      `plugins:
  entries:
    remote:
      source: url
      url: owner/repository
      path: plugins/remote
      ref: main
      sha: abc123
    package:
      source: npm
      package: '@scope/po-plugin'
      version: 1.2.3
domains:
  default:
    plugins: [remote, package]
aliases: {}
`,
    );

    const manifest = await loadDomainsAsync(testFs, root, ioContext, home, undefined, undefined, path);
    expect(manifest.plugins.entries.remote?.source).toEqual({
      type: 'git',
      url: 'https://github.com/owner/repository.git',
      path: 'plugins/remote',
      ref: 'main',
      sha: 'abc123',
    });
    expect(manifest.plugins.entries.package?.source).toEqual({
      type: 'npm',
      package: '@scope/po-plugin',
      version: '1.2.3',
    });
    const resolved = await resolvePluginEntriesAsync(
      testFs,
      root,
      ['default'],
      [],
      ioContext,
      home,
      undefined,
      undefined,
      path,
    );
    expect(resolved).toHaveLength(2);
    expect(resolved.every((entry) => entry.directory.startsWith(path.join(globalPo, 'plugin-cache')))).toBe(true);
    expect(resolved[0]?.directory).not.toBe(resolved[1]?.directory);
  });

  it('accepts canonical local, nested, and git-subdir entry source forms', async () => {
    writeRepoDomains(
      `plugins:
  entries:
    local:
      source: local
      path: plugins/one
      description: Local plugin
    nested:
      source:
        source: local
        path: plugins/two
    subdirectory:
      source: git-subdir
      url: https://example.com/plugins.git
      path: packages/tool
domains:
  default:
    plugins: [local, nested, subdirectory]
aliases: {}
`,
    );

    const catalog = (await loadDomainsAsync(testFs, root, ioContext, home, undefined, undefined, path)).plugins;
    expect(catalog.entries.local).toMatchObject({
      source: { type: 'local', path: path.join(root, 'plugins', 'one') },
      description: 'Local plugin',
    });
    expect(catalog.entries.nested?.source).toEqual({ type: 'local', path: path.join(root, 'plugins', 'two') });
    expect(catalog.entries.subdirectory?.source).toEqual({
      type: 'git',
      url: 'https://example.com/plugins.git',
      path: 'packages/tool',
    });
  });

  it('keeps relative Git URLs inside the declaring configuration root', async () => {
    writeRepoDomains(
      `plugins:
  entries:
    remote:
      source: url
      url: ./remotes/plugin.git
domains:
  default:
    plugins: [remote]
`,
    );
    expect(
      (await loadDomainsAsync(testFs, root, ioContext, home, undefined, undefined, path)).plugins.entries.remote
        ?.source,
    ).toEqual({
      type: 'git',
      url: path.join(root, 'remotes', 'plugin.git'),
    });

    writeRepoDomains(
      `plugins:
  entries:
    escaped:
      source: url
      url: ./../plugin.git
domains: {}
`,
    );
    await expect(loadDomainsAsync(testFs, root, ioContext, home, undefined, undefined, path)).rejects.toThrow(
      'must stay within its declaring root',
    );
  });

  it('uses the first supported marketplace layout and reports configured roots without one', async () => {
    writeMarketplace(root, { name: 'agents', plugins: [{ name: 'tool', source: './plugins/one' }] });
    writeMarketplace(
      root,
      { name: 'claude', plugins: [{ name: 'ignored', source: './plugins/two' }] },
      '.claude-plugin/marketplace.json',
    );
    writeRepoDomains('plugins:\n  roots: [missing-marketplace]\ndomains: {}\naliases: {}\n');

    const catalog = (await loadDomainsAsync(testFs, root, ioContext, home, undefined, undefined, path)).plugins;
    expect(catalog.marketplaces).toEqual([path.join(root, '.agents', 'plugins', 'marketplace.json')]);
    expect(catalog.entries['tool@agents']).toBeDefined();
    expect(catalog.entries['ignored@claude']).toBeUndefined();
    expect(catalog.diagnostics).toContain(
      `Plugin root contains neither a supported marketplace nor discoverable plugins: ${path.join(root, 'missing-marketplace')}`,
    );
  });

  it('discovers every direct-child plugin from a configured folder root', async () => {
    const pluginFolder = path.join(root, 'plugin-folder');
    const alpha = path.join(pluginFolder, 'alpha-directory');
    const beta = path.join(pluginFolder, 'beta-directory');
    const nested = path.join(pluginFolder, 'group', 'nested');
    fs.mkdirSync(path.join(alpha, '.codex-plugin'), { recursive: true });
    fs.mkdirSync(path.join(beta, '.claude-plugin'), { recursive: true });
    fs.mkdirSync(path.join(nested, '.codex-plugin'), { recursive: true });
    fs.writeFileSync(path.join(alpha, '.codex-plugin', 'plugin.json'), '{"name":"alpha"}');
    fs.writeFileSync(path.join(beta, '.claude-plugin', 'plugin.json'), '{"name":"beta"}');
    fs.writeFileSync(path.join(nested, '.codex-plugin', 'plugin.json'), '{"name":"nested"}');
    writeRepoDomains(
      'plugins:\n  roots: [plugin-folder]\ndomains:\n  default:\n    plugins: [alpha, beta]\naliases: {}\n',
    );

    const manifest = await loadDomainsAsync(testFs, root, ioContext, home, undefined, undefined, path);
    expect(Object.keys(manifest.plugins.entries)).toEqual(['alpha', 'beta']);
    expect(await resolvePluginDirectoriesAsync(testFs, root, ['default'], [], ioContext, home, path)).toEqual([
      alpha,
      beta,
    ]);
  });

  it('accepts a configured root that is itself one plugin and falls back to its directory name', async () => {
    const pluginRoot = path.join(root, 'standalone-tool');
    fs.mkdirSync(path.join(pluginRoot, '.codex-plugin'), { recursive: true });
    fs.writeFileSync(path.join(pluginRoot, '.codex-plugin', 'plugin.json'), '{}');
    writeRepoDomains(
      'plugins:\n  roots: [standalone-tool]\ndomains:\n  default:\n    plugins: [standalone-tool]\naliases: {}\n',
    );

    expect(await resolvePluginDirectoriesAsync(testFs, root, ['default'], [], ioContext, home, path)).toEqual([
      pluginRoot,
    ]);
  });

  it('uses Agent Plugin and legacy manifest precedence', async () => {
    const pluginRoot = path.join(root, 'plugins', 'one');
    const rootManifest = path.join(pluginRoot, 'plugin.json');
    const codexManifest = path.join(pluginRoot, '.codex-plugin', 'plugin.json');
    const claudeManifest = path.join(pluginRoot, '.claude-plugin', 'plugin.json');
    fs.mkdirSync(path.dirname(codexManifest), { recursive: true });
    fs.mkdirSync(path.dirname(claudeManifest), { recursive: true });
    fs.writeFileSync(codexManifest, '{"name":"codex"}');
    fs.writeFileSync(claudeManifest, '{"name":"claude"}');
    fs.writeFileSync(rootManifest, '{"name":"unrelated-package"}');
    expect(await findPluginManifestPathAsync(testFs, pluginRoot, ioContext, path)).toBe(codexManifest);

    fs.writeFileSync(rootManifest, JSON.stringify({ $schema: AGENT_PLUGIN_SCHEMA, name: 'portable' }));
    expect(await findPluginManifestPathAsync(testFs, pluginRoot, ioContext, path)).toBe(rootManifest);
    writeRepoDomains(
      'plugins:\n  entries:\n    portable: plugins/one\ndomains:\n  default:\n    plugins: [portable]\n',
    );
    const [resolved] = await resolvePluginEntriesAsync(
      testFs,
      root,
      ['default'],
      [],
      ioContext,
      home,
      undefined,
      undefined,
      path,
    );
    expect(resolved?.skillDiscovery).toBe('direct-children');
    expect(resolved?.manifest).toMatchObject({ path: rootManifest, agentPluginSchema: AGENT_PLUGIN_SCHEMA });
  });

  it('keeps invalid automatic marketplace entries as diagnostics instead of failing config loading', async () => {
    writeMarketplace(root, {
      name: 'repository',
      plugins: [
        { name: 'valid', source: './plugins/one' },
        { name: 'invalid', source: './plugins/../outside' },
      ],
    });
    writeRepoDomains('domains: {}\naliases: {}\n');

    const catalog = (await loadDomainsAsync(testFs, root, ioContext, home, undefined, undefined, path)).plugins;
    expect(catalog.entries['valid@repository']).toBeDefined();
    expect(catalog.entries['invalid@repository']).toBeUndefined();
    expect(catalog.diagnostics.join('\n')).toContain('must stay within the marketplace root');
  });

  it('validates plugin catalog and named selection shapes', async () => {
    writeRepoDomains('plugins:\n  roots: vendor\ndomains: {}\n');
    await expect(loadDomainsAsync(testFs, root, ioContext, home, undefined, undefined, path)).rejects.toThrow(
      'plugins.roots',
    );

    writeRepoDomains('plugins: {}\ndomains:\n  bad:\n    plugins:\n      - dir: plugins/one\n');
    await expect(loadDomainsAsync(testFs, root, ioContext, home, undefined, undefined, path)).rejects.toThrow(
      'unsupported field "dir"',
    );
  });

  it('completes only the current domains command token', () => {
    expect(domainCompletionPrefix('/domains qa,dev')).toBe('dev');
    expect(domainCompletionPrefix('/model gpt')).toBeUndefined();
    expect(domainCompletionItems(['default', 'development', 'qa'], 'dev')).toEqual([
      { value: 'development', label: 'development' },
    ]);
  });
});
