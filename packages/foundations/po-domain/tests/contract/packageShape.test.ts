import { readFile } from 'node:fs/promises';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { describe, expect, it } from 'vitest';

const path = createNodePlatform().path;

interface PackageManifest {
  name: string;
  private?: boolean;
  type?: string;
  files?: string[];
  keywords?: string[];
  exports?: Record<string, unknown>;
  publishConfig?: { access?: string };
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
  devDependencies?: Record<string, string>;
  pi?: { extensions?: string[] };
  poWeb?: { pluginId?: string; registrationOrder?: number; channels?: string[]; client?: string };
  poNative?: { pluginId?: string; channels?: string[]; client?: string; scopes?: string[] };
}

const packageDirectory = path.resolve(import.meta.dirname, '../..');

async function readManifest(): Promise<PackageManifest> {
  return JSON.parse(await readFile(path.join(packageDirectory, 'package.json'), 'utf8')) as PackageManifest;
}

function conditions(value: unknown): string[] {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return [];
  return Object.keys(value);
}

describe('po-domain package contract', () => {
  it('is a public ESM package with an explicit publish allowlist', async () => {
    const manifest = await readManifest();

    expect(manifest.name).toBe('@agimon-ai/po-domain');
    expect(manifest.private).toBeUndefined();
    expect(manifest.type).toBe('module');
    expect(manifest.publishConfig).toEqual({ access: 'public' });
    expect(manifest.files).toEqual(
      expect.arrayContaining(['dist', 'llms.txt', 'src/prompts', 'README.md', 'package.json']),
    );
    expect(manifest.keywords).toEqual([
      'ai',
      'coding-agent',
      'developer-tools',
      'domains',
      'mcp',
      'pi-coding-agent',
      'pi-extension',
      'pi-package',
      'plugins',
      'po',
      'session-reload',
      'skills',
    ]);
    expect([...(manifest.keywords ?? [])].sort()).toEqual(manifest.keywords);
  });

  it('publishes the staging subpaths the launcher imports back, and no wildcard', async () => {
    const manifest = await readManifest();
    const exportsMap = manifest.exports ?? {};

    expect(Object.keys(exportsMap)).toEqual([
      '.',
      './agentArchive',
      './apiContracts',
      './apply',
      './extensions/native',
      './extensions/server',
      './extensions/web',
      './locales/vi.json',
      './locales/zh-CN.json',
      './mcp',
      './plugins',
      './resources',
      './package.json',
    ]);
    expect(Object.keys(exportsMap)).not.toContain('./*');
    for (const subpath of [
      '.',
      './agentArchive',
      './apiContracts',
      './apply',
      './extensions/server',
      './mcp',
      './plugins',
      './resources',
    ]) {
      const worker = subpath !== './apiContracts';
      expect(conditions(exportsMap[subpath]), subpath).toEqual([
        ...(worker ? ['workerd', 'edge'] : []),
        'types',
        'import',
        'require',
      ]);
    }
    expect(conditions(exportsMap['./extensions/web'])).toEqual(['import']);
    expect(conditions(exportsMap['./extensions/native'])).toEqual(['import']);
    expect(manifest.pi).toBeUndefined();
    expect(exportsMap['./extensions/pi']).toBeUndefined();
  });

  it('declares the cockpit domains axis and the global Plugins settings page as its web plugin', async () => {
    const manifest = await readManifest();

    expect(manifest.poWeb).toEqual({
      brain: {
        version: 1,
        slots: [],
        fills: [{ id: 'Domains', slot: 'help.guides', scope: 'session', placement: 'verified' }],
        diagnostics: [],
      },
      pluginId: 'domain',
      channels: [],
      client: './dist/extensions/web.mjs',
      scopes: ['host', 'workspace', 'session'],
    });
    const client = await readFile(path.join(packageDirectory, 'generated/web.ts'), 'utf8');
    const contribution = await readFile(
      path.join(packageDirectory, 'src/extensions/workspaces/sessions/(frontend)/selection-axis/domains.web.ts'),
      'utf8',
    );
    expect(client).toContain('export const webPlugin = defineWebPlugin');
    expect(client).toContain('selectionAxes');
    expect(client).toContain(
      "settingsPanels(): WebPluginContributions['settingsPanels'] { return [via({ id: 'plugins' }",
    );
    expect(contribution).toContain("statusKey: 'po-domain'");
    expect(contribution).toContain('multi: true');
  });

  it('ships the native domains axis through the generated native entry', async () => {
    const manifest = await readManifest();
    expect(manifest.poNative).toEqual({
      brain: {
        version: 1,
        slots: [],
        fills: [{ id: 'Domains', slot: 'help.guides', scope: 'session', placement: 'verified' }],
        diagnostics: [],
      },
      pluginId: 'domain',
      channels: [],
      client: './dist/extensions/native.mjs',
      scopes: ['session'],
    });
    const client = await readFile(path.join(packageDirectory, 'generated/native.ts'), 'utf8');
    expect(client).toContain('defineNativePlugin');
    expect(client).toContain('selectionAxes');
    const { default: axis } =
      await import('../../src/extensions/workspaces/sessions/(frontend)/selection-axis/domains.native');
    expect(axis).toEqual({
      name: 'domains',
      command: 'domains',
      statusKey: 'po-domain',
      emptyLabel: 'no domains',
      translateEmptyLabel: expect.any(Function),
      multi: true,
      order: 20,
    });
    expect(axis.translateEmptyLabel?.((key) => key)).toBe('domain.ui.noDomains');
    expect(axis.translateEmptyLabel?.((_key, fallback) => fallback)).toBe(axis.emptyLabel);
  });

  it('uses the shared core package for runtime and web capabilities', async () => {
    const manifest = await readManifest();
    expect(manifest.dependencies?.['@agimon-ai/po-core']).toBe('workspace:*');
  });

  it('routes server discovery through the generated server entry', async () => {
    const entry = await readFile(path.join(packageDirectory, 'generated/server.ts'), 'utf8');
    expect(entry).toContain('defineEffectServerPlugin');
    const resource = await readFile(
      path.join(packageDirectory, 'src/extensions/workspaces/sessions/(backend)/resource/help-how-to-domain.server.ts'),
      'utf8',
    );
    expect(resource).toContain('help-how-to-domain');
  });

  it('never depends on the host package, which would make the build graph cyclic', async () => {
    const manifest = await readManifest();
    const declared = [
      ...Object.keys(manifest.dependencies ?? {}),
      ...Object.keys(manifest.devDependencies ?? {}),
      ...Object.keys(manifest.peerDependencies ?? {}),
    ];

    expect(declared).not.toContain('@agimon-ai/po-cli');
  });

  it('ships an H1-led Help index whose linked resources are allowlisted', async () => {
    const manifest = await readManifest();
    const index = await readFile(path.join(packageDirectory, 'llms.txt'), 'utf8');

    expect(index).toMatch(/^# Po Domain$/m);
    expect(index).toContain('(./README.md)');
    expect(index).toContain('(./src/prompts/help-how-to-domain/SKILL.md)');
    expect(index).toContain('(./src/prompts/help-how-to-domain/references/domains-contract.md)');
    expect(manifest.files).toEqual(expect.arrayContaining(['llms.txt', 'src/prompts', 'README.md']));

    for (const match of index.matchAll(/\]\((\.\/[^)]+)\)/gu)) {
      expect(await readFile(path.join(packageDirectory, match[1]!), 'utf8'), match[1]).not.toHaveLength(0);
    }
  });

  it('pins matching Pi peer and development versions', async () => {
    const manifest = await readManifest();

    for (const pi of ['@earendil-works/pi-coding-agent']) {
      expect(manifest.peerDependencies?.[pi]).toBe('1.10.0');
      expect(manifest.devDependencies?.[pi]).toBe('1.10.0');
    }
  });
});
