import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

type JsonRecord = Record<string, unknown>;

/** Release bumps rewrite the manifest version, so assert its shape rather than a fixed value. */
const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;

const PACKAGE_ROOT = resolve(import.meta.dirname, '..');
const PACKAGE_MANIFEST = JSON.parse(readFileSync(resolve(PACKAGE_ROOT, 'package.json'), 'utf8')) as JsonRecord;
const PROJECT_CONFIG = readFileSync(resolve(PACKAGE_ROOT, 'project.json'), 'utf8');
const CONFIG_FILES = ['tsdown.config.ts', 'tsconfig.json', 'vitest.config.ts', 'po-lint.config.yaml'];
const EXPORT_SUBPATHS = [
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
  './metrics',
  './metricsSource',
  './metricsStore',
  './package.json',
];

function objectValue(value: unknown): JsonRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a JSON object.');
  return value as JsonRecord;
}

function dependencyNames(value: unknown): string[] {
  return Object.keys(objectValue(value));
}

describe('@agimon-ai/po-log package shape', () => {
  it('keeps the publishable package identity', () => {
    expect(PACKAGE_MANIFEST.name).toBe('@agimon-ai/po-log');
    expect(PACKAGE_MANIFEST.private).toBeUndefined();
    expect(PACKAGE_MANIFEST.version).toMatch(SEMVER_PATTERN);
  });

  it('does not retain rig packages or the po-ui hard dependency', () => {
    expect(dependencyNames(PACKAGE_MANIFEST.dependencies)).not.toContain('@agimon-ai/po-ui');
    expect(dependencyNames(PACKAGE_MANIFEST.dependencies)).not.toContainEqual(
      expect.stringMatching(/^@agimon-ai\/rig-/),
    );
    expect(dependencyNames(PACKAGE_MANIFEST.devDependencies)).not.toContainEqual(
      expect.stringMatching(/^@agimon-ai\/rig-/),
    );
  });

  it('uses package-local configuration and records its source template', () => {
    expect(PROJECT_CONFIG).toContain('"sourceRoot": "packages/default/po-log/src"');
    expect(PROJECT_CONFIG).toContain('"sourceTemplate": "po-extension"');
    for (const file of CONFIG_FILES) {
      expect(readFileSync(resolve(PACKAGE_ROOT, file), 'utf8')).not.toMatch(/@agimon-ai\/rig-/);
    }
  });

  it('keeps metrics host lookups static for the native import guard', () => {
    const client = readFileSync(resolve(PACKAGE_ROOT, 'dist/extensions/native.mjs'), 'utf8');
    const namespace = /import \* as (\w+) from ["']@agimon-ai\/po-core\/native["']/u.exec(client)?.[1];
    if (!namespace) throw new Error('Expected a native host namespace import.');
    expect(client).toContain(namespace + '.ownComputerRuntimes');
    expect(client).toContain(namespace + '.transportForHost');
  });

  it('declares only allowlisted built exports and a discoverable native entry', () => {
    const exports = objectValue(PACKAGE_MANIFEST.exports);
    expect(Object.keys(exports).sort()).toEqual([...EXPORT_SUBPATHS].sort());
    expect(exports).not.toHaveProperty('./*');
    expect(readFileSync(resolve(PACKAGE_ROOT, 'src/exports/index.ts'), 'utf8')).not.toMatch(
      /create(?:PoLog|PiTelemetry)Extension/u,
    );

    const serializedExports = JSON.stringify(exports);
    expect(serializedExports).toContain('.mjs');
    expect(serializedExports).toContain('.cjs');
    expect(serializedExports).toMatch(/\.d\.[cm]?ts/);

    expect(PACKAGE_MANIFEST.pi).toBeUndefined();
    expect(PACKAGE_MANIFEST.poServer).toEqual({
      brain: { version: 1, provides: {} },
      migrations: {
        version: 2,
        models: [{ name: 'metrics', contract: expect.stringMatching(/^[a-f0-9]{64}$/u) }],
        dialects: {
          sqlite: {
            models: './dist/extensions/models.sqlite.mjs',
            migrations: './dist/extensions/migrations.sqlite.mjs',
            checksums: [expect.stringMatching(/^[a-f0-9]{64}$/u)],
          },
          postgres: {
            models: './dist/extensions/models.postgres.mjs',
            migrations: './dist/extensions/migrations.postgres.mjs',
            checksums: [expect.stringMatching(/^[a-f0-9]{64}$/u)],
          },
        },
        namespaces: [{ prefix: 'agimon_ai_po_log_808d2981', dialects: ['sqlite', 'postgres'] }],
      },
      contracts: { entry: './src/exports/apiContracts.ts', dist: './dist/apiContracts.mjs' },
      entry: './generated/server.ts',
      dist: './dist/extensions/server.mjs',
      scopes: ['host', 'workspace', 'session'],
      injects: { session: ['po/headless-host', 'po/server-host', 'po/server-scope'] },
    });
    expect(objectValue(exports)['./extensions/server']).toEqual({
      types: './dist/extensions/server.d.mts',
      import: './dist/extensions/server.mjs',
      require: './dist/extensions/server.cjs',
    });
  });
});
