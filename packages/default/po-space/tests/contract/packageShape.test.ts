import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

interface PackageManifest {
  name: string;
  type?: string;
  files?: string[];
  exports?: Record<string, unknown>;
  publishConfig?: { access?: string };
  poServer?: { entry?: string; dist?: string; scopes?: string[] };
}

const packageDirectory = fileURLToPath(new URL('../..', import.meta.url));

async function readManifest(): Promise<PackageManifest> {
  return JSON.parse(await readFile(path.join(packageDirectory, 'package.json'), 'utf8')) as PackageManifest;
}

describe('po-space package contract', () => {
  it('is a public ESM package with a native server entry', async () => {
    const manifest = await readManifest();
    expect(manifest.name).toBe('@agimon-ai/po-space');
    expect(manifest.type).toBe('module');
    expect(manifest.publishConfig?.access).toBe('public');
    expect(Object.keys(manifest.exports ?? {}).sort()).toEqual([
      '.',
      './apiContracts',
      './extensions/native',
      './extensions/server',
      './extensions/web',
      './locales/vi.json',
      './locales/zh-CN.json',
      './package.json',
    ]);
    // The build writes scopes from the folder tree; the root itself provides only at host level.
    expect(manifest.poServer).toMatchObject({ entry: './generated/server.ts', dist: './dist/extensions/server.mjs' });
    await expect(access(path.join(packageDirectory, 'generated/server.ts'))).resolves.toBeUndefined();
  });

  it('publishes every resource llms.txt links', async () => {
    const manifest = await readManifest();
    const index = await readFile(path.join(packageDirectory, 'llms.txt'), 'utf8');
    expect(index).toMatch(/^#\s+\S+/u);
    for (const [, reference] of index.matchAll(/\]\(\.\/([^)#]+)\)/gu)) {
      expect(manifest.files, reference).toContain(reference);
      await expect(access(path.join(packageDirectory, reference!))).resolves.toBeUndefined();
    }
  });
});
