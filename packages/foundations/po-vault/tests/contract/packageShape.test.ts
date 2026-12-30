import { access, readFile } from 'node:fs/promises';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { describe, expect, it } from 'vitest';

const { path } = createNodePlatform();

interface PackageManifest {
  name: string;
  private?: boolean;
  type?: string;
  files?: string[];
  exports?: Record<string, unknown>;
  publishConfig?: { access?: string };
  dependencies?: Record<string, string>;
  pi?: unknown;
  poServer?: { entry?: string; dist?: string; scopes?: string[] };
}

const packageDirectory = path.resolve(import.meta.dirname, '../..');

async function readManifest(): Promise<PackageManifest> {
  return JSON.parse(await readFile(path.join(packageDirectory, 'package.json'), 'utf8')) as PackageManifest;
}

function conditions(value: unknown): string[] {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return [];
  return Object.keys(value);
}

describe('po-vault package contract', () => {
  it('is a public ESM package with an explicit publish allowlist', async () => {
    const manifest = await readManifest();
    expect(manifest.name).toBe('@agimon-ai/po-vault');
    expect(manifest.private).toBeUndefined();
    expect(manifest.type).toBe('module');
    expect(manifest.publishConfig).toEqual({ access: 'public' });
    expect(manifest.files).toEqual([
      'dist',
      'src/prompts',
      'llms.txt',
      'README.md',
      'LICENSE',
      'package.json',
      'locales',
      '!dist/**/*.{js,mjs,cjs,ts,mts,cts,css}.map',
    ]);
  });

  it('keeps closed exports: the API, its contracts, the Node test helper and the host entries', async () => {
    const manifest = await readManifest();
    const exportsMap = manifest.exports ?? {};
    expect(Object.keys(exportsMap).sort()).toEqual([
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
      './testing',
    ]);
    // The settings page bundles, browser and phone only: no types, no require.
    for (const entry of ['./extensions/web', './extensions/native']) {
      expect(conditions(exportsMap[entry])).toEqual(['import']);
    }
    for (const entry of ['.', './apiContracts', './extensions/server', './testing']) {
      expect(conditions(exportsMap[entry])).toEqual(['types', 'import', 'require']);
    }
    expect(manifest.pi).toBeUndefined();
    expect(manifest.poServer).toMatchObject({
      entry: './generated/server.ts',
      dist: './dist/extensions/server.mjs',
      scopes: ['host', 'workspace', 'session'],
    });
    await expect(access(path.join(packageDirectory, 'generated/server.ts'))).resolves.toBeUndefined();
  });

  it('depends on po-core and po-db from the workspace and pins the keyring module', async () => {
    const manifest = await readManifest();
    expect(manifest.dependencies?.['@agimon-ai/po-environment']).toBeUndefined();
    expect(manifest.dependencies?.['@agimon-ai/po-core']).toBe('workspace:*');
    expect(manifest.dependencies?.['@agimon-ai/po-db']).toBe('workspace:*');
    expect(manifest.dependencies?.['@napi-rs/keyring']).toBe('2.1.3');
  });

  it('keeps the keyring, the filesystem and sqlite out of the package root and ./testing', async () => {
    for (const entry of ['dist/index.mjs', 'dist/testing.mjs']) {
      const chunks = [entry];
      const seen = new Set<string>();
      while (chunks.length > 0) {
        const chunk = chunks.pop() as string;
        if (seen.has(chunk)) continue;
        seen.add(chunk);
        const text = await readFile(path.join(packageDirectory, chunk), 'utf8');
        expect(text, chunk).not.toMatch(/@napi-rs\/keyring|node:fs|node:sqlite|chord\/sqlite/u);
        for (const [, relative] of text.matchAll(/from\s+["'](\.{1,2}\/[^"']+)["']/gu)) {
          chunks.push(path.join(path.dirname(chunk), relative as string));
        }
      }
    }
  });

  it('ships an H1-led Help index whose links resolve', async () => {
    const index = await readFile(path.join(packageDirectory, 'llms.txt'), 'utf8');
    expect(index).toMatch(/^#\s+\S+/u);
    for (const [, reference] of index.matchAll(/\]\(\.\/([^)#]+)\)/gu)) {
      await expect(access(path.join(packageDirectory, reference as string))).resolves.toBeUndefined();
    }
  });
});
