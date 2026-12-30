import { access, readFile } from 'node:fs/promises';

import { describe, expect, it } from 'vitest';

import { path } from './hostPath';

interface PackageManifest {
  name: string;
  version: string;
  private: boolean;
  type: string;
  exports?: Record<string, unknown>;
  files?: string[];
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  pi?: { extensions?: string[] };
  poServer?: { entry?: string; dist?: string; scopes?: string[] };
}

/** Release bumps rewrite the manifest version, so assert its shape rather than a fixed value. */
const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;

const packageDirectory = path.dirname(import.meta.dirname);
const configurationFiles = [
  'package.json',
  'project.json',
  'tsconfig.json',
  'tsdown.config.ts',
  'vitest.config.ts',
  'po-lint.config.yaml',
  '.oxlintrc.json',
];

async function readManifest(): Promise<PackageManifest> {
  return JSON.parse(await readFile(path.join(packageDirectory, 'package.json'), 'utf8')) as PackageManifest;
}

function targetPaths(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return [];
  return Object.values(value).flatMap(targetPaths);
}

function conditionPaths(value: unknown, condition: string): string[] {
  if (typeof value === 'string' || value === null || typeof value !== 'object' || Array.isArray(value)) return [];
  const record = value as Record<string, unknown>;
  const direct = record[condition];
  return direct === undefined
    ? Object.values(record).flatMap((nested) => conditionPaths(nested, condition))
    : targetPaths(direct);
}

async function expectFile(relativePath: string): Promise<void> {
  await expect(access(path.resolve(packageDirectory, relativePath))).resolves.toBeUndefined();
}

describe('po-mcp package boundary', () => {
  it('retains the publishable package identity and exact Pi peer versions', async () => {
    const manifest = await readManifest();

    expect(manifest.name).toBe('@agimon-ai/po-mcp');
    expect(manifest.version).toMatch(SEMVER_PATTERN);
    expect(manifest.private).toBeUndefined();
    expect(manifest.type).toBe('module');
    expect(manifest.peerDependencies).toEqual(
      expect.objectContaining({
        '@earendil-works/pi-coding-agent': '1.10.0',
      }),
    );
    expect(manifest.devDependencies).toEqual(
      expect.objectContaining({
        '@earendil-works/pi-coding-agent': '1.10.0',
      }),
    );
  });

  it('removes rig package dependencies and config imports', async () => {
    for (const file of configurationFiles) {
      const contents = await readFile(path.join(packageDirectory, file), 'utf8').catch(() => '');
      expect(contents, file).not.toMatch(/@agimon-ai\/rig-/u);
    }
  });

  it('uses a package-local source root and declares native discovery metadata', async () => {
    const manifest = await readManifest();
    const project = JSON.parse(await readFile(path.join(packageDirectory, 'project.json'), 'utf8')) as {
      sourceRoot?: string;
      sourceTemplate?: string;
    };

    expect(project.sourceRoot).toBe('packages/default/po-mcp/src');
    expect(project.sourceTemplate).toBe('po-extension');
    expect(manifest.pi).toBeUndefined();
  });

  it('declares the repository MCP hub API from source to built output', async () => {
    const manifest = await readManifest();

    expect((manifest as unknown as Record<string, unknown>).poApi).toBeUndefined();
    const session = [
      'po/mcp-connections',
      'po/mcp',
      'po/mcp-inspector',
      'po/mcp-status',
      'po/mcp-tool-resolver',
      'po/mcp-session-tools',
      'po/child-session-mcp-tool',
      'po/mcp-local-servers',
      'po/mcp-session-servers',
      'po/mcp-headless-tools',
    ];
    const workspace = ['po/mcp-engine'];
    const describeService = (name: string) => ({ name, description: expect.stringMatching(/\S/u) });
    expect(manifest.poServer).toEqual({
      brain: {
        version: 1,
        provides: { workspace: workspace.map(describeService), session: session.map(describeService) },
      },
      provides: { workspace, session },
      injects: { session: workspace },
      contracts: { entry: './src/exports/apiContracts.ts', dist: './dist/apiContracts.mjs' },
      entry: './generated/server.ts',
      dist: './dist/extensions/server.mjs',
      scopes: ['host', 'workspace', 'session'],
    });
    expect(manifest.exports?.['./extensions/server']).toEqual({
      types: './dist/extensions/server.d.mts',
      import: './dist/extensions/server.mjs',
      require: './dist/extensions/server.cjs',
    });
  });
  it('exports native adapters without a wildcard or alternate Po entry', async () => {
    const manifest = await readManifest();
    const exportsMap = manifest.exports ?? {};
    // The web and native client bundles are ESM-only entries the hosts load; the rest are dual.
    const publicEntries = Object.entries(exportsMap).filter(
      ([subpath]) =>
        subpath !== './package.json' &&
        !subpath.startsWith('./locales/') &&
        subpath !== './extensions/web' &&
        subpath !== './extensions/native',
    );

    expect(Object.keys(exportsMap)).not.toContain('./*');
    expect(Object.keys(exportsMap)).not.toContain('./extensions/pi');
    expect(Object.keys(exportsMap)).not.toContain('./extensions/po');
    expect(publicEntries.length).toBeGreaterThan(0);
    for (const [subpath, target] of publicEntries) {
      expect(conditionPaths(target, 'import'), subpath).toHaveLength(1);
      expect(conditionPaths(target, 'require'), subpath).toHaveLength(1);
      expect(conditionPaths(target, 'types'), subpath).toHaveLength(1);
      for (const output of targetPaths(target)) await expectFile(output);
    }
  });

  it('allowlists built resources without exposing source or tests', async () => {
    const manifest = await readManifest();
    const files = manifest.files ?? [];

    expect(files.some((entry) => entry === 'dist' || entry === 'dist/**' || entry.startsWith('dist/'))).toBe(true);
    expect(files).not.toContain('src');
    expect(files).not.toContain('tests');
    expect(files).toContain('package.json');
    for (const resource of files) {
      if (resource.includes('*')) continue;
      await expectFile(resource);
    }
  });
});
