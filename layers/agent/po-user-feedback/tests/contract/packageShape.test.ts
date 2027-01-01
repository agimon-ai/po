import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import bundles from '../../generated/migrations';

interface PackageManifest {
  name: string;
  private?: boolean;
  type?: string;
  files?: string[];
  exports?: Record<string, unknown>;
  dependencies?: Record<string, string>;
  publishConfig?: { access?: string };
  peerDependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  pi?: { extensions?: string[] };
  poWeb?: unknown;
  poServer?: unknown;
  poNative?: { pluginId: string; channels: string[]; client: string; scopes: string[] };
}

const packageDirectory = fileURLToPath(new URL('../..', import.meta.url));

async function readManifest(): Promise<PackageManifest> {
  return JSON.parse(await readFile(path.join(packageDirectory, 'package.json'), 'utf8')) as PackageManifest;
}

function conditions(value: unknown): string[] {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return [];
  return Object.keys(value);
}

describe('po-user-feedback package contract', () => {
  it('generates both dismissal routes without exporting another transport contract', async () => {
    const read = (file: string) => readFile(path.join(packageDirectory, file), 'utf8');
    const generated = await read('generated/server.ts');
    expect(generated).toContain('extensions/(backend)/method/dismiss.server');
    expect(generated).toContain('extensions/workspaces/sessions/(backend)/method/dismiss.server');
    expect(await read('src/exports/apiContracts.ts')).not.toContain('dismiss');
  });
  it('is a public package with an explicit publish allowlist', async () => {
    const manifest = await readManifest();

    expect(manifest.name).toBe('@agimon-ai/po-user-feedback');
    expect(manifest.private).toBeUndefined();
    expect(manifest.type).toBe('module');
    expect(manifest.publishConfig).toEqual({ access: 'public' });
    expect(manifest.files).toEqual(expect.arrayContaining(['dist', 'README.md', 'LICENSE', 'package.json']));
  });

  it('keeps closed ESM, CJS, declaration, and native exports', async () => {
    const manifest = await readManifest();
    const exportsMap = manifest.exports ?? {};

    expect(Object.keys(exportsMap)).toEqual([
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
      './testing',
      './package.json',
    ]);
    expect(Object.keys(exportsMap)).not.toContain('./*');
    for (const subpath of ['.', './extensions/server', './testing']) {
      expect(conditions(exportsMap[subpath])).toEqual(['types', 'import', 'require']);
    }
    expect(exportsMap['./extensions/native']).toEqual({ import: './dist/extensions/native.mjs' });
    expect(manifest.poNative).toEqual({
      brain: {
        version: 1,
        slots: [{ name: 'activity.feedback', scope: 'host', parent: 'activity', kind: 'component' }],
        fills: [
          { id: 'feedback', slot: 'activity.feedback', scope: 'host', placement: 'verified' },
          { id: 'feedback', slot: 'home-attention', scope: 'host', placement: 'verified' },
          { id: 'Questions', slot: 'help.guides', scope: 'session', placement: 'verified' },
        ],
        diagnostics: [
          'activity.feedback: parent activity unavailable locally (may be supplied by host or another package)',
        ],
      },
      pluginId: 'ask-user',
      channels: ['feedback_activity'],
      client: './dist/extensions/native.mjs',
      scopes: ['host', 'session'],
    });
    expect(manifest.poWeb).toEqual({ ...manifest.poNative, client: './dist/extensions/web.mjs' });
    expect(manifest.poServer).toEqual({
      migrations: {
        version: 2,
        models: [{ name: 'feedback', contract: expect.stringMatching(/^[a-f0-9]{64}$/) }],
        dialects: Object.fromEntries(
          ['sqlite', 'postgres'].map((dialect) => [
            dialect,
            {
              models: './dist/extensions/models.' + dialect + '.mjs',
              migrations: './dist/extensions/migrations.' + dialect + '.mjs',
              checksums: [expect.stringMatching(/^[a-f0-9]{64}$/)],
            },
          ]),
        ),
        namespaces: [{ prefix: bundles[0].prefix, dialects: ['sqlite', 'postgres'] }],
      },
      entry: './generated/server.ts',
      dist: './dist/extensions/server.mjs',
      scopes: ['host', 'workspace', 'session'],
      contracts: { entry: './src/exports/apiContracts.ts', dist: './dist/apiContracts.mjs' },
      brain: {
        version: 1,
        provides: {
          host: [
            {
              name: 'po/feedback-root',
              description: 'The host feedback queue that keeps durable User Feedback cards for every session.',
            },
            {
              name: 'po/feedback-wait',
              description: 'Read complete pending feedback facts at wake placement.',
            },
            {
              name: 'po/legacy-blocker-source',
              description: 'Project feedback-owned blockers and close them when their objective finishes.',
            },
          ],
          session: [
            {
              name: 'po/user-feedback',
              description: 'Save and withdraw durable User Feedback cards for this session.',
            },
          ],
        },
      },
      provides: {
        host: ['po/feedback-root', 'po/feedback-wait', 'po/legacy-blocker-source'],
        session: ['po/user-feedback'],
      },
      injects: {
        host: ['po/server-host', 'po/server-scope'],
        session: ['po/server-host', 'po/server-scope', 'po/headless-host'],
      },
    });
    expect(manifest.pi).toBeUndefined();
    expect(await readFile(path.join(packageDirectory, 'src/exports/index.ts'), 'utf8')).not.toContain(
      'registerUserFeedbackExtension',
    );
    expect(
      await readFile(
        path.join(packageDirectory, 'src/extensions/workspaces/sessions/(backend)/root.server.ts'),
        'utf8',
      ),
    ).not.toMatch(/Symbol\.for|installed-hosts|WeakSet/u);
  });

  it('has no Juicesharp dependency and pins the Pi boundary', async () => {
    const manifest = await readManifest();

    expect(Object.keys(manifest.dependencies ?? {}).some((name) => name.startsWith('@juicesharp/'))).toBe(false);
    expect(manifest.dependencies).toMatchObject({
      '@agimon-ai/po-core': 'workspace:*',
      typebox: '1.4.9',
    });
    for (const packageName of ['@earendil-works/pi-coding-agent']) {
      expect(manifest.peerDependencies?.[packageName]).toBe('1.10.0');
      expect(manifest.devDependencies?.[packageName]).toBe('1.10.0');
    }
  });
});
