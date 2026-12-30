// @scaffold-generated
import { access, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { NATIVE_HOST_MODULE_IDS } from '@agimon-ai/po-core/native';
import { describe, expect, it } from 'vitest';

import { HELPER_SOURCE_DIRECTORY, HELPER_SOURCES } from '../../src/constants/ios';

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
  poWeb?: { pluginId?: string; client?: string; scopes?: string[]; channels?: string[] };
  poNative?: { pluginId?: string; client?: string; scopes?: string[]; channels?: string[] };
}

const packageDirectory = fileURLToPath(new URL('../..', import.meta.url));
const PROMPT_SUPPORT_DIRECTORIES = new Set(['agents', 'assets', 'references', 'scripts']);
async function readManifest(): Promise<PackageManifest> {
  return JSON.parse(await readFile(path.join(packageDirectory, 'package.json'), 'utf8')) as PackageManifest;
}

function conditions(value: unknown): string[] {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return [];
  return Object.keys(value);
}

function localMarkdownReferences(markdown: string): string[] {
  return [...markdown.matchAll(/\[[^\]]+\]\(([^)#]+)(?:#[^)]+)?\)/gu)]
    .map((match) => match[1])
    .filter((reference): reference is string => Boolean(reference) && !/^[a-z][a-z0-9+.-]*:/iu.test(reference));
}

function isPublished(files: readonly string[], relativePath: string): boolean {
  return files.some((entry) => {
    const normalizedEntry = entry.replace(/\/+$/u, '');
    return relativePath === normalizedEntry || relativePath.startsWith(`${normalizedEntry}/`);
  });
}

function frontmatterField(markdown: string, field: string): string | undefined {
  const frontmatter = /^---\r?\n(?<body>[\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(markdown)?.groups?.body;
  if (!frontmatter) return undefined;
  const value = new RegExp(`^${field}:\\s*(.+)$`, 'mu').exec(frontmatter)?.[1]?.trim();
  if (!value) return undefined;
  const quoted = /^(?<quote>['"])(?<content>.*)\k<quote>$/u.exec(value);
  return quoted?.groups?.content ?? value;
}

describe('po-ios package contract', () => {
  it('is a public ESM package with an explicit publish allowlist', async () => {
    const manifest = await readManifest();

    expect(manifest.name).toBe('@agimon-ai/po-ios');
    expect(manifest.private).toBeUndefined();
    expect(manifest.type).toBe('module');
    expect(manifest.publishConfig).toEqual({ access: 'public' });
    expect(manifest.files).toEqual(
      expect.arrayContaining([
        'dist',
        'native/sim-helper/Package.swift',
        'src/prompts',
        'llms.txt',
        'README.md',
        'package.json',
      ]),
    );
    expect(isPublished(manifest.files ?? [], 'native/sim-helper/.build/debug')).toBe(false);
    for (const source of HELPER_SOURCES)
      expect(isPublished(manifest.files ?? [], `${HELPER_SOURCE_DIRECTORY}/${source}`), source).toBe(true);
    for (const source of [
      'native/device-runner/PoRunnerUITests/Runner.swift',
      'native/device-runner/PoRunner.xcodeproj/project.pbxproj',
      'native/device-runner/PoRunner.xcodeproj/xcshareddata/xcschemes/PoRunner.xcscheme',
    ]) {
      expect(isPublished(manifest.files ?? [], source), source).toBe(true);
      await expect(access(path.join(packageDirectory, source))).resolves.toBeUndefined();
    }
    expect(isPublished(manifest.files ?? [], 'native/device-runner/PoRunner.xcodeproj/xcuserdata')).toBe(false);
    const keywords = manifest.keywords ?? [];
    expect(keywords).toEqual(expect.arrayContaining(['coding-agent', 'po', 'pi-coding-agent', 'typescript', 'ios']));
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
        './extensions/migrations.sqlite',
        './extensions/migrations.postgres',
        './extensions/models.sqlite',
        './extensions/models.postgres',
        './extensions/server',
        './extensions/web',
        './extensions/native',
        './locales/vi.json',
        './locales/zh-CN.json',
        './package.json',
      ].sort(),
    );
    for (const entry of ['.', './apiContracts', './extensions/server']) {
      expect(conditions(exportsMap[entry])).toEqual(['types', 'import', 'require']);
    }
    for (const side of ['web', 'native'] as const) {
      const client = `./dist/extensions/${side}.mjs`;
      expect(exportsMap[`./extensions/${side}`]).toEqual({ import: client });
      expect(manifest[side === 'web' ? 'poWeb' : 'poNative']).toEqual({
        brain: {
          version: 1,
          slots: expect.any(Array),
          fills: expect.any(Array),
          diagnostics: expect.any(Array),
        },
        pluginId: 'ios',
        client,
        scopes: ['host', 'session'],
        channels: ['ios_activity'],
      });
      await expect(access(path.join(packageDirectory, `generated/${side}.ts`))).resolves.toBeUndefined();
    }
    expect(manifest.pi).toBeUndefined();
    expect(manifest.poServer).toMatchObject({
      entry: './generated/server.ts',
      dist: './dist/extensions/server.mjs',
      migrations: {
        version: 2,
        namespaces: [{ prefix: 'agimon_ai_po_ios_9b001119', dialects: ['sqlite', 'postgres'] }],
        models: [{ name: 'ios', contract: expect.stringMatching(/^[a-f0-9]{64}$/) }],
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
      },
      scopes: ['host', 'workspace', 'session'],
    });
    await expect(access(path.join(packageDirectory, 'generated/server.ts'))).resolves.toBeUndefined();
  });

  it('keeps the built native entry within the native host import contract', async () => {
    const manifest = await readManifest();
    const native = await readFile(path.join(packageDirectory, manifest.poNative!.client!), 'utf8');
    const allowed = new Set<string>(NATIVE_HOST_MODULE_IDS);
    const imports = [...native.matchAll(/\b(?:from|import)\s*['"]([^'"]+)['"]/gu)].map((match) => match[1]!);
    expect(imports.filter((specifier) => !specifier.startsWith('.') && !allowed.has(specifier))).toEqual([]);
  });

  it('ships an H1-led Help index and every linked package resource', async () => {
    const manifest = await readManifest();
    const files = manifest.files ?? [];
    const index = await readFile(path.join(packageDirectory, 'llms.txt'), 'utf8');

    expect(index).toMatch(/^#\s+\S+/u);
    for (const reference of localMarkdownReferences(index)) {
      const relativePath = reference.replace(/^\.\//u, '');
      expect(isPublished(files, relativePath), relativePath).toBe(true);
      await expect(access(path.resolve(packageDirectory, relativePath)), relativePath).resolves.toBeUndefined();
    }
  });

  it('ships well-formed package Help prompts and indexes every prompt', async () => {
    const manifest = await readManifest();
    const files = manifest.files ?? [];
    const promptRoot = path.join(packageDirectory, 'src/prompts');
    const index = await readFile(path.join(packageDirectory, 'llms.txt'), 'utf8');
    const references = new Set(localMarkdownReferences(index).map((reference) => reference.replace(/^\.\//u, '')));
    const promptDirectories = await readdir(promptRoot, { withFileTypes: true });

    expect(files.filter((entry) => entry === 'src/prompts')).toHaveLength(1);
    expect(promptDirectories.length).toBeGreaterThan(0);

    for (const promptDirectory of promptDirectories) {
      expect(promptDirectory.isDirectory(), promptDirectory.name).toBe(true);
      expect(promptDirectory.name).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u);

      const promptPath = path.join(promptRoot, promptDirectory.name);
      const entries = await readdir(promptPath, { withFileTypes: true });
      const skillFiles = entries.filter((entry) => entry.isFile() && entry.name === 'SKILL.md');
      expect(skillFiles, promptDirectory.name).toHaveLength(1);

      for (const entry of entries.filter((candidate) => candidate.name !== 'SKILL.md')) {
        expect(entry.isDirectory(), `${promptDirectory.name}/${entry.name}`).toBe(true);
        expect(PROMPT_SUPPORT_DIRECTORIES.has(entry.name), `${promptDirectory.name}/${entry.name}`).toBe(true);
      }

      const skill = await readFile(path.join(promptPath, 'SKILL.md'), 'utf8');
      expect(frontmatterField(skill, 'name')).toBe(promptDirectory.name);
      expect(frontmatterField(skill, 'description')?.trim().length ?? 0).toBeGreaterThan(0);
      expect(references).toContain(`src/prompts/${promptDirectory.name}/SKILL.md`);
    }
  });

  it('pins matching Pi peer and development versions', async () => {
    const manifest = await readManifest();

    expect(manifest.peerDependencies?.['@earendil-works/pi-coding-agent']).toBe('1.10.0');
    expect(manifest.devDependencies?.['@earendil-works/pi-coding-agent']).toBe('1.10.0');
  });

  it('keys the helper build on every Swift source it ships', async () => {
    const root = path.join(packageDirectory, HELPER_SOURCE_DIRECTORY);
    const entries = await readdir(root, { recursive: true, withFileTypes: true });
    const swift = entries
      .filter((entry) => entry.isFile() && entry.name.endsWith('.swift'))
      .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)))
      .filter((file) => !file.startsWith('.build'))
      .sort();
    expect(swift).toEqual([...HELPER_SOURCES].sort());
  });
});
