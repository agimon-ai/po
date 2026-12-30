import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import * as publicSurface from '../../src/exports';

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
  poServer?: { entry?: string; dist?: string; scopes?: string[]; provides?: Record<string, string[]> };
  poWeb?: { pluginId?: string; client?: string; scopes?: string[] };
  poNative?: { pluginId?: string; client?: string; scopes?: string[] };
}

const packageDirectory = fileURLToPath(new URL('../..', import.meta.url));

async function readManifest(): Promise<PackageManifest> {
  return JSON.parse(await readFile(path.join(packageDirectory, 'package.json'), 'utf8')) as PackageManifest;
}

describe('po-approval package contract', () => {
  it('is a public ESM package with an explicit publish allowlist and sorted keywords', async () => {
    const manifest = await readManifest();
    expect(manifest.name).toBe('@agimon-ai/po-approval');
    expect(manifest.private).toBeUndefined();
    expect(manifest.type).toBe('module');
    expect(manifest.publishConfig).toEqual({ access: 'public' });
    expect(manifest.files).toEqual(
      expect.arrayContaining(['dist', 'llms.txt', 'src/prompts', 'README.md', 'package.json']),
    );
    expect(manifest.keywords).toEqual([...(manifest.keywords ?? [])].sort());
  });

  it('publishes session server, web and native entries through a closed exports map', async () => {
    const manifest = await readManifest();
    expect(Object.keys(manifest.exports ?? {})).toEqual([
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
    ]);
    expect(manifest.poWeb).toMatchObject({
      pluginId: 'approval',
      client: './dist/extensions/web.mjs',
      scopes: ['host', 'session'],
    });
    expect(manifest.poNative).toMatchObject({
      pluginId: 'approval',
      client: './dist/extensions/native.mjs',
      scopes: ['host', 'session'],
    });
    expect(manifest.poServer).toEqual({
      entry: './generated/server.ts',
      dist: './dist/extensions/server.mjs',
      scopes: ['host', 'workspace', 'session'],
      provides: { session: ['po/approval'] },
      injects: { session: ['po/headless-host'] },
      migrations: {
        version: 2,
        models: [{ name: 'approval', contract: expect.stringMatching(/^[a-f0-9]{64}$/u) }],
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
        namespaces: [{ prefix: 'agimon_ai_po_approva_e6c1ec47', dialects: ['sqlite', 'postgres'] }],
      },
      brain: {
        version: 1,
        provides: {
          session: [
            {
              name: 'po/approval',
              description:
                'Request durable human approval and register executors for approved operations in this session.',
            },
          ],
        },
      },
      contracts: { entry: './src/exports/apiContracts.ts', dist: './dist/apiContracts.mjs' },
    });
  });

  it('does not import the web SDK in the built native entry', async () => {
    const bundle = await readFile(path.join(packageDirectory, 'dist/extensions/native.mjs'), 'utf8');
    expect(bundle.match(/['"]@agimon-ai\/po-core\/web['"]/u)?.[0]).toBeUndefined();
  });
  it('re-exports the whole public surface through src/exports', () => {
    expect(Object.keys(publicSurface).sort()).toEqual([
      'APPROVAL_CONTINUATION_CONTRACT',
      'APPROVAL_CONTINUATION_SERVICE',
      'APPROVAL_PARTICIPATION_CONTRACT',
      'APPROVAL_ROOT_CONTRACT',
      'APPROVAL_ROOT_SERVICE',
      'createApprovalSession',
    ]);
  });

  it('depends on po-core through the workspace and never on the host package', async () => {
    const manifest = await readManifest();
    expect(manifest.dependencies?.['@agimon-ai/po-core']).toBe('workspace:*');
    const declared = [
      ...Object.keys(manifest.dependencies ?? {}),
      ...Object.keys(manifest.devDependencies ?? {}),
      ...Object.keys(manifest.peerDependencies ?? {}),
    ];
    expect(declared).not.toContain('@agimon-ai/po-cli');
  });

  it('ships an H1-led Help index that links the allowlisted README and code-mode guide', async () => {
    const index = await readFile(path.join(packageDirectory, 'llms.txt'), 'utf8');
    expect(index).toMatch(/^# Po Approval$/m);
    expect(index).toContain('(./README.md)');
    expect(index).toContain('(./src/prompts/codemode-how-to-approval/SKILL.md)');
    const guide = await readFile(path.join(packageDirectory, 'src/prompts/codemode-how-to-approval/SKILL.md'), 'utf8');
    expect(guide).toMatch(/^---\nname: codemode-how-to-approval\n/u);
  });
});
