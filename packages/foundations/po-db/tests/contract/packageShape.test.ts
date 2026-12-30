import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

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

const packageDirectory = fileURLToPath(new URL('../..', import.meta.url));

async function readManifest(): Promise<PackageManifest> {
  return JSON.parse(await readFile(path.join(packageDirectory, 'package.json'), 'utf8')) as PackageManifest;
}

function conditions(value: unknown): string[] {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return [];
  return Object.keys(value);
}

describe('po-db package contract', () => {
  it('is a public ESM package with an explicit publish allowlist', async () => {
    const manifest = await readManifest();
    expect(manifest.name).toBe('@agimon-ai/po-db');
    expect(manifest.private).toBeUndefined();
    expect(manifest.type).toBe('module');
    expect(manifest.publishConfig).toEqual({ access: 'public' });
    expect(manifest.files).toEqual([
      'dist',
      'llms.txt',
      'README.md',
      'LICENSE',
      'package.json',
      '!dist/**/*.{js,mjs,cjs,ts,mts,cts,css}.map',
    ]);
  });

  it('keeps closed exports: the API, the empty API contract, the Node test helper and the native server entry', async () => {
    const manifest = await readManifest();
    const exportsMap = manifest.exports ?? {};
    expect(Object.keys(exportsMap).sort()).toEqual([
      '.',
      './apiContracts',
      './drizzle',
      './extensions/server',
      './model',
      './package.json',
      './testing',
    ]);
    for (const entry of ['.', './apiContracts', './drizzle', './extensions/server', './model', './testing']) {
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

  it('takes po-core and po-contract from the workspace', async () => {
    const manifest = await readManifest();
    expect(manifest.dependencies?.['@agimon-ai/po-contract']).toBe('workspace:*');
    expect(manifest.dependencies?.['@agimon-ai/po-core']).toBe('workspace:*');
  });

  it('ships an H1-led Help index whose links resolve', async () => {
    const index = await readFile(path.join(packageDirectory, 'llms.txt'), 'utf8');
    expect(index).toMatch(/^#\s+\S+/u);
    for (const [, reference] of index.matchAll(/\]\(\.\/([^)#]+)\)/gu)) {
      await expect(access(path.join(packageDirectory, reference as string))).resolves.toBeUndefined();
    }
  });
});
