// @scaffold-generated
import { access, readFile, readdir } from 'node:fs/promises';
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
  poServer?: { entry?: string; dist?: string; scopes?: string[]; contracts?: { entry: string; dist: string } };
  poWeb?: unknown;
  poNative?: unknown;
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

describe('po-calendar package contract', () => {
  it('is a public ESM package with an explicit publish allowlist', async () => {
    const manifest = await readManifest();

    expect(manifest.name).toBe('@agimon-ai/po-calendar');
    expect(manifest.private).toBeUndefined();
    expect(manifest.type).toBe('module');
    expect(manifest.publishConfig).toEqual({ access: 'public' });
    expect(manifest.files).toEqual(
      expect.arrayContaining(['dist', 'src/prompts', 'llms.txt', 'README.md', 'package.json']),
    );
    const keywords = manifest.keywords ?? [];
    expect(keywords).toEqual(
      expect.arrayContaining(['coding-agent', 'po', 'pi-coding-agent', 'typescript', 'calendar']),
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
        './locales/vi.json',
        './locales/zh-CN.json',
        './loopLaunchers',
        './calendarEvents',
        './apiContracts',
        './edge',
        './extensions/server',
        './extensions/web',
        './extensions/native',
        './package.json',
      ].sort(),
    );
    for (const entry of [
      '.',
      './loopLaunchers',
      './calendarEvents',
      './apiContracts',
      './edge',
      './extensions/server',
    ]) {
      const worker = entry === '.' || entry === './extensions/server';
      expect(conditions(exportsMap[entry])).toEqual([
        ...(worker ? ['workerd', 'edge'] : []),
        'types',
        'import',
        'require',
      ]);
      const basename = entry === '.' ? 'index' : entry.slice(2);
      const edge = { types: './dist/worker/' + basename + '.d.ts', default: './dist/worker/' + basename + '.mjs' };
      expect(exportsMap[entry]).toEqual({
        ...(worker ? { workerd: edge, edge } : {}),
        types: `./dist/${basename}.d.mts`,
        import: `./dist/${basename}.mjs`,
        require: `./dist/${basename}.cjs`,
      });
    }
    for (const platform of ['web', 'native'] as const) {
      expect(exportsMap[`./extensions/${platform}`]).toEqual({ import: `./dist/extensions/${platform}.mjs` });
      expect(manifest[platform === 'web' ? 'poWeb' : 'poNative']).toEqual({
        pluginId: 'calendar',
        channels: [],
        client: `./dist/extensions/${platform}.mjs`,
        // Global for the Calendar page (and Home's card on native), session for the dock tab.
        scopes: ['host', 'session'],
        brain: expect.objectContaining({
          version: 1,
          fills: expect.arrayContaining([
            { id: 'calendar', slot: 'page', scope: 'host', placement: 'verified' },
            { id: 'Calendar', slot: 'help.guides', scope: 'session', placement: 'verified' },
          ]),
        }),
      });
    }
    expect(exportsMap['./package.json']).toBe('./package.json');
    expect(manifest.pi).toBeUndefined();
    expect(manifest.poServer).toMatchObject({
      entry: './generated/server.ts',
      dist: './dist/extensions/server.mjs',
      scopes: ['host', 'workspace', 'session'],
      contracts: { entry: './src/exports/apiContracts.ts', dist: './dist/apiContracts.mjs' },
    });
    await expect(access(path.join(packageDirectory, 'generated/server.ts'))).resolves.toBeUndefined();
  });

  it('contributes Calendar as a dock tab, a global sidebar row and page, not a duplicate Activity card', async () => {
    const frontend = path.join(packageDirectory, 'src/extensions/workspaces/sessions/(frontend)');
    expect((await readdir(frontend)).sort()).toEqual(['_lib', 'dock', 'fill', 'tool']);
    const web = await readFile(path.join(packageDirectory, 'generated/web.ts'), 'utf8');
    expect(web).toContain("slot: 'rail', id: 'calendar'");
    expect(web).toContain("slot: 'page', id: 'calendar'");
    expect(web).toContain("slot: 'home-apps', id: 'calendar'");
    expect(web).not.toContain("slot: 'activity");
    // The phone drawer's Po menu reads the same rail slot.
    const native = await readFile(path.join(packageDirectory, 'generated/native.ts'), 'utf8');
    expect(native).toContain("slot: 'rail', id: 'calendar'");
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

  it('keeps the renamed Help guide gated and the code-mode guide pinned', async () => {
    const resourceRoot = path.join(packageDirectory, 'src/extensions/workspaces/sessions/(backend)/resource');
    const resources = await readdir(resourceRoot);
    expect(resources).toContain('help-how-to-calendar.server.ts');
    expect(resources).not.toContain('po-use-calendar.server.ts');
    const help = await readFile(path.join(resourceRoot, 'help-how-to-calendar.server.ts'), 'utf8');
    expect(help).toContain("name: 'help-how-to-calendar'");
    expect(help).toContain('when: PO_HELP_WHEN');
    expect(help).toContain("kind: 'skill'");
    expect(help.match(/src\/prompts\/help-how-to-calendar\/SKILL\.md/gu)).toHaveLength(2);
    const codeMode = await readFile(path.join(resourceRoot, 'codemode-how-to-calendar.server.ts'), 'utf8');
    expect(codeMode).toContain("name: 'codemode-how-to-calendar'");
    expect(codeMode).toContain('pinned: true');
    expect(codeMode).not.toContain('when:');
    const prompt = await readFile(path.join(packageDirectory, 'src/prompts/codemode-how-to-calendar/SKILL.md'), 'utf8');
    expect(prompt).toContain('`help-how-to-calendar`');
    expect(prompt).not.toContain('`po-use-calendar`');
  });

  it('pins matching Pi peer and development versions', async () => {
    const manifest = await readManifest();

    expect(manifest.peerDependencies?.['@earendil-works/pi-coding-agent']).toBe('1.10.0');
    expect(manifest.devDependencies?.['@earendil-works/pi-coding-agent']).toBe('1.10.0');
  });
});
