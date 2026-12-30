import { readFile } from 'node:fs/promises';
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

describe('po-goal package contract', () => {
  it('is a public ESM package with an explicit publish allowlist', async () => {
    const manifest = await readManifest();

    expect(manifest.name).toBe('@agimon-ai/po-goal');
    expect(manifest.private).toBeUndefined();
    expect(manifest.type).toBe('module');
    expect(manifest.publishConfig).toEqual({ access: 'public' });
    expect(manifest.files).toEqual(expect.arrayContaining(['dist', 'package.json']));
  });

  it('keeps closed ESM, CJS, and declaration exports with no Pi entry', async () => {
    const manifest = await readManifest();
    const exportsMap = manifest.exports ?? {};

    expect(Object.keys(exportsMap)).toEqual([
      '.',
      './extensions/native',
      './extensions/server',
      './extensions/web',
      './locales/vi.json',
      './locales/zh-CN.json',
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

  it('pins matching Pi peer and development versions', async () => {
    const manifest = await readManifest();

    expect(manifest.peerDependencies?.['@earendil-works/pi-coding-agent']).toBe('1.10.0');
    expect(manifest.devDependencies?.['@earendil-works/pi-coding-agent']).toBe('1.10.0');
  });
});
