import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import { gzipSync } from 'node:zlib';

import { marketplaceSnapshotPath, pluginDirectoryForSource, type NpmPluginSource } from '@agimon-ai/po-config/domains';
import { archiveIntegrity } from '@agimon-ai/po-core/verifiedArchive';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, expect, it, vi } from 'vitest';

import { packageTar } from '../fixtures/archiveBytes';

vi.mock(
  '../../src/services/pluginMaterializer/index',
  async () => import('../../src/services/pluginMaterializer/index.edge'),
);
import { materializePluginEntries } from '../../src/services/pluginMaterializer/index.edge';
import { setPluginEnabled } from '../../src/services/pluginSettings';

const path = createNodePlatform().path;

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

function archive(files: Record<string, string>) {
  return gzipSync(packageTar(files));
}

async function setup(extra: Record<string, string> = {}) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'po-edge-agents-'));
  roots.push(home);
  await fs.mkdir(path.join(home, '.po'), { recursive: true });
  await fs.writeFile(path.join(home, '.po/config.yaml'), 'marketplace:\n  url: https://disk.example.test\n');
  const bytes = archive({
    'package.json': '{"name":"@author/agent","version":"1.0.0"}',
    '.claude-plugin/plugin.json': '{"name":"agent"}',
    'skills/example/SKILL.md': '---\nname: example\ndescription: Test skill\n---\nHello',
    'agents/reviewer.md': '---\nname: reviewer\ndescription: Review\n---\nReview carefully',
    'README.md': 'A description mentioning hooks and MCP is not an executable declaration.',
    'src/index.js': 'export default {};',
    ...extra,
  });
  const source: NpmPluginSource = {
    type: 'npm',
    package: '@author/agent',
    version: '1.0.0',
    registry: 'https://po.example.test/registry',
    integrity: await archiveIntegrity(bytes),
  };
  const platform = createNodePlatform();
  const directory = pluginDirectoryForSource(source, path.join(home, '.po'), platform.path);
  const entry = { name: 'agent@po', directory, source };
  const request = vi.fn(async () => new Response(bytes));
  const options = {
    path: platform.path,
    readOrigin: async () => 'https://po.example.test',
    fs: platform.env(home),
    homeDirectory: home,
    environment: {},
    fetch: request,
  };
  return { home, bytes, entry, directory, options, request };
}

it('materializes only verified text resources and reuses verified cache offline', async () => {
  const f = await setup();
  await materializePluginEntries([f.entry], f.options);
  expect(await fs.readFile(path.join(f.directory, 'skills/example/SKILL.md'), 'utf8')).toContain('Hello');
  expect(await fs.readFile(path.join(f.directory, 'agents/reviewer.md'), 'utf8')).toContain('Review carefully');
  for (const name of ['README.md', 'src/index.js'])
    await expect(fs.access(path.join(f.directory, name))).rejects.toThrow();
  await materializePluginEntries([f.entry], {
    ...f.options,
    fetch: vi.fn(() => {
      throw new Error('offline');
    }),
  });
  expect(f.request).toHaveBeenCalledTimes(1);
});

it('rejects changed archives before creating resources', async () => {
  const f = await setup();
  await expect(
    materializePluginEntries([f.entry], {
      ...f.options,
      fetch: async () => new Response(archive({ 'package.json': '{}' })),
    }),
  ).rejects.toThrow('integrity');
  await expect(fs.access(f.directory)).rejects.toThrow();
});

it('revalidates cache and repairs altered resource text, but rejects a tampered archive', async () => {
  const f = await setup();
  await materializePluginEntries([f.entry], f.options);
  await fs.writeFile(path.join(f.directory, 'skills/example/SKILL.md'), 'tampered');
  await materializePluginEntries([f.entry], f.options);
  expect(await fs.readFile(path.join(f.directory, 'skills/example/SKILL.md'), 'utf8')).toContain('Hello');
  await fs.writeFile(path.join(f.directory, '.po-cloud-archive'), btoa('bad'));
  await expect(materializePluginEntries([f.entry], f.options)).rejects.toThrow('integrity');
});

it('rejects unadmitted registries and oversized text with actionable limits', async () => {
  const f = await setup();
  await expect(
    materializePluginEntries(
      [{ ...f.entry, source: { ...f.entry.source, registry: 'https://untrusted.example/registry' } }],
      f.options,
    ),
  ).rejects.toThrow('not admitted');
  const large = await setup({ 'skills/large/SKILL.md': 'x'.repeat(256 * 1024 + 1) });
  await expect(materializePluginEntries([large.entry], large.options)).rejects.toThrow('oversized');
});

it('never shares cache files between two owner filesystems', async () => {
  const a = await setup();
  const b = await setup();
  await materializePluginEntries([a.entry], a.options);
  await expect(fs.access(b.directory)).rejects.toThrow();
  await materializePluginEntries([b.entry], b.options);
  await fs.rm(a.directory, { recursive: true });
  expect(await fs.readFile(path.join(b.directory, 'agents/reviewer.md'), 'utf8')).toContain('Review carefully');
});

it('passes local entries unchanged and refuses unpinned, git and unbound remote installs', async () => {
  const local = { directory: '/local', name: 'local', source: { type: 'local' as const, path: '/local' } };
  expect(await materializePluginEntries([local])).toEqual([local]);
  const f = await setup();
  await expect(materializePluginEntries([f.entry])).rejects.toThrow('pinned npm');
  await expect(materializePluginEntries([f.entry], { ...f.options, homeDirectory: undefined })).rejects.toThrow(
    'home directory',
  );
  await expect(materializePluginEntries([{ ...f.entry, directory: '/wrong' }], f.options)).rejects.toThrow(
    'does not match',
  );
});

it.each(['hooks/hooks.json', '.mcp.json', 'codemode/script.ts'])(
  'rejects unsupported %s before materializing any resources',
  async (name) => {
    const f = await setup({ [name]: '{}' });
    await expect(materializePluginEntries([f.entry], f.options)).rejects.toThrow('skills-and-agents-only release');
    await expect(fs.access(f.directory)).rejects.toThrow();
  },
);

it('rejects a manifest with executable declarations, not descriptive Markdown', async () => {
  const f = await setup({ '.claude-plugin/plugin.json': '{"name":"agent","mcpServers":".mcp.json"}' });
  await expect(materializePluginEntries([f.entry], f.options)).rejects.toThrow('manifest declares');
  const descriptive = await setup({ 'skills/hooks/SKILL.md': 'A harmless reference to hooks.' });
  await materializePluginEntries([descriptive.entry], descriptive.options);
  expect(await fs.readFile(path.join(descriptive.directory, 'skills/hooks/SKILL.md'), 'utf8')).toContain('harmless');
});

it('enforces compressed, file-count and total-resource bounds', async () => {
  const f = await setup({
    'skills/a/SKILL.md': randomBytes(250 * 1024).toString('hex'),
    'skills/b/SKILL.md': randomBytes(250 * 1024).toString('hex'),
  });
  await expect(materializePluginEntries([f.entry], f.options)).rejects.toThrow('size limit');
  const many = await setup(
    Object.fromEntries(Array.from({ length: 257 }, (_, i) => [`skills/s${i}/SKILL.md`, 'text'])),
  );
  await expect(materializePluginEntries([many.entry], many.options)).rejects.toThrow('Too many');
});

it('leaves prior selection unchanged when an unsupported cloud package is enabled', async () => {
  const f = await setup({ 'hooks/hooks.json': '{}' });
  const origin = 'https://po.example.test';
  await fs.mkdir(path.join(f.home, '.po'), { recursive: true });
  await fs.writeFile(path.join(f.home, '.po/config.yaml'), `marketplace:\n  url: ${origin}\n`);
  const snapshot = marketplaceSnapshotPath(f.home, {}, origin, f.options.path);
  await fs.mkdir(path.dirname(snapshot), { recursive: true });
  await fs.writeFile(
    snapshot,
    JSON.stringify({
      origin,
      document: {
        version: 1,
        marketplace: {
          name: 'po',
          plugins: [
            {
              name: 'agent',
              source: {
                source: 'npm',
                package: f.entry.source.package,
                version: f.entry.source.version,
                integrity: f.entry.source.integrity,
              },
            },
          ],
        },
      },
    }),
  );
  const selection = path.join(f.home, '.po/domains.yaml');
  const before = 'plugins:\n  disabled: [agent@po]\n';
  await fs.writeFile(selection, before);
  const request = vi.spyOn(globalThis, 'fetch').mockImplementation(f.request);
  try {
    await expect(setPluginEnabled(f.options, 'agent@po', true)).rejects.toThrow('skills-and-agents-only');
    expect(await fs.readFile(selection, 'utf8')).toBe(before);
  } finally {
    request.mockRestore();
  }
});

it('rechecks sibling authority before repairing mutable projections from warm content', async () => {
  const f = await setup();
  const { makePluginContent } = await import('../../src/services/pluginMaterializer/content');
  const options = { ...f.options, content: makePluginContent() };
  await materializePluginEntries([f.entry], options);
  await materializePluginEntries([f.entry], options);
  const skill = path.join(f.directory, 'skills/example/SKILL.md');
  await fs.writeFile(skill, 'changed');
  await expect(materializePluginEntries([f.entry], { ...options, readOrigin: async () => null })).rejects.toThrow(
    'authority',
  );
  expect(await fs.readFile(skill, 'utf8')).toBe('changed');
  await materializePluginEntries([f.entry], options);
  expect(await fs.readFile(skill, 'utf8')).toContain('Hello');
});
