import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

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

const packageDirectory = fileURLToPath(new URL('../..', import.meta.url));

async function readManifest(): Promise<PackageManifest> {
  return JSON.parse(await readFile(path.join(packageDirectory, 'package.json'), 'utf8')) as PackageManifest;
}

function conditions(value: unknown): string[] {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return [];
  return Object.keys(value);
}

describe('po-profile package contract', () => {
  it('is a public ESM package with an explicit publish allowlist', async () => {
    const manifest = await readManifest();

    expect(manifest.name).toBe('@agimon-ai/po-profile');
    expect(manifest.private).toBeUndefined();
    expect(manifest.type).toBe('module');
    expect(manifest.publishConfig).toEqual({ access: 'public' });
    expect(manifest.files).toEqual(
      expect.arrayContaining(['dist', 'llms.txt', 'README.md', 'src/prompts', 'package.json']),
    );
    expect(manifest.keywords).toEqual([
      'agent-persona',
      'ai',
      'coding-agent',
      'developer-tools',
      'pi-coding-agent',
      'pi-extension',
      'pi-package',
      'po',
      'profile-switching',
      'system-prompt',
    ]);
  });

  it('publishes server and web entries without Pi discovery', async () => {
    const manifest = await readManifest();
    const exportsMap = manifest.exports ?? {};

    expect(Object.keys(exportsMap)).toEqual([
      '.',
      './apiContracts',
      './extensions/migrations.postgres',
      './extensions/migrations.sqlite',
      './extensions/models.postgres',
      './extensions/models.sqlite',
      './extensions/native',
      './extensions/server',
      './extensions/web',
      './locales/vi.json',
      './locales/zh-CN.json',
      './package.json',
    ]);
    expect(Object.keys(exportsMap)).not.toContain('./*');
    expect(Object.keys(exportsMap)).not.toContain('./extensions/po');
    for (const subpath of ['.', './apiContracts', './extensions/server']) {
      expect(conditions(exportsMap[subpath])).toEqual(['types', 'import', 'require']);
    }
    expect(conditions(exportsMap['./extensions/web'])).toEqual(['import']);
    expect(conditions(exportsMap['./extensions/native'])).toEqual(['import']);
    expect(manifest.pi).toBeUndefined();
  });

  it('declares the cockpit profile axis as its web plugin', async () => {
    const manifest = await readManifest();

    expect(manifest.poWeb).toEqual({
      pluginId: 'profile',
      channels: [],
      client: './dist/extensions/web.mjs',
      scopes: ['host', 'workspace', 'session'],
      brain: {
        version: 1,
        slots: [],
        fills: [
          { id: 'agents', slot: 'dashboard-tiles', scope: 'host', placement: 'verified' },
          { id: 'profiles', slot: 'page', scope: 'host', placement: 'verified' },
          { id: 'profiles', slot: 'dashboard-tiles', scope: 'workspace', placement: 'verified' },
          { id: 'Profiles', slot: 'help.guides', scope: 'session', placement: 'verified' },
        ],
        diagnostics: [],
      },
    });
    const client = await readFile(path.join(packageDirectory, 'generated/web.ts'), 'utf8');
    const contribution = await readFile(
      path.join(packageDirectory, 'src/extensions/workspaces/sessions/(frontend)/selection-axis/profile.web.ts'),
      'utf8',
    );
    expect(client).toContain('defineWebPlugin');
    expect(client).toContain('selectionAxes');
    expect(contribution).toContain("statusKey: 'po-profile'");
  });

  it('ships the native profile axis through the generated native entry', async () => {
    const manifest = await readManifest();
    expect(manifest.poNative).toEqual({
      brain: {
        version: 1,
        slots: [],
        fills: [
          { id: 'agents', slot: 'dashboard-tiles', scope: 'host', placement: 'verified' },
          { id: 'profiles', slot: 'page', scope: 'host', placement: 'verified' },
          { id: 'profiles', slot: 'dashboard-tiles', scope: 'workspace', placement: 'verified' },
          { id: 'Profiles', slot: 'help.guides', scope: 'session', placement: 'verified' },
        ],
        diagnostics: [],
      },
      pluginId: 'profile',
      channels: [],
      client: './dist/extensions/native.mjs',
      scopes: ['host', 'workspace', 'session'],
    });
    const client = await readFile(path.join(packageDirectory, 'generated/native.ts'), 'utf8');
    expect(client).toContain('defineNativePlugin');
    expect(client).toContain('selectionAxes');
    const { default: axis } =
      await import('../../src/extensions/workspaces/sessions/(frontend)/selection-axis/profile.native');
    expect(axis).toEqual({
      name: 'profile',
      command: 'profile',
      statusKey: 'po-profile',
      emptyLabel: 'None',
      translateEmptyLabel: expect.any(Function),
      order: 10,
    });
    expect(axis.translateEmptyLabel?.((_key, fallback) => fallback)).toBe('None');
    expect(axis.translateEmptyLabel?.(() => '无')).toBe('无');
  });

  it('uses the shared core package for runtime and web capabilities', async () => {
    const manifest = await readManifest();
    expect(manifest.dependencies?.['@agimon-ai/po-core']).toBe('workspace:*');
  });

  it('routes server discovery through the generated server entry', async () => {
    const entry = await readFile(path.join(packageDirectory, 'generated/server.ts'), 'utf8');
    expect(entry).toContain('defineEffectServerPlugin');
    const resource = await readFile(
      path.join(
        packageDirectory,
        'src/extensions/workspaces/sessions/(backend)/resource/help-how-to-profile.server.ts',
      ),
      'utf8',
    );
    expect(resource).toContain('help-how-to-profile');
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
    const skillPath = 'src/prompts/help-how-to-profile/SKILL.md';
    const referencePath = 'src/prompts/help-how-to-profile/references/profiles-contract.md';

    expect(index).toMatch(/^# Po Profile$/m);
    expect(index).toContain('(./README.md)');
    expect(index).toContain(`(./${skillPath})`);
    expect(index).toContain(`(./${referencePath})`);
    expect(manifest.files).toEqual(expect.arrayContaining(['llms.txt', 'README.md', 'src/prompts']));
    await expect(readFile(path.join(packageDirectory, skillPath), 'utf8')).resolves.toMatch(
      /^---\nname: help-how-to-profile$/m,
    );
    await expect(readFile(path.join(packageDirectory, referencePath), 'utf8')).resolves.toMatch(
      /^# Po profiles authoring contract$/m,
    );
  });

  it('pins matching Pi peer and development versions', async () => {
    const manifest = await readManifest();

    for (const pi of ['@earendil-works/pi-coding-agent']) {
      expect(manifest.peerDependencies?.[pi]).toBe('1.10.0');
      expect(manifest.devDependencies?.[pi]).toBe('1.10.0');
    }
  });
});
