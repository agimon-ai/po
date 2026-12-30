// @scaffold-generated
import { access, readFile } from 'node:fs/promises';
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
  pi?: { extensions?: string[] };
  poServer?: { entry?: string; dist?: string; scopes?: string[] };
  poWeb?: { pluginId?: string; client?: string; scopes?: string[] };
  poNative?: { pluginId?: string; client?: string; scopes?: string[] };
}

const packageDirectory = fileURLToPath(new URL('../..', import.meta.url));
async function readManifest(): Promise<PackageManifest> {
  return JSON.parse(await readFile(path.join(packageDirectory, 'package.json'), 'utf8')) as PackageManifest;
}

function conditions(value: unknown): string[] {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return [];
  return Object.keys(value);
}

describe('po-web-search package contract', () => {
  it('is a public ESM package with an explicit publish allowlist', async () => {
    const manifest = await readManifest();

    expect(manifest.name).toBe('@agimon-ai/po-web-search');
    expect(manifest.private).toBeUndefined();
    expect(manifest.type).toBe('module');
    expect(manifest.publishConfig).toEqual({ access: 'public' });
    expect(manifest.files).toEqual(expect.arrayContaining(['dist', 'README.md', 'LICENSE', 'package.json']));
    const keywords = manifest.keywords ?? [];
    expect(keywords).toEqual(
      expect.arrayContaining(['coding-agent', 'po', 'pi-coding-agent', 'typescript', 'web-search']),
    );
    expect(new Set(keywords).size).toBe(keywords.length);
    expect(keywords).toEqual(keywords.map((keyword) => keyword.toLowerCase()));
  });

  it('keeps closed exports and native server source discovery without retired ownership', async () => {
    const manifest = await readManifest();
    const exportsMap = manifest.exports ?? {};
    expect(Object.keys(exportsMap).sort()).toEqual(
      [
        '.',
        './apiContracts',
        './extensions/native',
        './extensions/server',
        './extensions/web',
        './locales/vi.json',
        './locales/zh-CN.json',
        './package.json',
      ].sort(),
    );
    expect(conditions(exportsMap['./extensions/web'])).toEqual(['import']);
    expect(conditions(exportsMap['./extensions/native'])).toEqual(['import']);
    expect(manifest.poNative).toMatchObject({
      pluginId: 'web-search',
      client: './dist/extensions/native.mjs',
      scopes: ['session'],
    });
    expect(manifest.poWeb).toMatchObject({
      pluginId: 'web-search',
      client: './dist/extensions/web.mjs',
      scopes: ['session'],
    });
    for (const entry of ['.', './apiContracts', './extensions/server']) {
      expect(conditions(exportsMap[entry])).toEqual(['types', 'import', 'require']);
    }
    expect(manifest.pi).toBeUndefined();
    expect(manifest.poServer).toMatchObject({
      entry: './generated/server.ts',
      dist: './dist/extensions/server.mjs',
      scopes: ['session'],
    });
    await expect(access(path.join(packageDirectory, 'generated/server.ts'))).resolves.toBeUndefined();
  });

  it('ships the Codex attribution it relies on', async () => {
    const manifest = await readManifest();
    expect(manifest.files).toEqual(expect.arrayContaining(['NOTICE', 'licenses']));
    await expect(readFile(path.join(packageDirectory, 'NOTICE'), 'utf8')).resolves.toContain('OpenAI Codex');
    await expect(access(path.join(packageDirectory, 'licenses/Codex-Apache-2.0.txt'))).resolves.toBeUndefined();
  });

  it('pins matching Pi peer and development versions', async () => {
    const manifest = await readManifest();

    expect(manifest.peerDependencies?.['@earendil-works/pi-coding-agent']).toBe('1.10.0');
    expect(manifest.devDependencies?.['@earendil-works/pi-coding-agent']).toBe('1.10.0');
  });
});
