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
  devDependencies?: Record<string, string>;
  pi?: { extensions?: string[] };
}

const packageDirectory = fileURLToPath(new URL('../..', import.meta.url));

async function readManifest(): Promise<PackageManifest> {
  return JSON.parse(await readFile(path.join(packageDirectory, 'package.json'), 'utf8')) as PackageManifest;
}

function conditions(value: unknown): string[] {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return [];
  return Object.keys(value);
}

describe('po-preset package contract', () => {
  it('is a public ESM package with an explicit publish allowlist', async () => {
    const manifest = await readManifest();

    expect(manifest.name).toBe('@agimon-ai/po-preset');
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
      'layer-composition',
      'pi-coding-agent',
      'pi-extension',
      'pi-package',
      'po',
      'preset',
      'session-reload',
    ]);
  });

  it('keeps closed exports and server discovery only', async () => {
    const manifest = await readManifest();
    const exportsMap = manifest.exports ?? {};

    expect(Object.keys(exportsMap)).toEqual([
      '.',
      './apiContracts',
      './extensions/server',
      './locales/vi.json',
      './locales/zh-CN.json',
      './package.json',
    ]);
    expect(Object.keys(exportsMap)).not.toContain('./*');
    expect(Object.keys(exportsMap)).not.toContain('./extensions/po');
    for (const subpath of ['.', './apiContracts', './extensions/server']) {
      expect(conditions(exportsMap[subpath])).toEqual(['types', 'import', 'require']);
    }
    expect(manifest.pi).toBeUndefined();
    expect(exportsMap['./extensions/pi']).toBeUndefined();
  });

  it('routes server discovery through the generated server entry', async () => {
    const entry = await readFile(path.join(packageDirectory, 'generated/server.ts'), 'utf8');
    expect(entry).toContain('defineEffectServerPlugin');
    const resource = await readFile(
      path.join(packageDirectory, 'src/extensions/workspaces/sessions/(backend)/resource/help-how-to-preset.server.ts'),
      'utf8',
    );
    expect(resource).toContain('help-how-to-preset');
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
    const relativeLinks = [...index.matchAll(/\]\((\.\/[^)]+)\)/gu)].map((match) => match[1]!);

    expect(index).toMatch(/^# Po Preset$/m);
    expect(relativeLinks).toEqual([
      './src/prompts/help-how-to-preset/SKILL.md',
      './src/prompts/help-how-to-preset/references/presets-contract.md',
      './src/prompts/codemode-how-to-extensions/SKILL.md',
      './README.md',
    ]);
    expect(manifest.files).toEqual(expect.arrayContaining(['llms.txt', 'src/prompts', 'README.md']));

    const allowlist = new Set(manifest.files ?? []);
    for (const relativeLink of relativeLinks) {
      const packagePath = relativeLink.slice(2);
      expect([...allowlist].some((entry) => packagePath === entry || packagePath.startsWith(`${entry}/`))).toBe(true);
      expect((await readFile(path.join(packageDirectory, packagePath), 'utf8')).length).toBeGreaterThan(0);
    }

    const skill = await readFile(path.join(packageDirectory, 'src/prompts/help-how-to-preset/SKILL.md'), 'utf8');
    expect(skill).toMatch(/^---\nname: help-how-to-preset\n/u);
    expect(skill).toContain('[references/presets-contract.md](references/presets-contract.md)');
  });

  it('pins matching Pi peer and development versions', async () => {
    const manifest = await readManifest();

    for (const pi of ['@earendil-works/pi-coding-agent']) {
      expect(manifest.peerDependencies?.[pi]).toBe('1.10.0');
      expect(manifest.devDependencies?.[pi]).toBe('1.10.0');
    }
  });
});
