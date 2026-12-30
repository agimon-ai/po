import { existsSync, globSync, readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

type JsonRecord = Record<string, unknown>;

/** Release bumps rewrite the manifest version, so assert its shape rather than a fixed value. */
const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;

const PACKAGE_ROOT = resolve(import.meta.dirname, '..');
const PACKAGE_MANIFEST = JSON.parse(readFileSync(resolve(PACKAGE_ROOT, 'package.json'), 'utf8')) as JsonRecord;
const PROJECT_CONFIG = readFileSync(resolve(PACKAGE_ROOT, 'project.json'), 'utf8');
const CONFIG_FILES = ['tsdown.config.ts', 'tsconfig.json', 'vitest.config.ts', 'po-lint.config.yaml'];
const HELP_INDEX = 'llms.txt';
const PACKAGE_README = 'README.md';
const PROMPTS_ROOT = 'src/prompts';
const EXPORT_SUBPATHS = [
  '.',
  './extensions/native',
  './extensions/server',
  './extensions/web',
  './locales/vi.json',
  './locales/zh-CN.json',
  './package.json',
  // Types and contract constants only, for the cloud host that binds its own WorkflowHost.
  './testing',
  './workflowHost',
];

function objectValue(value: unknown): JsonRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a JSON object.');
  return value as JsonRecord;
}

function dependencyNames(value: unknown): string[] {
  return Object.keys(objectValue(value));
}

function localMarkdownReferences(markdown: string): string[] {
  return [...markdown.matchAll(/\[[^\]]+\]\(([^)#]+)(?:#[^)]+)?\)/gu)]
    .map((match) => match[1])
    .filter((reference): reference is string => Boolean(reference) && !/^[a-z][a-z0-9+.-]*:/iu.test(reference));
}

function isAllowlisted(files: readonly string[], relativePath: string): boolean {
  return files.some((entry) => relativePath === entry || relativePath.startsWith(`${entry}/`));
}

describe('@agimon-ai/po-workflow package shape', () => {
  it('keeps the publishable package identity', () => {
    expect(PACKAGE_MANIFEST.name).toBe('@agimon-ai/po-workflow');
    expect(PACKAGE_MANIFEST.private).toBeUndefined();
    expect(PACKAGE_MANIFEST.version).toMatch(SEMVER_PATTERN);
  });

  it('declares the shared Po UI and exact Effect runtime without retaining rig packages', () => {
    expect(dependencyNames(PACKAGE_MANIFEST.dependencies)).toContain('@agimon-ai/po-ui');
    expect(objectValue(PACKAGE_MANIFEST.dependencies)['effect']).toBe('4.2.1');
    expect(objectValue(PACKAGE_MANIFEST.dependencies)['@deepseek-ai/cordis']).toBeUndefined();
    expect(objectValue(PACKAGE_MANIFEST.devDependencies)['@earendil-works/pi-coding-agent']).toBe('1.10.0');
    expect(objectValue(PACKAGE_MANIFEST.peerDependencies)['@earendil-works/pi-coding-agent']).toBe('1.10.0');
    expect(dependencyNames(PACKAGE_MANIFEST.dependencies).some((name) => name.startsWith('@agimonai/rig-'))).toBe(
      false,
    );
    expect(dependencyNames(PACKAGE_MANIFEST.devDependencies).some((name) => name.startsWith('@agimonai/rig-'))).toBe(
      false,
    );
  });

  it('keeps Zod consumer-supplied across every publishable workspace package', () => {
    const root = resolve(PACKAGE_ROOT, '../../..');
    const manifests = globSync(['packages/*/*/package.json', 'layers/*/*/package.json'], { cwd: root });
    expect(manifests.length).toBeGreaterThan(0);
    for (const file of manifests) {
      const manifest = JSON.parse(readFileSync(resolve(root, file), 'utf8')) as {
        private?: boolean;
        dependencies?: Record<string, string>;
        optionalDependencies?: Record<string, string>;
        peerDependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      if (manifest.private) continue;
      expect(manifest.dependencies?.zod, file).toBeUndefined();
      expect(manifest.optionalDependencies?.zod, file).toBeUndefined();
      if (manifest.devDependencies?.zod || manifest.peerDependencies?.zod) {
        expect(manifest.peerDependencies?.zod, file).toMatch(/^\^4\.\d+\.\d+$/u);
        expect(manifest.devDependencies?.zod, file).toBeDefined();
      }
    }
  });

  it('uses package-local configuration and the Po extension source template', () => {
    expect(objectValue(PACKAGE_MANIFEST.exports)).toEqual(
      expect.objectContaining({
        '.': expect.anything(),
        './extensions/server': expect.anything(),
        './package.json': expect.anything(),
      }),
    );
    expect(PROJECT_CONFIG).toContain('"sourceTemplate": "po-extension"');
    for (const file of CONFIG_FILES) {
      expect(readFileSync(resolve(PACKAGE_ROOT, file), 'utf8')).not.toMatch(/@agimon-ai\/rig-/);
    }
  });

  it('declares a closed built export surface with no Pi entry', () => {
    const exports = objectValue(PACKAGE_MANIFEST.exports);
    expect(Object.keys(exports).sort()).toEqual([...EXPORT_SUBPATHS].sort());
    expect(exports).not.toHaveProperty('./*');

    const serializedExports = JSON.stringify(exports);
    expect(serializedExports).toContain('.mjs');
    expect(serializedExports).toContain('.cjs');
    expect(serializedExports).toMatch(/\.d\.[cm]?ts/);

    expect(PACKAGE_MANIFEST).not.toHaveProperty('pi');
    expect(PACKAGE_MANIFEST.poServer).toMatchObject({
      contracts: { entry: './src/exports/apiContracts.ts', dist: './dist/apiContracts.mjs' },
      entry: './generated/server.ts',
      dist: './dist/extensions/server.mjs',
      scopes: ['host', 'workspace', 'session'],
      // Workflow contracts are published from the roots' values with scope.provide, so the manifest
      // lists only what the roots wait for.
      injects: {
        host: ['po/fs', 'po/host-runtime', 'po/host-process'],
        workspace: ['po/fs', 'po/host-runtime', 'po/host-process'],
        session: [
          'po/fs',
          'po/host-runtime',
          'po/host-process',
          'po/headless-host',
          'po/session-files',
          'po/async-context',
          'po/workflow-definitions',
        ],
      },
    });
    const brainProvides = (
      PACKAGE_MANIFEST.poServer as {
        brain: { version: number; provides: Record<string, { name: string; description: string }[]> };
      }
    ).brain;
    expect(brainProvides.version).toBe(1);
    for (const entries of Object.values(brainProvides.provides)) {
      for (const entry of entries) expect(entry.description.trim().length).toBeGreaterThan(0);
    }
    expect(exports['./extensions/server']).toEqual({
      types: './dist/extensions/server.d.mts',
      import: './dist/extensions/server.mjs',
      require: './dist/extensions/server.cjs',
    });
    expect(exports).not.toHaveProperty('./extensions/dispatcher');
    expect(readFileSync(resolve(PACKAGE_ROOT, 'tsdown.config.ts'), 'utf8')).not.toContain('extensions/dispatcher');
    expect(readFileSync(resolve(PACKAGE_ROOT, 'src/exports/index.ts'), 'utf8')).not.toMatch(
      /registerWorkflow(?:Dispatcher)?Extension/u,
    );
  });

  it('ships exactly the four workflow guides', () => {
    const prompts = resolve(PACKAGE_ROOT, PROMPTS_ROOT);
    expect(readdirSync(prompts).sort()).toEqual([
      'codemode-how-to-workflow',
      'codemode-how-to-workflow-admin',
      'help-how-to-workflow',
      'help-how-to-workflow-settings',
    ]);
    for (const name of readdirSync(prompts)) {
      expect(existsSync(resolve(prompts, name, 'SKILL.md'))).toBe(true);
    }
  });

  it('ships an H1-led Help index and every linked package resource', () => {
    const files = PACKAGE_MANIFEST.files as string[];
    const index = readFileSync(resolve(PACKAGE_ROOT, HELP_INDEX), 'utf8');

    expect(index).toMatch(/^#\s+\S+/u);
    expect(files).toEqual(expect.arrayContaining([HELP_INDEX, PACKAGE_README, PROMPTS_ROOT]));
    for (const reference of localMarkdownReferences(index)) {
      const relativePath = reference.replace(/^\.\//u, '');
      expect(isAllowlisted(files, relativePath), relativePath).toBe(true);
      expect(existsSync(resolve(PACKAGE_ROOT, relativePath)), relativePath).toBe(true);
    }
  });

  it('keeps idea files out of the published allowlist', () => {
    for (const entry of PACKAGE_MANIFEST.files as string[]) {
      expect(entry).not.toContain('ideas');
      expect(entry).not.toMatch(/\.pen$/);
    }
  });
});
