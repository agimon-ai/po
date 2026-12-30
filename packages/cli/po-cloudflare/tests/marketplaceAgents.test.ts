import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

import {
  marketplaceSnapshotPath,
  pluginDirectoryForSource,
  resolvePluginEntriesAsync,
  type NpmPluginSource,
} from '@agimon-ai/po-config/domains';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { archiveIntegrity } from '@agimon-ai/po-core/verifiedArchive';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock(
  '@agimon-ai/po-domain/plugins',
  async () => import('../../../foundations/po-domain/src/services/pluginMaterializer/index.edge'),
);
import { cloudAgentRoutes, cloudAgentSnapshot, refreshCloudAgentCatalog } from '../src/composition/marketplaceAgents';

const platform = createNodePlatform();

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});
const origin = 'https://po.example.test';

async function owner() {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'po-owner-agents-'));
  roots.push(home);
  await fs.mkdir(path.join(home, '.po'), { recursive: true });
  await fs.writeFile(path.join(home, '.po/config.yaml'), `marketplace:\n  url: ${origin}\n`);
  const blocks: Buffer[] = [];
  for (const [name, text] of Object.entries({
    'package.json': '{"name":"@author/agent","version":"1.0.0"}',
    'skills/demo/SKILL.md': '---\nname: demo\ndescription: Demo\n---\nApproved skill',
    'agents/demo.md': '---\nname: demo\ndescription: Demo agent\n---\nApproved agent',
  })) {
    const content = Buffer.from(text);
    const header = Buffer.alloc(512);
    header.write(`package/${name}`);
    header.write('0000644\0', 100);
    header.write(`${content.length.toString(8).padStart(11, '0')}\0`, 124);
    header.fill(32, 148, 156);
    header.write('0', 156);
    header.write(
      `${header
        .reduce((sum: number, byte: number) => sum + byte, 0)
        .toString(8)
        .padStart(6, '0')}\0 `,
      148,
    );
    blocks.push(header, content, Buffer.alloc((512 - (content.length % 512)) % 512));
  }
  const bytes = gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
  const source: NpmPluginSource = {
    type: 'npm',
    package: '@author/agent',
    version: '1.0.0',
    integrity: await archiveIntegrity(bytes),
    registry: `${origin}/registry`,
  };
  const directory = pluginDirectoryForSource(source, path.join(home, '.po'), platform.path);
  const document = {
    version: 1,
    pluginCatalog: { packageTiers: {}, layers: [] },
    marketplace: {
      name: 'po',
      plugins: [
        {
          name: 'agent',
          source: { source: 'npm', package: source.package, version: source.version, integrity: source.integrity },
        },
      ],
    },
  };
  const snapshot = marketplaceSnapshotPath(home, {}, origin, platform.path);
  await fs.mkdir(path.dirname(snapshot), { recursive: true });
  await fs.writeFile(snapshot, JSON.stringify({ origin, document }));
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(directory, '.po-cloud-archive'), bytes.toString('base64'));
  await fs.writeFile(path.join(home, '.po', 'domains.yaml'), 'plugins:\n  standalone: [agent@po]\n');
  return { home, directory, document, io: platform.env(home) };
}

it('snapshots only selected verified resources and never leaks another owner', async () => {
  const a = await owner();
  const b = await owner();
  await fs.writeFile(path.join(b.home, '.po', 'domains.yaml'), '{}');
  const first = await cloudAgentSnapshot(a.io, a.home, platform.path);
  const second = await cloudAgentSnapshot(b.io, b.home, platform.path);
  expect(first.files[path.join(a.directory, 'skills/demo/SKILL.md')]).toContain('Approved skill');
  expect(first.agents).toEqual([{ directory: path.join(a.directory, 'agents'), domains: [], standalone: true }]);
  expect(Object.keys(second.files).some((name) => name.startsWith(a.directory) || name.startsWith(b.directory))).toBe(
    false,
  );
  const routes = cloudAgentRoutes(first);
  const route = routes.find((item) => item.root === a.directory)!;
  await expect(
    route.rows.put(path.join(a.directory, 'skills/demo/SKILL.md'), 'file', new Uint8Array()),
  ).rejects.toThrow('read-only');
  expect(await route.rows.get(path.join(b.directory, 'skills/demo/SKILL.md'))).toBeUndefined();
});

it('projects private text resources into read-only selection without granting paths execution authority', async () => {
  const a = await owner();
  const hash = 'a'.repeat(64);
  const resource = {
    name: '@team/private',
    version: '1.2.3',
    sha256: hash,
    files: {
      'skills/private/SKILL.md': '---\nname: private\ndescription: private\n---\nApproved',
      'agents/private.md': 'Review',
    },
  };
  const snapshot = await cloudAgentSnapshot(a.io, a.home, platform.path, [resource]);
  const directory = path.join(a.home, '.po/org-agent-resources', hash);
  expect(snapshot.roots).toContain(directory);
  expect(snapshot.agents).toContainEqual({ directory: path.join(directory, 'agents'), domains: [], standalone: true });
  expect(snapshot.files[path.join(directory, '.claude-plugin/plugin.json')]).toBe(
    JSON.stringify({ name: resource.name, version: resource.version }),
  );
  const route = cloudAgentRoutes(snapshot).find((item) => item.root === directory)!;
  expect(await route.rows.get(path.join(directory, '.mcp.json'))).toBeUndefined();
  expect(await route.rows.get(path.join(directory, 'hooks/hooks.json'))).toBeUndefined();
  await expect(
    route.rows.put(path.join(directory, 'skills/private/SKILL.md'), 'file', new Uint8Array()),
  ).rejects.toThrow('read-only');
  // Materialize the session projection only to exercise the real config resolver against the generated document.
  for (const [file, text] of Object.entries(snapshot.files)) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, text);
  }
  const entries = await resolvePluginEntriesAsync(
    a.io,
    a.home,
    [],
    [],
    BACKGROUND_CONTEXT,
    a.home,
    {},
    undefined,
    platform.path,
  );
  expect(entries.map((entry) => entry.directory)).toContain(directory);
  expect(entries.find((entry) => entry.name === 'agent@po')?.source).toMatchObject({
    type: 'npm',
    package: '@author/agent',
    version: '1.0.0',
  });
  // Cached generated paths do not grant admission on their own.
  const withdrawn = await cloudAgentSnapshot(a.io, a.home, platform.path);
  expect(withdrawn.roots).not.toContain(directory);
  expect(Object.keys(withdrawn.files).some((file) => file.startsWith(directory))).toBe(false);
  await expect(
    cloudAgentSnapshot(a.io, a.home, platform.path, [
      { ...resource, files: { 'skills/big/SKILL.md': 'x'.repeat(8 * 1024 * 1024) } },
    ]),
  ).rejects.toThrow('snapshot limit');
});

it('disable and removal withdraw resources while stored archives remain reusable', async () => {
  const a = await owner();
  expect((await cloudAgentSnapshot(a.io, a.home, platform.path)).agents).toHaveLength(1);
  await fs.writeFile(
    path.join(a.home, '.po', 'domains.yaml'),
    'plugins:\n  standalone: [agent@po]\n  disabled: [agent@po]\n',
  );
  expect((await cloudAgentSnapshot(a.io, a.home, platform.path)).agents).toHaveLength(0);
  await fs.writeFile(path.join(a.home, '.po', 'domains.yaml'), '{}');
  expect((await cloudAgentSnapshot(a.io, a.home, platform.path)).roots).not.toContain(a.directory);
  expect(await fs.readFile(path.join(a.directory, '.po-cloud-archive'), 'utf8')).toBeTruthy();
});

it('rejects tampering before publishing a snapshot', async () => {
  const a = await owner();
  await fs.writeFile(path.join(a.directory, '.po-cloud-archive'), Buffer.from('tamper').toString('base64'));
  await expect(cloudAgentSnapshot(a.io, a.home, platform.path)).rejects.toThrow('integrity');
});

it('bounds owner-to-session snapshots and does not replace valid catalog with invalid remote data', async () => {
  expect(() =>
    cloudAgentRoutes({ files: { '/home/po/big': 'x'.repeat(8 * 1024 * 1024 + 1) }, roots: [], agents: [] }),
  ).toThrow('limit');
  const a = await owner();
  const file = marketplaceSnapshotPath(a.home, {}, origin, platform.path);
  const before = await fs.readFile(file, 'utf8');
  await refreshCloudAgentCatalog(
    a.io,
    a.home,
    platform.path,
    vi.fn(async () => new Response('{"bad":true}')),
  );
  expect(await fs.readFile(file, 'utf8')).toBe(before);
});
