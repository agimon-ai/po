import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

interface PackageManifest {
  readonly name: string;
  readonly version: string;
  readonly private?: boolean;
  readonly type: string;
  readonly exports?: Record<string, unknown>;
  readonly files?: string[];
  readonly publishConfig?: { readonly access?: string };
  readonly dependencies?: Record<string, string>;
  readonly peerDependencies?: Record<string, string>;
  readonly devDependencies?: Record<string, string>;
}

interface ProjectConfiguration {
  readonly sourceRoot?: string;
  readonly sourceTemplate?: string;
}

const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;
const packageDirectory = fileURLToPath(new URL('..', import.meta.url));
const manifestPath = path.join(packageDirectory, 'package.json');
const piPeers = ['@earendil-works/pi-coding-agent'] as const;

async function readManifest(): Promise<PackageManifest> {
  return JSON.parse(await readFile(manifestPath, 'utf8')) as PackageManifest;
}

function targetPaths(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return [];
  return Object.values(value).flatMap(targetPaths);
}

function conditionPaths(value: unknown, condition: string): string[] {
  if (typeof value === 'string' || value === null || typeof value !== 'object' || Array.isArray(value)) return [];
  const record = value as Record<string, unknown>;
  return record[condition] === undefined
    ? Object.values(record).flatMap((nested) => conditionPaths(nested, condition))
    : targetPaths(record[condition]);
}

describe('po-read package contract', () => {
  it('retains a publishable identity, workspace Po dependencies, and exact Pi peer versions', async () => {
    const manifest = await readManifest();
    expect(manifest.name).toBe('@agimon-ai/po-read');
    expect(manifest.version).toMatch(SEMVER_PATTERN);
    expect(manifest.private).toBeUndefined();
    expect(manifest.type).toBe('module');
    expect(manifest.publishConfig?.access).toBe('public');
    for (const dependency of ['@agimon-ai/po-core', '@agimon-ai/po-hashline', '@agimon-ai/po-ui']) {
      expect(manifest.dependencies?.[dependency]).toBe('workspace:*');
    }
    for (const dependency of piPeers) {
      expect(manifest.peerDependencies?.[dependency]).toBe('1.10.0');
      expect(manifest.devDependencies?.[dependency]).toBe('1.10.0');
    }
  });

  it('uses the canonical default package root and source template', async () => {
    const project = JSON.parse(
      await readFile(path.join(packageDirectory, 'project.json'), 'utf8'),
    ) as ProjectConfiguration;
    expect(project.sourceRoot).toBe('packages/default/po-read/src');
    expect(project.sourceTemplate).toBe('po-extension');
  });

  it('keeps exports closed with ESM, CJS, and declaration build outputs', async () => {
    const manifest = await readManifest();
    const exportsMap = manifest.exports ?? {};
    expect(exportsMap['./extensions/web']).toEqual({ import: './dist/extensions/web.mjs' });
    expect(exportsMap['./extensions/native']).toEqual({ import: './dist/extensions/native.mjs' });
    const publicEntries = Object.entries(exportsMap).filter(
      ([subpath]) =>
        subpath !== './package.json' &&
        !subpath.startsWith('./locales/') &&
        subpath !== './extensions/web' &&
        subpath !== './extensions/native',
    );
    expect(publicEntries.length).toBeGreaterThan(0);
    expect(Object.keys(exportsMap)).not.toContain('./*');

    for (const [subpath, target] of publicEntries) {
      expect(conditionPaths(target, 'import'), subpath).toHaveLength(1);
      expect(conditionPaths(target, 'require'), subpath).toHaveLength(1);
      expect(conditionPaths(target, 'types'), subpath).toHaveLength(1);
      for (const output of targetPaths(target)) {
        await expect(access(path.resolve(packageDirectory, output))).resolves.toBeUndefined();
      }
    }
  });

  it('allowlists only built artifacts and NOTICE for publishing', async () => {
    const manifest = await readManifest();
    const exportsMap = manifest.exports ?? {};
    expect(exportsMap['./package.json']).toBeDefined();
    expect(manifest.files).toEqual(['NOTICE', 'dist', 'locales', '!dist/**/*.{js,mjs,cjs,ts,mts,cts,css}.map']);
    expect(manifest.files).not.toContain('src');
    expect(manifest.files).not.toContain('tests');
    await expect(access(path.join(packageDirectory, 'dist'))).resolves.toBeUndefined();
  });
});
