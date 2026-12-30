import { mkdtemp, writeFile, readFile, readdir, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';

import type { HarnessState } from '@agimon-ai/po-config/types';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { it, expect, beforeEach, afterEach } from 'vitest';

import { applyDomains } from '../../src/services/applyDomains/index.edge';
import { applyMcpAllowlist, persistMcpConfig } from '../../src/services/mcpFilter/index.edge';
import { inspectPluginArchive, installPluginArchive } from '../../src/services/pluginArchive/index.edge';
import { collectResources, discoverSkillsAsync } from '../../src/services/resourceCollector/index.edge';
import { resolveSkillCacheDirectory } from '../../src/services/skillCacheLocation/index.edge';
import { storedZip } from '../fixtures/zipArchive';
const path = createNodePlatform().path;
const { join } = path;
let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'po-domain-edge-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});
function tenant() {
  return {
    homeDirectory: root,
    path,
    fs: createNodePlatform().env(root),
    environment: {},
    revision: '1',
    readOrigin: async () => 'https://market.example',
  };
}

it('isolates detached manifests by tenant filesystem and revision', async () => {
  const a = tenant(),
    b = tenant();
  const directory = join(root, 'skills');
  await mkdir(directory);
  const read = (host: ReturnType<typeof tenant>) =>
    discoverSkillsAsync(root, directory, 'recursive', undefined, {}, host);
  const file = join(directory, 'SKILL.md');
  await writeFile(file, '---\nname: first\n---');
  const skills = await read(a);
  skills[0]!.name = 'modified';
  await writeFile(file, '---\nname: second\n---');
  expect((await read(a))[0]?.name).toBe('first');
  expect((await read(b))[0]?.name).toBe('second');
  expect((await read({ ...a, revision: '2' }))[0]?.name).toBe('second');
  expect(await resolveSkillCacheDirectory('/a/b', root, {}, path)).not.toBe(
    await resolveSkillCacheDirectory('/a-b', root, {}, path),
  );
  await expect(resolveSkillCacheDirectory(root, undefined, {}, path)).rejects.toThrow();
  await expect(collectResources(root, [], { path, agents: false, mcp: false })).rejects.toThrow(/Tenant/);
});

it('stages filtered agents, servers and proxy upstreams; persists only the filtered proxy', async () => {
  const { fs } = tenant();
  const plugin = join(root, 'plugin');
  await mkdir(join(plugin, 'agents'), { recursive: true });
  await writeFile(join(plugin, 'agents', 'agent.md'), '---\nname: helper\n---\nhello');
  await writeFile(join(root, 'proxy.yaml'), 'mcpServers:\n  allowed: {}\n  denied: {}');
  await writeFile(
    join(plugin, '.mcp.json'),
    JSON.stringify({ mcpServers: { 'agiflow-proxy': { args: ['--config', 'proxy.yaml'] }, other: {} } }),
  );
  const staged = await collectResources(root, [plugin], {
    fs,
    path,
    agents: true,
    mcp: true,
    mcpAllowlist: { servers: ['agiflow-proxy'], proxy: ['allowed'] },
  });
  expect(await readdir(staged.agentDirectories[0]!)).toContain('helper.md');
  const destination = join(root, 'saved');
  const file = await persistMcpConfig(staged.mcpConfigPath!, staged.temporaryDirectory, destination, fs, path);
  await staged.cleanup();
  expect(JSON.parse(await readFile(file, 'utf8')).mcpServers).toEqual({
    'agiflow-proxy': { args: ['--config', join(destination, 'mcp-config.yaml')] },
  });
  const yaml = await readFile(join(destination, 'mcp-config.yaml'), 'utf8');
  expect(yaml).toContain('allowed:');
  expect(yaml).not.toContain('denied:');
  for (const args of [['--config', '../secret'], [], ['--config', 'proxy.yaml', '--config', 'secret']])
    await expect(
      applyMcpAllowlist(
        { mcpServers: { 'agiflow-proxy': { args } } },
        { proxy: ['allowed'] },
        root,
        destination,
        fs,
        path,
      ),
    ).rejects.toThrow();
});

const manifest = { name: '.claude-plugin/plugin.json', data: '{"name":"notes"}' };
it('previews and installs bounded text-only plugins', async () => {
  const zip = storedZip([manifest, { name: 'skills/demo/SKILL.md', data: 'hello' }]);
  const host = tenant();
  const preview = await inspectPluginArchive(host, zip);
  expect(preview.plugin.name).toBe('notes');
  await installPluginArchive(host, zip, [], undefined);
  expect(await readFile(join(preview.destination, 'skills/demo/SKILL.md'), 'utf8')).toBe('hello');
});
it.each([
  { name: '../escape' },
  { name: 'index.js' },
  { name: '.mcp.json' },
  { name: 'skills/link.md', mode: 0o120777 },
  { name: 'skills/large.md', data: 'x'.repeat(262145), deflate: true },
])('rejects $name without leaving staged files', async (entry) => {
  await expect(inspectPluginArchive(tenant(), storedZip([manifest, entry]))).rejects.toMatchObject({ status: 422 });
  expect(await readdir(join(root, '.po/plugin-uploads'))).toEqual([]);
});
it('publishes the candidate against the admitted revision and discards a rejected candidate', async () => {
  const state: HarnessState = {
    root,
    preset: 'copilot',
    temporaryDirectory: join(root, 'tmp'),
    domains: [],
    layers: [],
    profileEnvironment: {},
    skillDirectories: [],
    agentDirectories: [],
    additionalDirectories: [],
    childExtensions: [],
    pluginDirectories: [],
    allowProtectedWrites: false,
    agents: false,
    mcp: true,
  };
  await mkdir(join(root, '.po'));
  await writeFile(
    join(root, '.po/domains.yaml'),
    'domains:\n  design:\n    plugins: []\n    mcp:\n      servers: [allowed]\n',
  );
  const host = {
    ...tenant(),
    publish: async (patch: Partial<HarnessState>, revision: string) => {
      expect(revision).toBe('1');
      return { ...state, ...patch };
    },
  };
  const result = await applyDomains(['design'], state, undefined, host);
  expect(result.mcpProjection?.allowlist?.servers).toEqual(['allowed']);
  await expect(
    applyDomains(['design'], state, undefined, {
      ...host,
      publish: async () => {
        throw new Error('stale');
      },
    }),
  ).rejects.toThrow('stale');
  expect(await readdir(state.temporaryDirectory!)).toHaveLength(1);
  expect(await readFile(result.mcpConfigPath!, 'utf8')).toContain('mcpServers');
});

it('refuses oversized resources and unsafe agent names before staging', async () => {
  const { fs } = tenant();
  const directory = join(root, 'agents');
  await mkdir(directory);
  const file = join(directory, 'bad.md');
  const collect = () => collectResources(root, [root], { fs, path, agents: true, mcp: false });
  await writeFile(file, 'x'.repeat(262145));
  await expect(collect()).rejects.toThrow(/256 KiB/);
  await writeFile(file, '---\nname: ../escape\n---');
  await expect(collect()).rejects.toThrow(/Unsafe agent/);
  expect(await readdir(root)).toEqual(['agents']);
});
