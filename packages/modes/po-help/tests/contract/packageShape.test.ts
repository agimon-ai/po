// @scaffold-generated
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
  peerDependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

const packageDirectory = fileURLToPath(new URL('../..', import.meta.url));

async function readManifest(): Promise<PackageManifest> {
  return JSON.parse(await readFile(path.join(packageDirectory, 'package.json'), 'utf8')) as PackageManifest;
}

function conditions(value: unknown): string[] {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return [];
  return Object.keys(value);
}

describe('po-help package contract', () => {
  it('is a public ESM package with an explicit publish allowlist', async () => {
    const manifest = await readManifest();

    expect(manifest.name).toBe('@agimon-ai/po-help');
    expect(manifest.private).toBeUndefined();
    expect(manifest.type).toBe('module');
    expect(manifest.publishConfig).toEqual({ access: 'public' });
    expect(manifest.files).toEqual(expect.arrayContaining(['dist', 'llms.txt', 'README.md', 'package.json']));
    expect(manifest.keywords).toEqual([
      'agent-documentation',
      'ai',
      'coding-agent',
      'developer-tools',
      'help-system',
      'pi-coding-agent',
      'pi-extension',
      'pi-package',
      'po',
      'skills',
    ]);
  });

  it('keeps closed ESM, CJS, and declaration exports without Pi discovery metadata', async () => {
    const manifest = await readManifest();
    const exportsMap = manifest.exports ?? {};

    expect(Object.keys(exportsMap)).toEqual([
      '.',
      './extensions/native',
      './extensions/server',
      './extensions/web',
      './locales/vi.json',
      './locales/zh-CN.json',
      './node',
      './package.json',
    ]);
    expect(Object.keys(exportsMap)).not.toContain('./*');
    expect(Object.keys(exportsMap)).not.toContain('./extensions/po');
    expect(conditions(exportsMap['.'])).toEqual(['types', 'import', 'require']);
    expect(conditions(exportsMap['./extensions/server'])).toEqual(['types', 'import', 'require']);
    expect(exportsMap['./extensions/web']).toEqual({ import: './dist/extensions/web.mjs' });
    expect(exportsMap['./extensions/native']).toEqual({ import: './dist/extensions/native.mjs' });
    expect(manifest).not.toHaveProperty('pi');
  });

  it('keeps filesystem-backed adapters exclusive to the Node entry', async () => {
    const manifest = await readManifest();
    expect(manifest.exports?.['./node']).toEqual({
      types: './dist/node.d.mts',
      import: './dist/node.mjs',
      require: './dist/node.cjs',
    });
    const root = await import('../../src/exports');
    const node = await import('../../src/exports/node');
    expect(Object.keys(root)).toEqual(['DefaultHelpActivationService']);
    expect(node.DefaultHelpActivationService).toBe(root.DefaultHelpActivationService);
    expect(node.DefaultHelpSkillMaterializer).toBeTypeOf('function');
    expect(node.defaultHelpCacheRoot).toBeTypeOf('function');
  });

  it('ships an H1-led Help index whose linked resources are allowlisted', async () => {
    const manifest = await readManifest();
    const index = await readFile(path.join(packageDirectory, 'llms.txt'), 'utf8');

    expect(index).toMatch(/^# Po Help$/m);
    expect(index).toContain('(./README.md)');
    expect(manifest.files).toEqual(expect.arrayContaining(['llms.txt', 'README.md']));
  });

  it.each(['help-how-to-customise-template', 'help-how-to-create-template'])(
    'publishes %s with matching frontmatter and package-local links',
    async (name) => {
      const manifest = await readManifest();
      const relative = `src/prompts/${name}/SKILL.md`;
      const skill = await readFile(path.join(packageDirectory, relative), 'utf8');
      const index = await readFile(path.join(packageDirectory, 'llms.txt'), 'utf8');
      expect(manifest.files).toContain('src/prompts');
      expect(index).toContain(`(./${relative})`);
      expect(skill).toMatch(new RegExp(`^---\nname: ${name}\ndescription: .+\n---\n`));
      for (const match of skill.matchAll(/\]\(([^)]+)\)/g)) {
        const target = path.resolve(packageDirectory, path.dirname(relative), match[1]!);
        expect(target.startsWith(`${path.resolve(packageDirectory)}${path.sep}`)).toBe(true);
        expect((await readFile(target, 'utf8')).trim()).not.toBe('');
      }
    },
  );

  it('ships always-available Help dock faces and a parsed guide slot on both hosts', async () => {
    for (const platform of ['web', 'native']) {
      const entry = await readFile(path.join(packageDirectory, `generated/${platform}.ts`), 'utf8');
      expect(entry).toContain('get dockFaces()');
      expect(entry).toContain("id: 'help'");
      expect(entry).toContain("slot: 'help.guides'");
      const route = await readFile(
        path.join(packageDirectory, `src/extensions/workspaces/sessions/(frontend)/dock/help.${platform}.tsx`),
        'utf8',
      );
      expect(route).not.toContain("requiredMode: 'help'");
      expect(route).toContain('order: 50');
      expect(route).toContain(platform === 'native' ? 'ownsScroll: true' : 'icon: HelpIcon');
    }
  });

  it('pins matching Pi peer and development versions', async () => {
    const manifest = await readManifest();

    expect(manifest.peerDependencies?.['@earendil-works/pi-coding-agent']).toBe('1.10.0');
    expect(manifest.devDependencies?.['@earendil-works/pi-coding-agent']).toBe('1.10.0');
  });
});
