import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { canonicalContractJson } from '@agimon-ai/po-core/apiContracts';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, expect, it, vi } from 'vitest';

import { version } from '../../package.json';
import { collectNodeCapabilities } from '../../src/builders/server/capabilities';
import { webPluginPackageFingerprint } from '../../src/builders/web/webPluginGenerate';
import { scanWebPlugins } from '../../src/builders/web/webPluginScan';

const fixture = vi.hoisted(() => ({ root: '' }));
vi.mock('../../src/builders/server/index', () => ({
  serverPackageCandidates: async (compositions: { packageEntries: string[] }[]) =>
    (compositions[0]?.packageEntries ?? [fixture.root]).map((packageDir) => ({
      declaration: {
        packageName:
          packageDir === fixture.root
            ? 'calendar'
            : path.basename(packageDir) === 'po-network'
              ? '@agimon-ai/po-network'
              : path.basename(packageDir),
        packageDir,
      },
    })),
}));
afterEach(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
const digest = (text: string) => createHash('sha256').update(text).digest('hex');

it('reads only package-declared operations, canonical contract fingerprints and configured template ids', async () => {
  fixture.root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-node-capabilities-'));
  const manifest = {
    name: 'calendar',
    version: '1.2.3',
    poServer: { federation: { operations: { workspace: ['list', 'create'] } }, contracts: { dist: './contract.mjs' } },
  };
  fs.writeFileSync(path.join(fixture.root, 'package.json'), JSON.stringify(manifest));
  const contract = { version: 1, dynamic: [], sockets: [], http: [] };
  fs.writeFileSync(path.join(fixture.root, 'contract.mjs'), `export default ${JSON.stringify(contract)}`);
  const notice = vi.fn();
  const files = createNodePlatform().env(fixture.root);
  const result = await collectNodeCapabilities([{ root: 'global', compositions: [] }], files, notice, [
    'advanced',
    'advanced',
    'native',
  ]);
  expect(result.packages).toEqual([
    {
      name: 'calendar',
      version: '1.2.3',
      operations: [{ scope: 'workspace', names: ['list', 'create'] }],
      contractFingerprint: digest(canonicalContractJson(contract)),
    },
  ]);
  expect(result.templates).toEqual(
    ['advanced', 'native'].map((id) => ({ id, fingerprint: digest(`${id}@${version}`) })),
  );
  expect(notice).not.toHaveBeenCalled();
  const changed = {
    ...contract,
    http: [
      {
        id: 'list',
        scope: 'workspace',
        basePath: 'calendar',
        path: '/',
        method: 'GET',
        authentication: 'owner',
        description: 'Calendar list',
        responses: { '200': { description: 'Items', schema: { type: 'array', items: { type: 'string' } } } },
      },
    ],
  };
  fs.writeFileSync(path.join(fixture.root, 'contract.mjs'), `export default ${JSON.stringify(changed)}`);
  expect(
    (await collectNodeCapabilities([{ root: 'global', compositions: [] }], files, notice)).packages[0]
      .contractFingerprint,
  ).toBe(digest(canonicalContractJson(changed)));
  for (const operations of [
    { workspace: ['INVALID'] },
    { workspace: Array.from({ length: 65 }, () => 'list') },
    { unknown: ['list'] },
  ]) {
    fs.writeFileSync(
      path.join(fixture.root, 'package.json'),
      JSON.stringify({ ...manifest, poServer: { federation: { operations } } }),
    );
    const invalid = await collectNodeCapabilities([{ root: 'global', compositions: [] }], files, notice);
    expect(invalid.packages[0].operations).toEqual([]);
    expect(invalid.packages[0].contractFingerprint).toBe(digest('calendar@1.2.3'));
  }
  expect(notice).toHaveBeenCalledTimes(3);
  fs.writeFileSync(path.join(fixture.root, 'package.json'), JSON.stringify({ name: 'calendar', version: '1.2.3' }));
  expect(
    (await collectNodeCapabilities([{ root: 'global', compositions: [] }], files, notice)).packages[0].operations,
  ).toEqual([]);
});

it('advertises the same per-package web fingerprint as the local shell generator', async () => {
  fixture.root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-web-capabilities-'));
  fs.writeFileSync(
    path.join(fixture.root, 'package.json'),
    JSON.stringify({
      name: 'calendar',
      version: '1.2.3',
      poWeb: { pluginId: 'calendar', scopes: ['host'], client: { entry: './client.ts' } },
    }),
  );
  fs.writeFileSync(path.join(fixture.root, 'client.ts'), 'export const webPlugin = {};');
  const notice = vi.fn();
  const plugins = await scanWebPlugins(undefined, [fixture.root], notice);
  expect(plugins).toHaveLength(1);
  const result = await collectNodeCapabilities(
    [{ root: 'host', compositions: [{ layers: [], selections: [], packageEntries: [], fingerprint: 'empty' }] }],
    createNodePlatform().env(fixture.root),
    notice,
    [],
    [fixture.root],
  );
  expect(result.packages).toEqual([]);
  expect(result.webPlugins).toEqual([
    { packageName: 'calendar', pluginId: 'calendar', fingerprint: await webPluginPackageFingerprint(plugins[0]) },
  ]);
  expect(notice).not.toHaveBeenCalled();
});

it.each([false, true])('merges identical root packages, dropping only conflicting packages (%s)', async (conflict) => {
  fixture.root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-node-capability-conflict-'));
  const installed = (owner: string, name: string, version: string) => {
    const root = path.join(fixture.root, owner, name);
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({ name, version, poServer: { federation: { operations: { workspace: ['list', 'create'] } } } }),
    );
    return root;
  };
  const first = installed('first', 'calendar', '1');
  const second = installed('second', 'calendar', conflict ? '2' : '1');
  const notes = installed('second', 'notes', '1');
  const selection = (root: string, packageEntries: string[]) => ({
    root,
    compositions: [{ layers: [], selections: [], packageEntries, fingerprint: root }],
  });
  const notice = vi.fn();
  const result = await collectNodeCapabilities(
    [selection('first-root', [first]), selection('second-root', [second, notes])],
    createNodePlatform().env(fixture.root),
    notice,
  );
  expect(result.packages.map((pkg) => pkg.name)).toEqual(conflict ? ['notes'] : ['calendar', 'notes']);
  expect(notice).toHaveBeenCalledTimes(conflict ? 1 : 0);
  if (conflict) expect(notice).toHaveBeenCalledWith(expect.stringMatching(/calendar.*first-root.*second-root/));
});

it.each([false, true])('names the conflicting roots when a web plugin fingerprint disagrees (%s)', async (conflict) => {
  fixture.root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-web-capability-conflict-'));
  const installed = (owner: string, chunk: string) => {
    const root = path.join(fixture.root, owner, 'calendar');
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({
        name: 'calendar',
        version: '1.0.0',
        poWeb: { pluginId: 'calendar', scopes: ['host'], client: { entry: './client.js' } },
      }),
    );
    // Equal entry bytes: only the shipped chunk differs, which v1 alone cannot see.
    fs.writeFileSync(path.join(root, 'client.js'), "export { webPlugin } from './chunk.js';");
    fs.writeFileSync(path.join(root, 'chunk.js'), chunk);
    return root;
  };
  const first = installed('first', 'export const webPlugin = {};');
  const second = installed('second', conflict ? 'export const webPlugin = { v: 2 };' : 'export const webPlugin = {};');
  const notice = vi.fn();
  const result = await collectNodeCapabilities(
    [{ root: 'host', compositions: [{ layers: [], selections: [], packageEntries: [], fingerprint: 'empty' }] }],
    createNodePlatform().env(fixture.root),
    notice,
    [],
    [first, second],
  );
  if (conflict) {
    expect(result.webPlugins).toEqual([]);
    expect(notice).toHaveBeenCalledWith(
      `Conflicting web plugin 'calendar' fingerprints in roots: ${[first, second].sort().join(', ')}; plugin omitted.`,
    );
  } else {
    expect(result.webPlugins?.map((plugin) => plugin.packageName)).toEqual(['calendar']);
    expect(notice).not.toHaveBeenCalled();
  }
});

it('requires an opted-in host and the installed network workspace operation declarations', async () => {
  fixture.root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-execution-capabilities-'));
  const root = path.join(fixture.root, 'po-network');
  fs.mkdirSync(root);
  const metadata = JSON.parse(
    fs.readFileSync(new URL('../../../../foundations/po-network/package.json', import.meta.url), 'utf8'),
  );
  const names = metadata.poServer.federation.operations.workspace;
  expect(names).toEqual([
    'directory.discover',
    'execution.probe',
    'execution.admit',
    'execution.read',
    'execution.observe',
    'execution.control',
  ]);
  const file = path.join(root, 'package.json');
  const installed = (name: string) =>
    fs.writeFileSync(
      file,
      JSON.stringify({
        name,
        version: '1',
        poServer: { federation: { operations: { workspace: ['list', ...names, 'execution.unknown'] } } },
      }),
    );
  const read = async (enabled?: boolean) =>
    (
      await collectNodeCapabilities(
        [{ root, compositions: [{ layers: [], selections: [], packageEntries: [root], fingerprint: 'network' }] }],
        createNodePlatform().env(fixture.root),
        vi.fn(),
        [],
        [],
        enabled,
        enabled,
      )
    ).packages[0].operations;
  installed(metadata.name);
  expect(await read()).toEqual([{ scope: 'workspace', names: ['list'] }]);
  expect(await read(true)).toEqual([{ scope: 'workspace', names: ['list', ...names] }]);
  installed('other');
  expect(await read(true)).toEqual([{ scope: 'workspace', names: ['list'] }]);
});
