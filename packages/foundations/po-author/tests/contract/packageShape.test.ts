import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { PoHeadlessResource } from '@agimon-ai/po-core/headless';
import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { PO_PACKAGE_RESOURCE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { nodePackageResource } from '@agimon-ai/po-host-node/packageResource';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import helpGuideFile from '../../src/extensions/workspaces/sessions/(backend)/resource/help-how-to-author.server';
import { createAuthorGuides } from '../../src/services/authorGuides';
import { createAuthorService } from '../../src/services/authorService';

const helpGuide = Effect.runSync(
  Effect.provideService(helpGuideFile.make, PO_PACKAGE_RESOURCE_CONTRACT, nodePackageResource),
);

const packageDirectory = fileURLToPath(new URL('../..', import.meta.url));
const resourceDirectory = path.join(packageDirectory, 'src/extensions/workspaces/sessions/(backend)/resource');
const TYPE_GUIDES = ['text', 'markdown', 'html', 'slides', 'csv', 'xlsx', 'pptx', 'image', 'story-preview'] as const;
const GUIDE_NAMES = [
  'codemode-how-to-author',
  ...TYPE_GUIDES.map((type) => `codemode-how-to-author-${type}`),
  'help-how-to-author',
] as const;

/** The base guide the guide service discloses while a canvas is open. */
async function baseGuide(): Promise<PoHeadlessResource> {
  const live: PoHeadlessResource[] = [];
  const service = createAuthorService({ open: vi.fn(), describe: vi.fn(), execute: vi.fn() });
  const guides = createAuthorGuides(
    { registerResource: (resource) => (live.push(resource), { dispose() {} }), registerHook: () => ({ dispose() {} }) },
    service,
    nodePackageResource,
  );
  service.changed([{ alias: 'notes', path: 'notes.md' }]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  guides.dispose();
  return live.find((resource) => resource.name === 'codemode-how-to-author')!;
}

async function exists(file: string): Promise<boolean> {
  return await access(file).then(
    () => true,
    () => false,
  );
}

interface PackageManifest {
  name: string;
  private?: boolean;
  type?: string;
  files?: string[];
  keywords?: string[];
  exports?: Record<string, unknown>;
  publishConfig?: { access?: string };
  poServer?: { entry?: string; dist?: string; scopes?: string[] };
  poWeb?: { pluginId?: string; channels?: string[]; client?: string; hub?: { entry?: string } };
}

async function manifest(): Promise<PackageManifest> {
  return JSON.parse(await readFile(path.join(packageDirectory, 'package.json'), 'utf8')) as PackageManifest;
}

describe('po-author package contract', () => {
  it('pins the namespace guide without a mode gate, disclosed at runtime instead of a static route', async () => {
    expect(await exists(path.join(resourceDirectory, 'codemode-how-to-author.server.ts'))).toBe(false);
    const guide = await baseGuide();
    expect(guide).toMatchObject({ name: 'codemode-how-to-author', kind: 'skill', pinned: true });
    expect('when' in guide).toBe(false);
    expect(await guide.read({} as never)).toBe(await readFile(guide.path!, 'utf8'));
    const body = await guide.read({} as never);
    expect(body).not.toContain('po-use-author');
    expect(body).not.toContain('Author mode');
  });

  it('ships one guide per capable canvas type, each named for its folder and linked from llms.txt', async () => {
    const llms = await readFile(path.join(packageDirectory, 'llms.txt'), 'utf8');
    for (const name of GUIDE_NAMES) {
      const body = await readFile(path.join(packageDirectory, 'src/prompts', name, 'SKILL.md'), 'utf8');
      expect(body.match(/^---\nname: ([^\n]+)\n/u)?.[1], name).toBe(name);
      expect(body, name).not.toContain('\u2014');
      expect(llms, name).toContain(`./src/prompts/${name}/SKILL.md`);
    }
    for (const type of ['video', 'pdf', 'opaque']) {
      expect(await exists(path.join(packageDirectory, 'src/prompts', `codemode-how-to-author-${type}`))).toBe(false);
    }
  });

  it('retires the mode-gated Author workflow skill', async () => {
    expect(await exists(path.join(packageDirectory, 'src/prompts/po-use-author'))).toBe(false);
    expect(await exists(path.join(resourceDirectory, 'po-use-author.server.ts'))).toBe(false);
    expect(await readFile(path.join(packageDirectory, 'llms.txt'), 'utf8')).not.toContain('po-use-author');
  });

  it('keeps the extension guide searchable behind Help mode', async () => {
    expect(helpGuide).toMatchObject({ name: 'help-how-to-author', kind: 'skill', when: PO_HELP_WHEN });
    expect('pinned' in helpGuide).toBe(false);
    expect(await helpGuide.read()).toBe(await readFile(helpGuide.path!, 'utf8'));
  });

  it('is a public ESM package with closed entries', async () => {
    const value = await manifest();
    expect(value.name).toBe('@agimon-ai/po-author');
    expect(value.private).toBeUndefined();
    expect(value.type).toBe('module');
    expect(value.publishConfig).toEqual({ access: 'public' });
    expect(value.keywords).toEqual(
      expect.arrayContaining([
        'authoring',
        'coding-agent',
        'po',
        'pi-coding-agent',
        'pi-extension',
        'pi-package',
        'typescript',
      ]),
    );
    expect(Object.keys(value.exports ?? {})).toEqual([
      '.',
      './authorFacade',
      './extensions/native',
      './extensions/server',
      './extensions/web',
      './locales/vi.json',
      './locales/zh-CN.json',
      './package.json',
    ]);
    expect(value).not.toHaveProperty('pi');
  });

  it('declares matching server plugin and web entries', async () => {
    const value = await manifest();
    expect('poApi' in value).toBe(false);
    expect(value.poServer).toEqual({
      contracts: { entry: './src/exports/apiContracts.ts', dist: './dist/apiContracts.mjs' },
      entry: './generated/server.ts',
      dist: './dist/extensions/server.mjs',
      scopes: ['host', 'workspace', 'session'],
      brain: {
        version: 1,
        provides: {
          session: [
            {
              name: 'po/author',
              description: 'Author canvases: open, describe, call, and canvas types other plugins add.',
            },
          ],
        },
      },
      provides: { session: ['po/author'] },
    });
    expect(value.poWeb).toMatchObject({
      pluginId: 'author',
      channels: ['author_webmcp'],
      client: './dist/extensions/web.mjs',
    });
    expect(value.poWeb?.hub).toBeUndefined();
    expect(value.files).toEqual(expect.arrayContaining(['dist', 'src/prompts', 'llms.txt', 'README.md']));
    expect(value.files).not.toContain('src/web');
  });
});
