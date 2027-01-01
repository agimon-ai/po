import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { FileError, type FileSystem } from '@agimon-ai/po-core/platform';
import { loadServerPackages } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it, vi } from 'vitest';

import * as compositionSource from '../../src/builders/cli/sessionComposition';
import { readCompositionLocales, serverPackageCandidates } from '../../src/builders/server';
import {
  createBundlerService,
  participantAdmissions,
  storageAdmissions,
} from '../../src/builders/server/bundlerService';
import * as mcpSource from '../../src/builders/server/mcpBundle';
import { createLiveModuleCache } from '../../src/builders/server/packageReloadCheck';
import {
  approvalContentRevision,
  HOST_APPROVAL_PREFIX,
  effectiveBuildIdentity,
  executableGraphSha256,
  snapshotRootOf,
  verifyExecutableGraph,
  verifySnapshot,
  classifyRuntimeChange,
  createSnapshotImporter,
  packageRootOf,
  createPackageUrls,
  SNAPSHOT_DIRECTORY,
  snapshotFiles,
} from '../../src/builders/server/packageUrl';
import { writeTrustedWorkspaces } from '../../src/composition/projectTrust';
import { localBuildsPath, localBuildStamp } from '../../src/composition/syncService/localBuilds';
import { installPoFixturePackages } from '../support/installPoFixturePackages.js';

const temporary: string[] = [];
afterEach(() => {
  for (const directory of temporary.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function workspace(): string {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-package-url-')));
  temporary.push(directory);
  return directory;
}

function writePackage(
  root: string,
  name: string,
  body = 'export default 1;\n',
  dependencies?: Record<string, string>,
): string {
  const directory = path.join(root, 'packages', name);
  fs.mkdirSync(path.join(directory, 'dist'), { recursive: true });
  fs.writeFileSync(
    path.join(directory, 'package.json'),
    JSON.stringify({
      name,
      version: '1.0.0',
      type: 'module',
      exports: { '.': './dist/index.mjs', './self': './dist/self.mjs' },
      dependencies,
    }),
  );
  fs.writeFileSync(path.join(directory, 'dist', 'index.mjs'), `export { value } from './chunk.mjs';\n`);
  fs.writeFileSync(path.join(directory, 'dist', 'chunk.mjs'), `export const value = ${JSON.stringify(body)};\n`);
  fs.writeFileSync(path.join(directory, 'dist', 'self.mjs'), `export { value } from '${name}';\n`);
  fs.writeFileSync(path.join(directory, 'dist', 'index.d.mts'), 'export declare const value: string;\n');
  fs.mkdirSync(path.join(directory, 'src'), { recursive: true });
  fs.writeFileSync(path.join(directory, 'src', 'index.ts'), body);
  const canonical = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(canonical)
      : value && typeof value === 'object'
        ? Object.fromEntries(
            Object.entries(value)
              .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
              .map(([key, item]) => [key, canonical(item)]),
          )
        : value;
  const manifest = JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8'));
  if (dependencies)
    manifest.dependencies = Object.fromEntries(Object.keys(dependencies).map((key) => [key, '<resolved>']));
  const hash = (files: string[], source = false) => {
    const digest = createHash('sha256');
    for (const file of files)
      digest
        .update(file)
        .update('\0')
        .update(
          source && file === 'package.json'
            ? JSON.stringify(canonical(manifest))
            : fs.readFileSync(path.join(directory, file)),
        )
        .update('\0');
    return digest.digest('hex').slice(0, 32);
  };
  const sourceFiles = ['package.json', 'src/index.ts'];
  const outputFiles = ['dist/chunk.mjs', 'dist/index.mjs', 'dist/self.mjs'];
  fs.writeFileSync(
    path.join(directory, 'dist/po-runtime-identity.json'),
    JSON.stringify({
      version: 1,
      sourceFiles,
      outputFiles,
      sourceRevision: hash(sourceFiles, true),
      manifestRevision: hash(['package.json'], true),
      outputRevision: hash(outputFiles),
    }),
  );
  return path.join(directory, 'dist', 'index.mjs');
}

it('rolls up only admitted packages when a pack is selected', async () => {
  const root = workspace();
  const files = createNodePlatform().env(root);
  const add = (name: string, manifest: object, messages?: object) => {
    const directory = path.join(root, name);
    fs.mkdirSync(path.join(directory, 'locales'), { recursive: true });
    fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify(manifest));
    if (messages !== undefined) {
      fs.writeFileSync(path.join(directory, 'locales/zh-CN.json'), JSON.stringify(messages));
    }
    return directory;
  };
  const first = add('first', { name: 'first' }, { 'first.title': '第一' });
  const second = add('second', { name: 'second' }, { 'second.title': '第二' });
  add('excluded', { name: 'excluded' }, { 'first.title': '不应加载' });
  const pack = add('pack', { name: 'pack', poLocale: 'zh-CN' });
  await expect(readCompositionLocales([first, second], files)).resolves.toEqual({});
  await expect(readCompositionLocales([first, second, pack], files)).resolves.toEqual({
    'zh-CN': { 'first.title': '第一', 'second.title': '第二' },
  });
});

const instant = { settleMs: 0, sleep: async () => undefined };

describe('package content revisions', () => {
  it('attests Voice only at its host-resolved entry, not a trusted workspace namesake', async () => {
    const home = workspace();
    const root = workspace();
    const files = createNodePlatform().env(home);
    const packageName = '@agimon-ai/po-voice';
    const admit = async (module: string) => {
      const url = pathToFileURL(module).href;
      const candidate = {
        module,
        url,
        packageName,
        entry: './generated/server.ts',
        scopes: ['host'] as const,
        owners: [],
        required: false,
      };
      return (await participantAdmissions([candidate], files, home, {})).get(packageName);
    };
    await writeTrustedWorkspaces(home, [root]);
    expect(await admit(writePackage(root, packageName))).toBeUndefined();
    const module = fs.realpathSync(
      fileURLToPath(new URL('../../../../modes/po-voice/dist/extensions/server.mjs', import.meta.url)),
    );
    expect(await admit(module)).toEqual({ module, url: pathToFileURL(module).href });
  });
  it('recognizes the host checkout workflow even with a separate runtime install', async () => {
    const home = workspace();
    const files = createNodePlatform().env(home);
    const packageName = '@agimon-ai/po-workflow';
    const runtime = path.join(home, 'runtime', 'node_modules', packageName);
    fs.mkdirSync(runtime, { recursive: true });
    fs.writeFileSync(
      path.join(runtime, 'package.json'),
      JSON.stringify({ name: packageName, exports: { './extensions/server': './server.mjs' } }),
    );
    fs.writeFileSync(path.join(runtime, 'server.mjs'), 'export default {};');
    const admit = async (module: string) => {
      const url = pathToFileURL(module).href;
      const candidate = {
        packageName,
        module,
        url,
        entry: './server.ts',
        scopes: ['session'] as const,
        owners: [],
        required: false,
      };
      return (await participantAdmissions([candidate], files, home, { PO_HOME: home })).get(packageName);
    };
    const checkout = fs.realpathSync(
      fileURLToPath(
        new URL('../../../../../layers/automation/po-workflow/dist/extensions/server.mjs', import.meta.url),
      ),
    );
    expect(await admit(checkout)).toEqual({ module: checkout, url: pathToFileURL(checkout).href });
    const installed = path.join(runtime, 'server.mjs');
    expect(await admit(installed)).toEqual({ module: installed, url: pathToFileURL(installed).href });
    const root = workspace();
    await writeTrustedWorkspaces(home, [root]);
    expect(await admit(writePackage(root, packageName))).toBeUndefined();
  });
  it('admits fixed checkout storage exports without workspace trust', async () => {
    const home = workspace();
    const files = createNodePlatform().env(home);
    const entries = ['po-approval', 'po-wake'].map((name) => {
      const module = fs.realpathSync(
        fileURLToPath(new URL(`../../../../foundations/${name}/dist/extensions/server.mjs`, import.meta.url)),
      );
      return {
        packageName: '@agimon-ai/' + name,
        module,
        url: pathToFileURL(module).href,
        entry: './generated/server.ts',
        scopes: ['host'] as const,
        owners: [],
        required: true,
      };
    });
    const sources = await storageAdmissions(entries, files, home, {}, workspace());
    for (const { packageName, module, url } of entries) expect(sources.get(packageName)).toEqual({ module, url });
  });
  it('admits a trusted workspace plugin on startup and after rebuild without a storage approval', async () => {
    const home = workspace();
    const root = workspace();
    const files = createNodePlatform().env(home);
    const packageName = '@example/po-plugin';
    const module = writePackage(root, packageName);
    const start = async (name = packageName, entry = module) => {
      const urls = createPackageUrls({ ...instant, files });
      const url = await urls.urlFor(entry);
      const candidate = {
        module: entry,
        url,
        packageName: name,
        entry: './src/index.ts',
        scopes: ['workspace'] as const,
        owners: [],
        required: false,
      };
      return (await storageAdmissions([candidate], files, home, {}, root)).get(name);
    };
    expect(await start()).toBeUndefined();
    await writeTrustedWorkspaces(home, [root]);
    const first = await start();
    expect(first).toEqual({ module, url: expect.any(String) });
    expect(await start()).toEqual(first);
    writePackage(root, packageName, 'rebuilt');
    const rebuilt = await start();
    expect(rebuilt).toEqual({ module, url: expect.any(String) });
    expect(rebuilt).not.toEqual(first);
    expect(await start(packageName, writePackage(workspace(), packageName))).toBeUndefined();
    expect(await start('@agimon-ai/po-approval')).toBeUndefined();
    expect(await start('@agimon-ai/po-wake')).toBeUndefined();
    expect(await start('@agimon-ai/po-vault')).toBeUndefined();
    expect(await start('@agimon-ai/po-mcp')).toBeUndefined();
    await writeTrustedWorkspaces(home, []);
    expect(await start()).toBeUndefined();
  });
  it.each([
    [new FileError({ code: 'permission_denied', message: 'sensitive', path: '/private' }), 'permission_denied'],
    [Object.assign(new Error('sensitive'), { name: 'sensitive' }), 'read failed'],
  ] as const)('reports revision read failure: %s', async (error, category) => {
    const home = workspace();
    const files = createNodePlatform().env(home);
    const onNotice = vi.fn();
    const urls = createPackageUrls({ files, onNotice });
    vi.spyOn(files, 'readTextFile').mockRejectedValue(error);
    const entry = writePackage(home, 'private');
    expect(await urls.contentRevisionFor(pathToFileURL(entry).href)).toBeNull();
    const reason = category === 'read failed' ? 'unknown error' : category;
    expect(onNotice.mock.calls).toEqual([
      [`Package content revision unavailable (${reason}); cannot verify provenance.`],
    ]);
  });
  it('reports revision failures without leaking the URL or caching an unknown revision', async () => {
    const onNotice = vi.fn();
    const urls = createPackageUrls({ onNotice });
    const invalid = 'https://example.invalid/?secret=private';
    expect(await urls.contentRevisionFor(invalid)).toBeNull();
    expect(await urls.contentRevisionFor(invalid)).toBeNull();
    expect(onNotice).toHaveBeenCalledTimes(2);
    expect(onNotice).toHaveBeenCalledWith(
      'Package content revision unavailable (TypeError); cannot verify provenance.',
    );
  });
  it('identifies snapshot bytes independently of location and later source edits', async () => {
    const left = writePackage(workspace(), 'same');
    const right = writePackage(workspace(), 'same');
    const urls = createPackageUrls(instant);
    const url = await urls.urlFor(left);
    const revision = await urls.contentRevisionFor(url);
    expect(revision).toMatch(/^[a-f0-9]{64}$/);
    expect(await urls.contentRevisionFor(await urls.urlFor(right))).toBe(revision);
    fs.writeFileSync(path.join(path.dirname(left), 'chunk.mjs'), 'export const value = 2;');
    expect(await urls.contentRevisionFor(url)).toBe(revision);
    expect(await urls.contentRevisionFor(await urls.urlFor(left))).toBeNull(); // Stale output binding.
  });

  it('reuses verified revisions for the same import URL across scopes', async () => {
    const entry = writePackage(workspace(), 'cached');
    const files = createNodePlatform().env(path.dirname(entry));
    const read = vi.spyOn(files, 'readBinaryFile');
    const urls = createPackageUrls({ ...instant, files });
    const url = await urls.urlFor(entry);
    const revision = await urls.contentRevisionFor(url);
    expect(revision).toMatch(/^[a-f0-9]{64}$/);
    read.mockClear();
    expect(await urls.contentRevisionFor(url)).toBe(revision);
    expect(read).not.toHaveBeenCalled();
  });

  it('inventories a shared Po dependency once per identity walk and still verifies its bytes', async () => {
    const root = workspace();
    const sharedName = '@agimon-ai/po-shared';
    const shared = writePackage(root, sharedName);
    const intermediate = writePackage(root, 'intermediate', undefined, { [sharedName]: '1.0.0' });
    const entry = writePackage(root, 'entry', undefined, { intermediate: '1.0.0', [sharedName]: '1.0.0' });
    for (const [name, file] of [
      [sharedName, shared],
      ['intermediate', intermediate],
    ] as const) {
      const link = path.join(root, 'node_modules', name);
      fs.mkdirSync(path.dirname(link), { recursive: true });
      fs.symlinkSync(path.dirname(path.dirname(file)), link, 'dir');
    }
    const files = createNodePlatform().env(root);
    const listDir = vi.spyOn(files, 'listDirKinds');
    const urls = createPackageUrls({ ...instant, files, immutableRoot: root });
    expect(await urls.contentRevisionFor(await urls.urlFor(entry))).toMatch(/^[a-f0-9]{64}$/);
    expect(listDir.mock.calls.filter(([directory]) => directory === path.dirname(shared))).toHaveLength(1);

    fs.writeFileSync(shared, 'export default "tampered";');
    const anotherEntry = path.join(path.dirname(entry), 'self.mjs');
    expect(await urls.contentRevisionFor(await urls.urlFor(anotherEntry))).toBeNull();
  });

  it('retries unknown catalog revisions when core resolves an immutable po-di instead of a checkout', async () => {
    const root = workspace();
    const catalog = (digit: string) => path.join(root, 'runtime', 'catalog', digit.repeat(64));
    const core = '@agimon-ai/po-core';
    const di = '@agimon-ai/po-di';
    const artifact = writePackage(catalog('a'), '@agimon-ai/po-artifact', undefined, { [core]: '1' });
    const link = (name: string, entry: string) => {
      const target = path.join(root, 'runtime', 'node_modules', name);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.symlinkSync(path.resolve(entry, '../..'), target, 'dir');
      return target;
    };
    link(core, writePackage(catalog('b'), core, undefined, { [di]: '1' }));
    const mutable = link(di, writePackage(root, di));
    const onNotice = vi.fn();
    const urls = createPackageUrls({ ...instant, onNotice });
    const url = await urls.urlFor(artifact);
    expect(await urls.contentRevisionFor(url)).toBeNull();
    expect(onNotice).toHaveBeenCalledWith(expect.stringContaining('mutable dependency @agimon-ai/po-di'));
    const other = '@agimon-ai/po-contract';
    link(other, writePackage(root, other));
    const sibling = writePackage(catalog('d'), '@agimon-ai/po-task', undefined, { [other]: '1' });
    expect(await urls.contentRevisionFor(await urls.urlFor(sibling))).toBeNull();
    expect(onNotice).toHaveBeenCalledTimes(1);
    fs.unlinkSync(mutable);
    link(di, writePackage(catalog('c'), di));
    const batch = await urls.contentRevisionsFor!([url]);
    expect(batch.get(url)).toMatch(/^[a-f0-9]{64}$/);
    expect(await urls.contentRevisionFor(url)).toBe(batch.get(url));
  });

  it('distinguishes an absent optional Po dependency from a mutable one in a catalog graph', async () => {
    const root = workspace();
    const catalog = path.join(root, 'runtime', 'catalog', 'a'.repeat(64));
    const entry = writePackage(catalog, '@agimon-ai/po-artifact', undefined, { bridge: '1' });
    const bridge = path.join(root, 'node_modules', 'bridge');
    fs.mkdirSync(bridge, { recursive: true });
    const name = '@agimon-ai/po-optional-fixture';
    fs.writeFileSync(
      path.join(bridge, 'package.json'),
      JSON.stringify({ name: 'bridge', version: '1.0.0', optionalDependencies: { [name]: '1' } }),
    );
    const url = await createPackageUrls(instant).urlFor(entry);
    expect(await createPackageUrls(instant).contentRevisionFor(url)).toMatch(/^[a-f0-9]{64}$/);
    const dependency = writePackage(root, name);
    const link = path.join(root, 'node_modules', name);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(path.resolve(dependency, '../..'), link, 'dir');
    expect(await createPackageUrls(instant).contentRevisionFor(url)).toBeNull();
  });

  it('does not substitute a snapshot for a mutable Po dependency reached through a cycle', async () => {
    const root = workspace();
    const name = '@agimon-ai/po-artifact';
    const entry = writePackage(root, name, undefined, { bridge: '1' });
    const bridge = writePackage(root, 'bridge', undefined, { [name]: '1' });
    for (const [id, file] of [
      [name, entry],
      ['bridge', bridge],
    ] as const) {
      const link = path.join(root, 'node_modules', id);
      fs.mkdirSync(path.dirname(link), { recursive: true });
      fs.symlinkSync(path.resolve(file, '../..'), link, 'dir');
    }
    const urls = createPackageUrls(instant);
    const url = await urls.urlFor(entry);
    expect(await urls.contentRevisionFor(url)).toBeNull();
  });

  it('identifies immutable/version-store payloads and leaves loose imports unknown', async () => {
    const root = workspace();
    const entry = writePackage(root, 'immutable');
    const urls = createPackageUrls({ ...instant, immutableRoot: root });
    expect(await urls.contentRevisionFor(await urls.urlFor(entry))).toMatch(/^[a-f0-9]{64}$/);
    const store = path.join(root, 'node_modules', '.pnpm', 'stored');
    const stored = writePackage(store, 'stored');
    expect(await urls.contentRevisionFor(await urls.urlFor(stored))).toMatch(/^[a-f0-9]{64}$/);
    const loose = path.join(root, 'loose.mjs');
    fs.writeFileSync(loose, 'export default 1;');
    const before = await urls.contentRevisionFor(await urls.urlFor(loose));
    fs.writeFileSync(loose, 'export default 2;');
    expect(before).toBeNull();
    expect(await urls.contentRevisionFor(await urls.urlFor(loose))).toBeNull();
  });

  it('imports runtime/catalog/<sha256> packages in place and matches batch revisions to single revisions', async () => {
    const root = workspace();
    const catalogStore = path.join(root, 'runtime', 'catalog', 'a'.repeat(64));
    const entry = writePackage(catalogStore, 'cataloged');
    const urls = createPackageUrls({ settleMs: 10_000 });
    const resolvedUrl = await urls.urlFor(entry);
    expect(fileURLToPath(resolvedUrl)).toBe(entry);
    expect(fs.existsSync(path.join(path.dirname(path.dirname(entry)), SNAPSHOT_DIRECTORY))).toBe(false);
    const single = await urls.contentRevisionFor(resolvedUrl);
    expect(single).toMatch(/^[a-f0-9]{64}$/);
    const batch = await createPackageUrls({ settleMs: 10_000 }).contentRevisionsFor!([resolvedUrl]);
    expect(batch.get(resolvedUrl)).toBe(single);
  });

  it('measures domain-separated host approval for dev snapshots with mutable Po deps while keeping compatibility null', async () => {
    const root = workspace();
    const depName = '@agimon-ai/po-mutable-dep';
    const depEntry = writePackage(root, depName, 'export const version = 1;\n');
    const pluginEntry = writePackage(root, '@agimon-ai/po-dev-plugin', 'export const plugin = 1;\n', {
      [depName]: '1.0.0',
    });
    const link = path.join(root, 'node_modules', depName);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(path.resolve(depEntry, '../..'), link, 'dir');

    const urls = createPackageUrls(instant);
    const url = await urls.urlFor(pluginEntry);

    // Existing trust/compatibility revision checks remain strictly null.
    const contentRevision = await urls.contentRevisionFor(url);
    expect(contentRevision).toBeNull();
    expect(approvalContentRevision({ contentRevision, moduleUrl: url })).toBeNull();

    // Separate host approval measurement binds snapshot bytes + dep graph + mutable deps.
    const measured = await urls.measureHostApproval!(url);
    expect(measured).not.toBeNull();
    expect(measured!.approvalId).toMatch(new RegExp(`^${HOST_APPROVAL_PREFIX}[a-f0-9]{64}$`));
    expect(measured!.snapshotContentHash).toBe(path.basename(snapshotRootOf(url)!).slice(0, 64));
    expect(measured!.graphRevision).toMatch(/^[a-f0-9]{64}$/);
    expect(measured!.mutableDependencies).toEqual([depName]);
    expect(measured!.compatibilityRevision).toBeNull();

    // Fresh revalidation succeeds when unchanged and rejects raw hashes.
    expect(await urls.verifyHostApproval!(url, measured!.approvalId)).toEqual(measured);
    await expect(urls.verifyHostApproval!(url, measured!.graphRevision)).rejects.toThrow(
      'Invalid host approval identity',
    );
    await expect(urls.verifyHostApproval!(url, measured!.snapshotContentHash)).rejects.toThrow(
      'Invalid host approval identity',
    );

    // Mutating the Po dependency on disk immediately invalidates approval without changing the snapshot URL.
    fs.writeFileSync(depEntry, 'export const version = 2;\n');
    const remeasured = await urls.measureHostApproval!(url);
    expect(remeasured).not.toBeNull();
    expect(remeasured!.snapshotContentHash).toBe(measured!.snapshotContentHash);
    expect(remeasured!.graphRevision).not.toBe(measured!.graphRevision);
    expect(remeasured!.approvalId).not.toBe(measured!.approvalId);
    expect(remeasured!.compatibilityRevision).toBeNull();
    await expect(urls.verifyHostApproval!(url, measured!.approvalId)).rejects.toThrow(
      'Host approval identity mismatch',
    );
    expect(await urls.verifyHostApproval!(url, remeasured!.approvalId)).toEqual(remeasured);
  });

  it('rejects non-snapshot loose imports and tampered snapshots for host approval measurement', async () => {
    const root = workspace();
    const looseEntry = writePackage(root, 'loose-plugin');
    const looseUrls = createPackageUrls({ ...instant, immutableRoot: root });
    const looseUrl = await looseUrls.urlFor(looseEntry);
    expect(await looseUrls.measureHostApproval!(looseUrl)).toBeNull();
    await expect(looseUrls.verifyHostApproval!(looseUrl, `${HOST_APPROVAL_PREFIX}${'0'.repeat(64)}`)).rejects.toThrow(
      'Expected a content-addressed package URL',
    );

    const snapEntry = writePackage(root, 'snap-plugin');
    const snapUrls = createPackageUrls(instant);
    const snapUrl = await snapUrls.urlFor(snapEntry);
    const measured = await snapUrls.measureHostApproval!(snapUrl);
    expect(measured).not.toBeNull();
    expect(measured!.mutableDependencies).toEqual([]);
    expect(measured!.compatibilityRevision).toBeNull();

    // Tampering with snapshot bytes fails closed on fresh revalidation.
    fs.writeFileSync(fileURLToPath(snapUrl), 'export const tampered = true;\n');
    expect(await snapUrls.measureHostApproval!(snapUrl)).toBeNull();
    await expect(snapUrls.verifyHostApproval!(snapUrl, measured!.approvalId)).rejects.toThrow(
      'Snapshot integrity mismatch',
    );
  });

  it('measures a cyclic graph with a mutable Po dependency while keeping contentRevision null', async () => {
    const root = workspace();
    const name = '@agimon-ai/po-cycle-plugin';
    const entry = writePackage(root, name, 'export const v = 1;\n', { bridge: '1.0.0' });
    const bridge = writePackage(root, 'bridge', 'export const b = 1;\n', { [name]: '1.0.0' });
    for (const [id, file] of [
      [name, entry],
      ['bridge', bridge],
    ] as const) {
      const link = path.join(root, 'node_modules', id);
      fs.mkdirSync(path.dirname(link), { recursive: true });
      fs.symlinkSync(path.resolve(file, '../..'), link, 'dir');
    }
    const urls = createPackageUrls(instant);
    const url = await urls.urlFor(entry);
    expect(await urls.contentRevisionFor(url)).toBeNull();
    const measured = await urls.measureHostApproval!(url);
    expect(measured).not.toBeNull();
    expect(measured!.mutableDependencies).toEqual([name]);
    expect(measured!.compatibilityRevision).toBeNull();
    expect(await urls.verifyHostApproval!(url, measured!.approvalId)).toEqual(measured);
  });

  it('exposes host approval measurement on bundlerService without changing readOnly failure behavior', async () => {
    const root = workspace();
    const files = createNodePlatform().env(root);
    const readOnlyBundler = createBundlerService({ files, readOnly: true, homeDirectory: root, environment: {} });
    const entry = writePackage(root, 'readonly-plugin');
    const url = pathToFileURL(entry).href;
    expect(await readOnlyBundler.measureHostApproval(url)).toBeNull();
    await expect(readOnlyBundler.verifyHostApproval(url, `${HOST_APPROVAL_PREFIX}${'0'.repeat(64)}`)).rejects.toThrow(
      'Host approval measurement is unavailable',
    );

    const bundler = createBundlerService({ files, homeDirectory: root, environment: {} });
    const snapUrl = await createPackageUrls(instant).urlFor(entry);
    const measured = await bundler.measureHostApproval(snapUrl);
    expect(measured).not.toBeNull();
    expect(measured!.compatibilityRevision).toBeNull();
    expect(await bundler.verifyHostApproval(snapUrl, measured!.approvalId)).toEqual(measured);
  });
});

describe('cached package discovery during a rebuild', () => {
  it('keeps server and MCP owners when a non-MCP entry vanishes and returns', async () => {
    const root = workspace();
    const files = createNodePlatform().env(root);
    const entries = ['team', 'tools'].map((name) => {
      const entry = writePackage(root, name);
      const declaration = { entry: './src/index.ts', dist: './dist/index.mjs', scopes: ['session'] };
      fs.writeFileSync(
        path.resolve(entry, '../../package.json'),
        JSON.stringify(name === 'team' ? { name, poServer: declaration } : { name, poMcp: declaration }),
      );
      return entry;
    });
    const composition = {
      preset: { name: 'coding' },
      layers: [],
      fingerprint: 'b'.repeat(64),
      packageEntries: entries,
      selections: entries.map((entry, entryIndex) => ({
        layer: entryIndex === 0 ? 'agents' : 'plugins',
        layerIndex: entryIndex,
        entryKind: 'package' as const,
        entryIndex,
        manifestIndex: 0,
        selector: entry,
        baseDirectory: root,
        optional: false,
        outcome: 'resolved' as const,
        path: entry,
      })),
    };
    const team = entries[0]!;
    const canonical = files.canonicalPath.bind(files);
    const rebuild = () => {
      fs.renameSync(team, team + '.old');
      vi.spyOn(files, 'canonicalPath').mockImplementation(async (file, context) => {
        const result = await canonical(file, context);
        if (file === team && !result.ok) fs.renameSync(team + '.old', team);
        return result;
      });
    };
    rebuild();
    expect(await mcpSource.mcpPluginCandidates([composition], files)).toMatchObject([
      { module: entries[1], owners: [{ preset: 'coding', layer: 'plugins' }] },
    ]);
    rebuild();
    expect(await serverPackageCandidates([composition], undefined, files)).toMatchObject([
      { module: team, owners: [{ preset: 'coding', layer: 'agents' }] },
    ]);
  });

  it.each(['returns', 'missing', 'denied', 'superseded'])(
    'shares one fresh inventory only for current missing entries: %s',
    async (scenario) => {
      const root = workspace();
      const service = createBundlerService({ homeDirectory: root, environment: {}, readOnly: true });
      const compositions = vi.spyOn(compositionSource, 'rootCompositions').mockResolvedValue([]);
      const failure = new FileError({
        code: scenario === 'denied' ? 'permission_denied' : 'not_found',
        message: 'unavailable',
        path: root,
      });
      const candidates = vi.spyOn(mcpSource, 'mcpPluginCandidates').mockRejectedValue(failure);
      if (scenario === 'returns') candidates.mockRejectedValueOnce(failure).mockResolvedValue([]);
      try {
        const first = service.discoverSessionEntries(root);
        expect(service.discoverSessionEntries(root)).toBe(first);
        if (scenario === 'superseded') service.invalidate();
        if (scenario === 'returns') await first;
        else await expect(first).rejects.toBe(failure);
        if (scenario !== 'superseded') expect(service.discoverSessionEntries(root)).toBe(first);
        const count = scenario === 'returns' || scenario === 'missing' ? 2 : 1;
        expect(candidates).toHaveBeenCalledTimes(count);
        expect(compositions).toHaveBeenCalledTimes(count);
      } finally {
        candidates.mockRestore();
        compositions.mockRestore();
      }
    },
  );

  it.each(['returns', 'missing', 'denied', 'escape'])('checks built entries after discovery: %s', async (scenario) => {
    for (const kind of ['poServer', 'poMcp']) {
      const root = workspace();
      const files = createNodePlatform().env(root);
      const entry = writePackage(root, 'tools');
      const dist = path.join(path.dirname(entry), 'mcp.mjs');
      fs.writeFileSync(
        path.resolve(entry, '../../package.json'),
        JSON.stringify({
          name: 'tools',
          [kind]: { entry: './src/mcp.ts', dist: './dist/mcp.mjs', scopes: ['session'] },
        }),
      );
      fs.writeFileSync(dist, '');
      const canonical = files.canonicalPath.bind(files);
      let checks = 0;
      vi.spyOn(files, 'canonicalPath').mockImplementation(async (file, context) => {
        if (file === dist) {
          checks++;
          if (scenario === 'denied')
            return { ok: false, error: new FileError({ code: 'permission_denied', message: 'denied', path: file }) };
          if (scenario === 'escape') return { ok: true, value: path.join(root, 'outside') };
          if (checks === 1) fs.unlinkSync(dist);
          if (checks === 1 || scenario === 'missing')
            return { ok: false, error: new FileError({ code: 'not_found', message: 'missing', path: file }) };
          if (checks === 2 && scenario === 'returns') fs.writeFileSync(dist, '');
        }
        return canonical(file, context);
      });
      vi.useFakeTimers();
      try {
        const compositions = [
          {
            preset: { name: 'coding' },
            layers: [],
            fingerprint: 'b'.repeat(64),
            packageEntries: [entry],
            selections: [],
          },
        ];
        const discovery =
          kind === 'poMcp'
            ? mcpSource.mcpPluginCandidates(compositions, files)
            : serverPackageCandidates(compositions, undefined, files);
        const result = discovery.catch((error: unknown) => error);
        await vi.waitFor(() => expect(checks).toBeGreaterThan(0));
        await vi.runAllTimersAsync();
        const outcome = await result;
        if (scenario === 'returns') expect(outcome).toMatchObject([{ module: dist }]);
        else if (scenario === 'escape')
          expect(outcome).toEqual(expect.objectContaining({ message: expect.stringContaining('escapes package') }));
        else expect(outcome).toMatchObject({ code: scenario === 'missing' ? 'not_found' : 'permission_denied' });
        expect(checks).toBe(scenario === 'missing' ? 21 : scenario === 'returns' ? 2 : 1);
      } finally {
        vi.useRealTimers();
      }
    }
  });

  it.each([
    ['not_found', 20],
    ['permission_denied', 0],
  ] as const)('limits waits for %s', async (code, waits) => {
    const root = workspace();
    const files = createNodePlatform().env(root);
    const error = new FileError({ code, message: 'unavailable', path: root });
    const read = vi.spyOn(files, 'canonicalPath').mockResolvedValue({ ok: false, error });
    vi.useFakeTimers();
    try {
      const start = Date.now();
      const failure = expect(packageRootOf(root, files)).rejects.toBe(error);
      await vi.runAllTimersAsync();
      await failure;
      expect(read).toHaveBeenCalledTimes(waits + 1);
      expect(Date.now() - start).toBe(waits * 300);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('createBundlerService package roots', () => {
  it('loads paired generations and defers repeated stale reselections until sync publishes', async () => {
    const root = workspace();
    installPoFixturePackages(root);
    const home = path.join(root, '.po');
    const entry = writePackage(root, 'returning', 'old');
    const directory = path.dirname(path.dirname(entry));
    fs.writeFileSync(
      path.join(directory, 'package.json'),
      JSON.stringify({
        name: 'returning',
        version: '1.0.0',
        type: 'module',
        scripts: { build: 'tsc' },
        exports: { './extensions/server': './dist/index.mjs' },
        poServer: {
          contracts: { dist: './dist/contract.mjs' },
          entry: './src/index.ts',
          dist: './dist/index.mjs',
          scopes: ['host', 'session'],
        },
      }),
    );
    const executions = path.join(root, 'executions');
    const build = (generation: string) => {
      fs.writeFileSync(
        path.join(directory, 'dist/contract.mjs'),
        'export default ' +
          JSON.stringify({
            version: 1,
            http: [
              {
                id: 'list',
                scope: 'session',
                basePath: 'test',
                path: '/items',
                description: 'List',
                method: 'GET',
                authentication: 'owner',
                responses: { 200: { description: 'OK' } },
              },
            ],
            sockets: [],
            dynamic: [],
            protocols: { generation },
          }) +
          '; export async function loadSavedSessionApi() { return Response.json((await import("./chunk.mjs")).value); }',
      );
      fs.writeFileSync(path.join(directory, 'dist/chunk.mjs'), 'export const value = ' + JSON.stringify(generation));
      fs.writeFileSync(
        entry,
        [
          'import { value } from "./chunk.mjs";',
          'import { appendFileSync } from "node:fs";',
          'appendFileSync(' + JSON.stringify(executions) + ', value);',
          'export default { _tag: "po/effect-server-plugin", abi: 1, name: "returning", injects: {}, publishes: {}, generation: value };',
        ].join('\n'),
      );
    };
    build('A');
    const stamps = localBuildsPath(home);
    fs.mkdirSync(path.dirname(stamps), { recursive: true });
    const publish = async () =>
      fs.writeFileSync(stamps, JSON.stringify({ [directory]: await localBuildStamp(directory) }));
    await publish();
    await writeTrustedWorkspaces(home, [root]);
    const onNotice = vi.fn();
    let managed = true;
    const bundler = createBundlerService({
      files: createNodePlatform().env(root),
      homeDirectory: root,
      environment: {},
      immutableRoot: path.join(root, 'node_modules'),
      onNotice,
      syncManaged: () => managed,
    });
    const select = async (active: boolean) => {
      fs.writeFileSync(
        path.join(home, 'presets.yaml'),
        JSON.stringify({
          default: { packages: active ? ['../packages/returning'] : [] },
          defaultPreset: 'test',
          preset: { test: [] },
        }),
      );
      bundler.invalidate();
      return (await bundler.packageEntries(root)).filter((e) => e.packageName === 'returning');
    };
    const pair = vi.spyOn(bundler.packageUrls, 'contractUrls');
    const independent = vi.spyOn(bundler.packageUrls, 'urlFor');
    const load = async (entries: Awaited<ReturnType<typeof select>>) => {
      const result = await loadServerPackages('host', {
        entries: entries.map((e) => ({ ...e })),
        ...(await bundler.defaultSelection(root)),
        importer: bundler.importer,
        poisoned: bundler.poisoned,
        onNotice,
      });
      return result.packages.map((p) => p.plugin);
    };
    const first = await select(true);
    expect(first[0]?.apiContract?.protocols).toEqual({ generation: 'A' });
    const readRuns = vi.fn(async () => [{ runId: 'private' }]);
    const read = (preset: string, pathname: string, current = () => true) =>
      bundler.readDormantApi(
        root,
        { preset, activeLayers: [] },
        'test',
        {
          sessionId: 's',
          cwd: root,
          homeDirectory: root,
          environment: {},
          files: createNodePlatform().env(root),
          path: createNodePlatform().path!,
          request: new Request('http://po.local/' + pathname),
        },
        current,
        readRuns,
      );
    expect(await read('other', 'items')).toBeUndefined();
    expect(await read('test', 'private')).toBeUndefined();
    expect(await read('test', 'items', () => false)).toBeUndefined();
    expect(await (await read('test', 'items'))?.json()).toBe('A');
    expect(readRuns).not.toHaveBeenCalled();
    expect(fs.existsSync(executions)).toBe(false);
    bundler.invalidate(new Set(['unrelated']));
    expect((await bundler.packageEntries(root)).find((item) => item.module === entry)?.url).toBe(first[0]?.url);
    build('B');
    expect(await load(first)).toMatchObject([{ generation: 'A' }]);
    expect(pair.mock.calls.filter(([, , server]) => server === entry)).toHaveLength(1);
    const second = await select(true);
    expect(second[0]?.apiContract?.protocols).toEqual({ generation: 'B' });
    expect(await load(second)).toMatchObject([{ generation: 'B' }]);
    expect(pair.mock.calls.filter(([, , server]) => server === entry)).toHaveLength(2);
    await publish();
    expect(await select(false)).toEqual([]);
    fs.writeFileSync(path.join(directory, 'src/index.ts'), 'replacement');
    for (let i = 0; i < 2; i++) expect(await load(await select(true))).toEqual([]);
    expect(onNotice).toHaveBeenCalledWith(expect.stringContaining('waiting for po sync'));
    expect(fs.readFileSync(executions, 'utf8')).toBe('AB');
    build('C');
    await publish();
    expect(await load(await select(true))).toMatchObject([{ generation: 'C' }]);
    expect(fs.readFileSync(executions, 'utf8')).toBe('ABC');
    await select(false);
    fs.writeFileSync(path.join(directory, 'src/index.ts'), 'manual');
    managed = false;
    expect(await select(true)).toHaveLength(1);
    await select(false);
    managed = true;
    fs.unlinkSync(stamps);
    expect(await select(true)).toHaveLength(1);
    build('D');
    const tampered = await select(true);
    fs.writeFileSync(new URL('./chunk.mjs', tampered[0]!.url), 'export const value="X"');
    expect(await load(tampered)).toEqual([]);
    expect(onNotice).toHaveBeenCalledWith(expect.stringContaining('Snapshot integrity mismatch'));
    await expect(select(true)).rejects.toThrow(/integrity/);
    expect(independent).not.toHaveBeenCalledWith(entry);
    expect(fs.readFileSync(executions, 'utf8')).toBe('ABC');
  }, 30000);
  it('retains catalog origin for local shipped and non-shipped local or published packages', async () => {
    const root = workspace();
    installPoFixturePackages(root);
    for (const name of ['shipped', 'local-personal', 'third-party']) {
      const entry = writePackage(root, name);
      fs.writeFileSync(
        path.join(path.dirname(path.dirname(entry)), 'package.json'),
        JSON.stringify({
          name,
          type: 'module',
          exports: { './extensions/server': './dist/index.mjs', './package.json': './package.json' },
          poServer: { entry: './src/server.ts', dist: './dist/index.mjs', scopes: ['workspace'] },
        }),
      );
    }
    fs.mkdirSync(path.join(root, 'node_modules'), { recursive: true });
    fs.symlinkSync(path.join(root, 'packages', 'third-party'), path.join(root, 'node_modules', 'third-party'));
    fs.mkdirSync(path.join(root, '.po'));
    fs.writeFileSync(
      path.join(root, '.po', 'presets.yaml'),
      "layers:\n  local:\n    packages: ['../packages/shipped', '../packages/local-personal', 'third-party']\ndefaultPreset: test\npreset:\n  test: [local]\n",
    );
    const catalog = path.join(root, 'catalog.json');
    fs.writeFileSync(
      catalog,
      JSON.stringify({ version: 1, packages: { shipped: { version: '1.0.0', dependencies: [] } }, install: [] }),
    );
    const origins = async (environment: NodeJS.ProcessEnv) =>
      new Map(
        (
          await createBundlerService({ homeDirectory: root, environment, immutableRoot: root }).packageEntries(root)
        ).map(({ packageName, origin }) => [packageName, origin]),
      );
    const known = await origins({ PO_PACKAGE_CATALOG: catalog });
    expect(known.get('shipped')).toBe('po');
    expect(known.get('local-personal')).toBe('personal');
    expect(known.get('third-party')).toBe('personal');
    expect(known.get('@agimon-ai/po-config')).toBe('po');
    const installer = await import('../../src/composition/layerPackageInstaller');
    const catalogNames = vi.spyOn(installer, 'catalogPackageNames').mockResolvedValueOnce(undefined);
    const unknown = await origins({}).finally(() => catalogNames.mockRestore());
    expect(unknown.get('shipped')).toBe('unknown');
    expect(unknown.get('local-personal')).toBe('unknown');
    expect(unknown.get('third-party')).toBe('unknown');
    expect(unknown.get('@agimon-ai/po-config')).toBe('po');
  }, 90_000);

  it('reports broken declared contracts but keeps absent optional contracts quiet', async () => {
    const root = workspace();
    installPoFixturePackages(root);
    fs.mkdirSync(path.join(root, '.po'));
    fs.writeFileSync(path.join(root, '.po', 'presets.yaml'), 'defaultPreset: test\npreset:\n  test: []\nlayers: {}\n');
    const manifestPath = path.join(root, 'node_modules', '@agimon-ai/po-config', 'package.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    delete manifest.poServer.contracts;
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    const onNotice = vi.fn();
    const bundler = createBundlerService({
      homeDirectory: root,
      environment: {},
      immutableRoot: root,
      files: createNodePlatform().env(root),
      onNotice,
    });
    const absent = await bundler.packageEntries(root);
    expect(absent.find(({ packageName }) => packageName === '@agimon-ai/po-config')?.apiContract).toBeUndefined();
    expect(onNotice.mock.calls.filter(([message]) => message.startsWith('@agimon-ai/po-config: API contract'))).toEqual(
      [],
    );
    const invalid = path.join(path.dirname(manifestPath), 'invalid-contract.mjs');
    fs.writeFileSync(invalid, 'export default {};');
    const outside = path.join(root, 'outside-contract.mjs');
    fs.writeFileSync(outside, 'export default {};');
    fs.symlinkSync(outside, path.join(path.dirname(manifestPath), 'linked-contract.mjs'));
    for (const [dist, reason] of [
      ['../escape.mjs', 'Invalid contract entry'],
      ['./nested/../escape.mjs', 'Invalid contract entry'],
      ['./contract.mjs?variant', 'Invalid contract entry'],
      ['./linked-contract.mjs', 'Contract escapes package'],
      ['./invalid-contract.mjs', 'Invalid Po API contract'],
      ['./missing.mjs', 'Missing contract entry'],
    ]) {
      manifest.poServer.contracts = { dist };
      fs.writeFileSync(manifestPath, JSON.stringify(manifest));
      bundler.invalidate();
      onNotice.mockClear();
      if (reason === 'Invalid contract entry' || reason === 'Contract escapes package') {
        await expect(bundler.packageEntries(root)).rejects.toThrow(reason);
        continue;
      }
      const broken = await bundler.packageEntries(root);
      expect(broken.find(({ packageName }) => packageName === '@agimon-ai/po-config')?.apiContract).toBeUndefined();
      expect(onNotice).toHaveBeenCalledWith(`@agimon-ai/po-config: API contract unavailable (${reason})`);
    }
  });

  it('keeps prepared per-preset roots and providers until the next load replaces them', async () => {
    const root = workspace();
    installPoFixturePackages(root);
    const metadata = { version: 1, slots: [], fills: [], diagnostics: ['No matching host slot.'] };
    for (const name of ['first', 'second']) {
      const entry = writePackage(root, name);
      fs.writeFileSync(
        path.join(path.dirname(path.dirname(entry)), 'package.json'),
        JSON.stringify({
          name,
          version: '1.0.0',
          type: 'module',
          exports: { './extensions/server': './dist/index.mjs' },
          poServer: {
            entry: './src/server.ts',
            dist: './dist/index.mjs',
            scopes: ['session'],
            provides: { session: ['po/test-provider'] },
          },
          poWeb: { brain: metadata },
          poNative: { brain: { ...metadata, version: 2 } },
        }),
      );
    }
    fs.mkdirSync(path.join(root, '.po'));
    const select = (name: string) =>
      fs.writeFileSync(
        path.join(root, '.po', 'presets.yaml'),
        `layers:\n  local:\n    packages: ['../packages/${name}']\ndefaultPreset: test\npreset:\n  test: [local]\n`,
      );
    select('first');
    const onNotice = vi.fn();
    let invalidateDuringRead = false;
    const bundler = createBundlerService({
      onCompositions: () => {
        if (!invalidateDuringRead) return;
        invalidateDuringRead = false;
        select('second');
        bundler.invalidate();
      },
      files: createNodePlatform().env(root),
      homeDirectory: root,
      environment: {},
      immutableRoot: root,
      onNotice,
    });
    await writeTrustedWorkspaces(path.join(root, '.po'), [root]);
    const providers = (activeLayers = ['local']) =>
      bundler.expectedServiceProviders(root, 'po/test-provider', { preset: 'test', activeLayers });
    expect(providers()).toMatchObject({ status: 'unknown', reason: expect.stringContaining('not been prepared') });
    expect(() => bundler.packageRoots(root, 'test')).toThrow('await packageEntries first');
    expect(
      (await bundler.compositions(root)).flatMap((composition) =>
        composition.selections.filter((selection) => selection.outcome !== 'resolved'),
      ),
    ).toEqual([]);
    const entries = await bundler.packageEntries(root);
    const firstEntry = entries.find(({ packageName }) => packageName === 'first');
    expect(bundler.trustedStorageSources(entries)?.get('first')).toEqual({
      module: firstEntry!.module,
      url: firstEntry!.url,
    });
    expect(bundler.trustedStorageSources([...entries])).toBeUndefined();
    expect(firstEntry).toMatchObject({ provides: ['po/test-provider'], webMetadata: metadata });
    expect(firstEntry?.nativeMetadata).toBeUndefined();
    expect(onNotice).toHaveBeenCalledWith('first: invalid poNative.brain metadata unavailable');
    expect(providers()).toEqual({ status: 'known', providers: ['first'] });
    expect(providers([])).toEqual({ status: 'known', providers: [] });
    const first = path.join(root, 'packages', 'first');
    const second = path.join(root, 'packages', 'second');
    expect(bundler.packageRoots(root, 'test')).toContain(first);
    expect(bundler.packageRoots(root, 'test')).not.toContain(second);
    expect(bundler.packageRoots(root, 'other')).toEqual([]);

    // A watched change invalidates while other scope checks still read the roots their load prepared.
    bundler.invalidate();
    invalidateDuringRead = true;
    expect(bundler.packageRoots(root, 'test')).toContain(first);
    expect(bundler.packageRoots(root, 'test')).not.toContain(second);
    expect(providers()).toEqual({ status: 'known', providers: ['first'] });
    const refreshed = await bundler.packageEntries(root);
    expect(refreshed.some(({ packageName }) => packageName === 'second')).toBe(true);
    expect(refreshed).toBe(await bundler.packageEntries(root));
    expect(providers()).toEqual({ status: 'known', providers: ['second'] });
    expect(bundler.packageRoots(root, 'test')).toContain(second);
    expect(bundler.packageRoots(root, 'test')).not.toContain(first);
    expect(bundler.packageRoots(root)).toContain(second);
    expect(bundler.packageRoots(root)).not.toContain(first);
  }, 30_000);

  it('keeps optional packages out in Safe Mode across a config change, and loads them on a normal launch', async () => {
    const root = workspace();
    installPoFixturePackages(root);
    for (const name of ['first', 'second']) {
      const directory = path.dirname(path.dirname(writePackage(root, name)));
      fs.writeFileSync(
        path.join(directory, 'package.json'),
        JSON.stringify({
          name,
          version: '1.0.0',
          type: 'module',
          exports: { './extensions/server': './dist/index.mjs' },
          poServer: { entry: './src/index.ts', dist: './dist/index.mjs', scopes: ['host', 'session'] },
        }),
      );
    }
    fs.mkdirSync(path.join(root, '.po'));
    const select = (name: string) =>
      fs.writeFileSync(
        path.join(root, '.po', 'presets.yaml'),
        `layers:\n  local:\n    packages: ['../packages/${name}']\ndefaultPreset: test\npreset:\n  test: [local]\n`,
      );
    const launch = (safeMode?: boolean) => {
      const onCompositions = vi.fn();
      const files = createNodePlatform().env(root);
      const options = { files, homeDirectory: root, environment: {}, immutableRoot: root, onCompositions };
      return { onCompositions, bundler: createBundlerService({ ...options, safeMode }) };
    };
    const optional = (entries: readonly { packageName: string; origin?: string }[]) =>
      entries.filter(({ packageName }) => packageName === 'first' || packageName === 'second');
    select('first');
    const safe = launch(true);
    const entries = await safe.bundler.packageEntries(root);
    expect(optional(entries)).toEqual([]);
    expect(entries.map(({ packageName }) => packageName)).toEqual(
      expect.arrayContaining(['@agimon-ai/po-approval', '@agimon-ai/po-config', '@agimon-ai/po-network']),
    );
    const sources = safe.bundler.trustedStorageSources(entries);
    for (const name of ['@agimon-ai/po-approval', '@agimon-ai/po-wake', '@agimon-ai/po-audit-trail']) {
      const entry = entries.find(({ packageName }) => packageName === name);
      expect(entry).toBeDefined();
      expect(sources?.get(name)).toEqual({ module: entry?.module, url: entry?.url });
    }
    // The preset still names its layer, so a session saved with it resolves unchanged.
    expect(await safe.bundler.defaultSelection(root)).toMatchObject({ preset: 'test', activeLayers: ['local'] });
    expect(safe.bundler.packageRoots(root, 'test').some((directory) => directory.includes('/packages/first'))).toBe(
      false,
    );

    select('second');
    safe.bundler.invalidate();
    expect(optional(await safe.bundler.packageEntries(root))).toEqual([]);
    expect(safe.onCompositions).toHaveBeenCalledTimes(2);

    const normal = await launch().bundler.packageEntries(root);
    expect(optional(normal).map(({ packageName }) => packageName)).toEqual(['second']);
  }, 30_000);

  it('offers a workspace global-scope packages without loading them into the global root', async () => {
    const declare = (root: string, name: string, manifest: Record<string, unknown>) => {
      const entry = writePackage(root, name);
      fs.writeFileSync(
        path.join(path.dirname(path.dirname(entry)), 'package.json'),
        JSON.stringify({
          name,
          version: '1.0.0',
          type: 'module',
          exports: { './extensions/server': './dist/index.mjs' },
          ...manifest,
        }),
      );
      return path.dirname(path.dirname(entry));
    };
    const server = (scopes: string[]) => ({
      poServer: { entry: './src/server.ts', dist: './dist/index.mjs', scopes },
    });
    // A workspace document resolves paths from the workspace root; the global one from `~/.po`.
    const selectAll = (configDirectory: string, layer: string, names: string[]) => {
      fs.mkdirSync(configDirectory, { recursive: true });
      fs.writeFileSync(
        path.join(configDirectory, 'presets.yaml'),
        `layers:\n  ${layer}:\n    packages: [${names.map((name) => `'./packages/${name}'`).join(', ')}]\ndefaultPreset: test\npreset:\n  test: [${layer}]\n`,
      );
    };
    const home = workspace();
    const globalRoot = path.join(home, '.po');
    const first = path.join(home, 'first');
    const heldGlobally = declare(globalRoot, 'held', server(['host']));
    selectAll(globalRoot, 'globals', ['held']);
    const offered = declare(first, 'offered', server(['host', 'workspace']));
    const webOnly = declare(first, 'web-only', { poWeb: { pluginId: 'web-only', scopes: ['host'] } });
    const workspaceOnly = declare(first, 'workspace-only', server(['workspace']));
    selectAll(path.join(first, '.po'), 'local', ['offered', 'web-only', 'workspace-only']);
    const bundler = createBundlerService({
      files: createNodePlatform().env(home),
      homeDirectory: home,
      environment: {},
      // Everything imports in place: snapshots are covered below, and hashing Po per root is slow.
      immutableRoot: path.parse(home).root,
    });
    // The global bundle never carries a workspace's copy: the workspace instance offers its surface instead.
    const entries = await bundler.packageEntries(globalRoot);
    expect(entries.map((entry) => entry.packageName)).not.toContain('offered');
    expect(entries.filter((entry) => entry.module.startsWith(heldGlobally))).toHaveLength(1);
    expect(bundler.packageRoots(globalRoot)).not.toEqual(expect.arrayContaining([offered]));
    expect(await bundler.globalPackages(first)).toEqual([
      { name: 'offered', packageRoot: offered, server: true, version: '1.0.0' },
      { name: 'web-only', packageRoot: webOnly, server: false, version: '1.0.0' },
    ]);
    expect(bundler.packageRoots(first, 'test')).toEqual(expect.arrayContaining([offered, workspaceOnly]));
  });
});

describe('snapshotFiles', () => {
  it('reads overlapping export and shipped directories once per snapshot, without caching later changes', async () => {
    const root = workspace();
    const entry = writePackage(root, 'overlapping');
    const directory = path.dirname(path.dirname(entry));
    const dist = path.dirname(entry);
    const nested = path.join(dist, 'chunks');
    fs.mkdirSync(nested);
    fs.writeFileSync(path.join(nested, 'nested.mjs'), 'export default 1;\n');
    const manifest = JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8')) as object;
    fs.writeFileSync(
      path.join(directory, 'package.json'),
      JSON.stringify({ ...manifest, files: ['dist', 'dist/chunks'] }),
    );
    const files = createNodePlatform().env(root);
    const reads = vi.spyOn(files, 'listDirKinds');
    const metadata = vi.spyOn(files, 'listDir');
    const selected = await snapshotFiles(directory, entry, files);
    expect(metadata).not.toHaveBeenCalled();
    expect(reads.mock.calls.map(([name]) => name)).toEqual([dist, nested]);
    expect(selected).toEqual(
      [
        'dist/chunk.mjs',
        'dist/chunks/nested.mjs',
        'dist/index.mjs',
        'dist/po-runtime-identity.json',
        'dist/self.mjs',
        'package.json',
      ].map((name) => path.normalize(name)),
    );

    reads.mockClear();
    fs.writeFileSync(path.join(dist, 'new.mjs'), 'export default 2;\n');
    expect(await snapshotFiles(directory, entry, files)).toContain(path.join('dist', 'new.mjs'));
    expect(reads.mock.calls.map(([name]) => name)).toEqual([dist, nested]);
    fs.rmSync(path.join(dist, 'self.mjs'));
    await expect(snapshotFiles(directory, entry, files)).rejects.toThrow('declared entry is missing');
  });
});

describe('createPackageUrls', () => {
  it('pins both entries across a rebuild during settling and another rebuild after admission', async () => {
    const server = writePackage(workspace(), 'paired');
    const dist = path.dirname(server);
    const root = path.dirname(dist);
    const contract = path.join(dist, 'contract.mjs');
    const build = (generation: number) => {
      fs.writeFileSync(contract, 'export default ' + generation);
      fs.writeFileSync(server, 'export default ' + generation);
    };
    build(1);
    const sleep = vi.fn(async () => {}).mockImplementationOnce(async () => build(2));
    const urls = createPackageUrls({ settleMs: 1, sleep });
    const pinned = await urls.contractUrls(contract, root, server);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(snapshotRootOf(pinned.server!)).toBe(snapshotRootOf(pinned.contract));
    build(3);
    for (const url of [pinned.contract, pinned.server!]) {
      await verifySnapshot(url);
      expect(fs.readFileSync(fileURLToPath(url), 'utf8')).toBe('export default 2');
    }
    const next = await urls.contractUrls(contract, root, server);
    expect(next.server).not.toBe(pinned.server);
    expect(next.server).toBe(await urls.urlFor(server));
  });

  it('refuses a paired server modified after contract verification before executing it', async () => {
    const server = writePackage(workspace(), 'tampered');
    const dist = path.dirname(server);
    const urls = createPackageUrls(instant);
    const pair = await urls.contractUrls(path.join(dist, 'self.mjs'), path.dirname(dist), server);
    await verifySnapshot(pair.contract);
    fs.writeFileSync(fileURLToPath(pair.server!), 'export default 42');
    const load = vi.fn(async () => ({}));
    await expect(createSnapshotImporter(load)(pair.server!)).rejects.toThrow('Snapshot integrity mismatch');
    expect(load).not.toHaveBeenCalled();
  });

  it('never pairs missing, foreign, nested or in-place entries', async () => {
    const home = workspace();
    const server = writePackage(home, 'local');
    const dist = path.dirname(server);
    const root = path.dirname(dist);
    const contract = path.join(dist, 'self.mjs');
    const nested = path.join(dist, 'nested');
    fs.mkdirSync(nested);
    fs.writeFileSync(path.join(nested, 'package.json'), '{}');
    fs.writeFileSync(path.join(nested, 'server.mjs'), 'export default 1');
    const urls = createPackageUrls(instant);
    for (const entry of [
      path.join(dist, 'missing.mjs'),
      writePackage(home, 'foreign'),
      path.join(nested, 'server.mjs'),
    ])
      expect((await urls.contractUrls(contract, root, entry)).server).toBeUndefined();
    const immutable = createPackageUrls({ ...instant, immutableRoot: root });
    expect((await immutable.contractUrls(contract, root, server)).server).toBeUndefined();
  });
  it('gives exactly one new URL when one package out of N changes', async () => {
    const root = workspace();
    const entries = ['a', 'b', 'c', 'd'].map((name) => writePackage(root, name, name));
    const urls = createPackageUrls(instant);
    const before = await Promise.all(entries.map((entry) => urls.urlFor(entry)));
    expect(await Promise.all(entries.map((entry) => urls.urlFor(entry)))).toEqual(before);

    fs.writeFileSync(path.join(root, 'packages', 'c', 'dist', 'chunk.mjs'), 'export const value = "c2";\n');
    const after = await Promise.all(entries.map((entry) => urls.urlFor(entry)));
    expect(after.filter((url, index) => url !== before[index])).toEqual([after[2]]);
    // A fresh process maps unchanged content to the same URL.
    expect(await Promise.all(entries.map((entry) => createPackageUrls(instant).urlFor(entry)))).toEqual(after);
  });

  it('imports new code from the snapshot, with chunks and a self-import by name', async () => {
    const root = workspace();
    const entry = writePackage(root, 'self-pkg', 'one');
    const urls = createPackageUrls(instant);
    const first = await urls.urlFor(entry);
    expect(first).toContain(`/${SNAPSHOT_DIRECTORY.split(path.sep).join('/')}/`);
    expect(((await import(first)) as { value: string }).value).toBe('one');
    const self = await urls.urlFor(path.join(path.dirname(entry), 'self.mjs'));
    expect(((await import(self)) as { value: string }).value).toBe('one');
    const snapshot = path.dirname(path.dirname(fileURLToPath(first)));
    expect(fs.existsSync(path.join(snapshot, 'package.json'))).toBe(true);
    expect(fs.existsSync(path.join(snapshot, 'dist', 'index.d.mts'))).toBe(false);

    fs.writeFileSync(path.join(path.dirname(entry), 'chunk.mjs'), 'export const value = "two";\n');
    const second = await urls.urlFor(entry);
    expect(second).not.toBe(first);
    expect(((await import(second)) as { value: string }).value).toBe('two');
  });

  it('carries the resources a package ships in its files field', async () => {
    const root = workspace();
    const entry = writePackage(root, 'res-pkg');
    const directory = path.dirname(path.dirname(entry));
    const manifest = JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8')) as object;
    fs.writeFileSync(
      path.join(directory, 'package.json'),
      JSON.stringify({ ...manifest, files: ['dist', 'src/prompts', 'README.md', 'LICENSE', '*.txt'] }),
    );
    fs.mkdirSync(path.join(directory, 'src', 'prompts', 'po-use-x'), { recursive: true });
    fs.writeFileSync(path.join(directory, 'src', 'prompts', 'po-use-x', 'SKILL.md'), '# skill\n');
    fs.writeFileSync(path.join(directory, 'src', 'index.ts'), 'export {};\n');
    fs.writeFileSync(path.join(directory, 'README.md'), '# readme\n');
    const snapshot = path.dirname(path.dirname(fileURLToPath(await createPackageUrls(instant).urlFor(entry))));
    expect(fs.readFileSync(path.join(snapshot, 'src', 'prompts', 'po-use-x', 'SKILL.md'), 'utf8')).toBe('# skill\n');
    expect(fs.existsSync(path.join(snapshot, 'README.md'))).toBe(true);
    expect(fs.existsSync(path.join(snapshot, 'src', 'index.ts'))).toBe(false);
  });

  it('snapshots runtime export arrays without requiring type-only or wildcard targets', async () => {
    const root = workspace();
    const entry = writePackage(root, 'conditional');
    fs.writeFileSync(
      path.join(path.dirname(path.dirname(entry)), 'package.json'),
      JSON.stringify({
        name: 'conditional',
        type: 'module',
        exports: { '.': [{ types: './types/index.d.ts', import: './dist/index.mjs' }], './*': './dist/*.mjs' },
      }),
    );
    const url = await createPackageUrls(instant).urlFor(entry);
    expect(url).not.toBe(pathToFileURL(entry).href);
    expect(((await import(url)) as { value: string }).value).toBe('export default 1;\n');
  });

  it('imports a package under a versioned store in place', async () => {
    const root = workspace();
    const store = path.join(root, 'node_modules', '.pnpm', 'pkg@1.0.0', 'node_modules');
    const entry = writePackage(store, 'pkg');
    expect(fileURLToPath(await createPackageUrls(instant).urlFor(entry))).toBe(entry);
    expect(fs.existsSync(path.join(store, 'packages', 'pkg', SNAPSHOT_DIRECTORY))).toBe(false);
  });

  it('imports the host payload in place without writing to its read-only package, but still snapshots mutable siblings', async () => {
    const root = workspace();
    const payload = path.join(root, 'Po.app', 'Contents', 'Resources', 'runtime');
    const entry = writePackage(payload, 'packaged');
    const packageRoot = path.dirname(path.dirname(entry));
    const urls = createBundlerService({ homeDirectory: root, environment: {}, immutableRoot: payload }).packageUrls;
    fs.chmodSync(packageRoot, 0o555);
    try {
      expect(fileURLToPath(await urls.urlFor(entry))).toBe(entry);
      expect(fs.existsSync(path.join(packageRoot, SNAPSHOT_DIRECTORY))).toBe(false);
      const mutable = writePackage(`${payload}-source`, 'mutable');
      expect(fileURLToPath(await urls.urlFor(mutable))).not.toBe(mutable);
      expect(fs.existsSync(path.join(path.dirname(path.dirname(mutable)), SNAPSHOT_DIRECTORY))).toBe(true);
    } finally {
      fs.chmodSync(packageRoot, 0o755);
    }
  });

  it('canonicalizes an immutable payload root and entries reached through a symlink', async () => {
    const root = workspace();
    const payload = path.join(root, 'payload');
    const entry = writePackage(payload, 'packaged');
    const alias = path.join(root, 'alias');
    fs.symlinkSync(payload, alias, 'dir');
    const urls = createPackageUrls({ ...instant, immutableRoot: alias });
    expect(await urls.urlFor(path.join(alias, path.relative(payload, entry)))).toBe(pathToFileURL(entry).href);
    expect(fs.existsSync(path.join(path.dirname(path.dirname(entry)), SNAPSHOT_DIRECTORY))).toBe(false);
  });
  it('waits out a build in progress and refuses a package with a missing entry', async () => {
    const root = workspace();
    const entry = writePackage(root, 'building', 'old');
    let reads = 0;
    const urls = createPackageUrls({
      settleMs: 300,
      sleep: async (ms) => {
        expect(ms).toBe(300);
        // The build is still writing during the first settle window.
        if (reads++ === 0)
          fs.writeFileSync(path.join(path.dirname(entry), 'chunk.mjs'), 'export const value = "new";\n');
      },
    });
    const url = await urls.urlFor(entry);
    expect(reads).toBe(2);
    expect(((await import(url)) as { value: string }).value).toBe('new');

    fs.rmSync(path.join(path.dirname(entry), 'self.mjs'));
    fs.writeFileSync(path.join(path.dirname(entry), 'chunk.mjs'), 'export const value = "newer";\n');
    await expect(urls.urlFor(entry)).rejects.toThrow('declared entry is missing');
  });

  it('waits out files a build deletes while they are read, instead of failing the import', async () => {
    const root = workspace();
    const entry = writePackage(root, 'rebuilt', 'old');
    const dist = path.dirname(entry);
    const chunk = path.join(dist, 'chunk.mjs');
    const platform = createNodePlatform().env(root);
    let vanished = 0;
    // The chunk is listed, then gone when it is read: a build emptied `dist` in between.
    const files = new Proxy(platform, {
      get(target, key, receiver) {
        if (key === 'readBinaryFile')
          return async (file: string, ...rest: unknown[]) =>
            file === chunk && vanished++ === 0
              ? { ok: false, error: new FileError({ code: 'not_found', message: 'gone mid-build', path: file }) }
              : (target.readBinaryFile as (...args: unknown[]) => unknown)(file, ...rest);
        return Reflect.get(target, key, receiver) as unknown;
      },
    }) as FileSystem;
    const waits: number[] = [];
    const urls = createPackageUrls({
      files,
      settleMs: 0,
      sleep: async () => {
        waits.push(waits.length);
        // A later wait finds the rebuilt `dist` back in place.
        if (!fs.existsSync(entry)) writePackage(root, 'rebuilt', 'new');
      },
    });
    expect(((await import(await urls.urlFor(entry))) as { value: string }).value).toBe('old');
    // The failed read was followed by fresh ones rather than ending the import.
    expect(vanished).toBeGreaterThan(1);

    // Then the whole `dist` is gone while the next session opens, entry included.
    fs.rmSync(dist, { recursive: true });
    expect(((await import(await urls.urlFor(entry))) as { value: string }).value).toBe('new');
    expect(waits.length).toBeGreaterThan(1);
    // A failed copy leaves no staging directory behind.
    const snapshots = path.join(root, 'packages', 'rebuilt', SNAPSHOT_DIRECTORY);
    expect(fs.readdirSync(snapshots).filter((name) => name.startsWith('.'))).toEqual([]);
  });

  it('prunes older snapshots of a package on its first snapshot in a process', async () => {
    const root = workspace();
    const entry = writePackage(root, 'pruned', 'one');
    const snapshots = path.join(root, 'packages', 'pruned', SNAPSHOT_DIRECTORY);
    const first = createPackageUrls(instant);
    await first.urlFor(entry);
    fs.writeFileSync(path.join(path.dirname(entry), 'chunk.mjs'), 'export const value = "two";\n');
    await first.urlFor(entry);
    // The same process keeps the older snapshot for sessions that still use it.
    expect(fs.readdirSync(snapshots)).toHaveLength(2);
    // Written before this process started, as a previous Po process would have left them.
    const past = new Date(performance.timeOrigin - 60_000);
    for (const name of fs.readdirSync(snapshots)) {
      fs.renameSync(
        path.join(snapshots, name, '.pin-' + String(process.pid)),
        path.join(snapshots, name, '.pin-99999999'),
      );
      fs.utimesSync(path.join(snapshots, name), past, past);
    }
    const current = path
      .relative(snapshots, fileURLToPath(await createPackageUrls(instant).urlFor(entry)))
      .split(path.sep)[0];
    expect(fs.readdirSync(snapshots)).toEqual([current]);
  });

  it('keeps snapshots a concurrent Po process wrote or is still writing when it prunes', async () => {
    const root = workspace();
    const entry = writePackage(root, 'shared', 'one');
    const snapshots = path.join(root, 'packages', 'shared', SNAPSHOT_DIRECTORY);
    const past = new Date(performance.timeOrigin - 60_000);
    // Another process snapshotted a different build after this one started, and is copying a third.
    const concurrent = path.join(snapshots, 'b'.repeat(64));
    const staging = path.join(snapshots, `.${'c'.repeat(64)}.${String(process.pid)}.uuid`);
    const abandoned = path.join(snapshots, `.${'d'.repeat(64)}.99999999.uuid`);
    const pinned = path.join(snapshots, 'f'.repeat(64));
    fs.mkdirSync(path.join(pinned, '.pin-' + String(process.pid)), { recursive: true });
    fs.utimesSync(pinned, past, past);
    // A pre-pin process may still serve its snapshot long after another environment starts.
    const legacy = path.join(snapshots, 'a'.repeat(32));
    fs.mkdirSync(path.join(legacy, 'dist'), { recursive: true });
    fs.utimesSync(legacy, past, past);
    const stale = path.join(snapshots, 'e'.repeat(64));
    fs.mkdirSync(path.join(stale, '.pin-99999999'), { recursive: true });
    for (const directory of [concurrent, staging, abandoned, stale]) fs.mkdirSync(directory, { recursive: true });
    for (const directory of [staging, abandoned, stale]) fs.utimesSync(directory, past, past);

    const current = path
      .relative(snapshots, fileURLToPath(await createPackageUrls(instant).urlFor(entry)))
      .split(path.sep)[0];

    expect(fs.readdirSync(snapshots).sort()).toEqual(
      [current, path.basename(concurrent), path.basename(staging), path.basename(pinned), path.basename(legacy)].sort(),
    );
  });
});

describe('executable admission', () => {
  it('pins migrations and sibling chunks even across same-size, same-mtime rebuilds', async () => {
    const entry = writePackage(workspace(), 'pinned');
    const root = path.dirname(path.dirname(entry));
    fs.writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({ poServer: { dist: './dist/index.mjs', migrations: { dist: './sql/run.mjs' } } }),
    );
    fs.mkdirSync(path.join(root, 'sql'));
    fs.writeFileSync(path.join(root, 'sql/run.mjs'), 'export {default} from "./part.mjs"');
    const chunk = path.join(root, 'sql/part.mjs');
    fs.writeFileSync(chunk, 'export default "B"');
    const time = new Date(1000000000);
    fs.utimesSync(chunk, time, time);
    const urls = createPackageUrls(instant);
    const before = await urls.urlFor(entry);
    const migration = new URL('../sql/run.mjs', before).href;
    expect(snapshotRootOf(migration)).toBe(snapshotRootOf(before));
    const digest = await executableGraphSha256(migration);
    expect((await verifySnapshot(before)).snapshotContentHash).toBe(path.basename(snapshotRootOf(before)!));
    fs.writeFileSync(chunk, 'export default "C"');
    fs.utimesSync(chunk, time, time);
    const after = await urls.urlFor(entry);
    const identity = (moduleUrl: string) => ({ moduleUrl, contentRevision: null });
    expect(effectiveBuildIdentity(identity(before))).not.toBe(effectiveBuildIdentity(identity(after)));
    expect(approvalContentRevision(identity(after))).toBeNull();
    await verifyExecutableGraph(migration, digest);
    expect((await import(migration)).default).toBe('B');
    fs.writeFileSync(new URL('./part.mjs', migration), 'export default "X"');
    await expect(verifyExecutableGraph(migration, digest)).rejects.toThrow(/integrity/);
  });

  it.each([
    'import "./missing.mjs"',
    'export * from "../../outside.mjs"',
    'import(name)',
    'import { createRequire as make } from "node:module"; make(import.meta.url)(name)',
    'import * as loader from "module"',
    'const alias = require; alias(name)',
    'function f(require){ require("./chunk.mjs") }',
    'import "missing-package"',
  ])('rejects unresolved edges: %s', async (code) => {
    const entry = writePackage(workspace(), 'invalid');
    fs.writeFileSync(entry, code);
    await expect(executableGraphSha256(await createPackageUrls(instant).urlFor(entry))).rejects.toThrow(/Unresolved/);
  });

  it('classifies unbundled Po dependencies and ABI singletons as restart-only', () => {
    for (const name of ['effect', '@agimon-ai/po-di', '@agimon-ai/po-core', '@agimon-ai/po-contract'])
      expect(classifyRuntimeChange(name)).toBe('restart-required');
    expect(classifyRuntimeChange('@agimon-ai/po-example', true)).toBe('restart-required');
    expect(classifyRuntimeChange('@agimon-ai/po-example')).toBe('reload');
  });

  it('loads a packed participant using coordinator-owned cells', async () => {
    const root = workspace();
    const entry = writePackage(root, 'participant');
    fs.writeFileSync(
      entry,
      [
        'import {DI_TX_PARTICIPANT_SYMBOL, diRuntimeInstanceId} from "@agimon-ai/po-di/transaction";',
        'export default factory => {',
        '  const cell = factory.createCell(42);',
        '  return { diRuntimeInstanceId, cells:[cell], [DI_TX_PARTICIPANT_SYMBOL]() {',
        '    return { view:43, prepareCommit:() => [factory.createSwap(cell,42,43)], abort() {} };',
        '  }};',
        '};',
      ].join('\n'),
    );
    execFileSync('npm', ['pack', '--ignore-scripts', '--pack-destination', root], {
      cwd: path.dirname(path.dirname(entry)),
      stdio: 'pipe',
    });
    execFileSync('tar', ['-xzf', 'participant-1.0.0.tgz'], { cwd: root });
    const url = await createPackageUrls(instant).urlFor(path.join(root, 'package/dist/index.mjs'));
    const di = new URL('../../../../core/po-di/', import.meta.url);
    fs.mkdirSync(path.join(root, 'node_modules/@agimon-ai'), { recursive: true });
    fs.symlinkSync(fileURLToPath(di), path.join(root, 'node_modules/@agimon-ai/po-di'), 'dir');
    // Run native ESM: Vitest's transformed coordinator would have a different runtime symbol.
    const program = [
      'import {DiTransactionCoordinator} from "@agimon-ai/po-di/transaction";',
      'import makeParticipant from ' + JSON.stringify(url) + ';',
      'const coordinator = new DiTransactionCoordinator(() => true);',
      'const participant = makeParticipant(coordinator.factory);',
      'const transaction = coordinator.begin();',
      'const view = transaction.stage("participant",participant,undefined);',
      'transaction.prepareCommit();',
      'const cell = participant.cells[0];',
      'console.log(JSON.stringify([view,cell.read(),transaction.commit(),cell.read()]));',
    ].join('\n');
    const output = execFileSync(process.execPath, ['--input-type=module', '-e', program], {
      cwd: root,
      encoding: 'utf8',
    });
    expect(JSON.parse(output)).toEqual([43, 42, true, 43]);
  });
});

it('evicts a hung import and retries with fresh sibling URLs and the original bytes', async () => {
  const entry = writePackage(workspace(), 'retry', 'before');
  const url = await createPackageUrls(instant).urlFor(entry);
  const importer = vi.fn(async (target: string) => (target === url ? new Promise<never>(() => {}) : import(target)));
  const load = createLiveModuleCache(createSnapshotImporter(importer, 100));
  await expect(load(url)).rejects.toThrow('timed out');
  fs.writeFileSync(entry, 'throw new Error()');
  await expect(load(url)).resolves.toMatchObject({ value: 'before' });
  expect(new URL('./chunk.mjs', importer.mock.calls[1]![0]).href).not.toBe(new URL('./chunk.mjs', url).href);
});

it('admits the host plugin ABI but rejects a package-local shadow', async () => {
  const root = workspace();
  const entry = writePackage(root, 'contracts');
  fs.writeFileSync(entry, 'import "@agimon-ai/po-core/pluginAbi"');
  const link = path.join(root, 'node_modules/@agimon-ai/po-core');
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.symlinkSync(fileURLToPath(new URL('../../../../core/po-core/', import.meta.url)), link, 'dir');
  const url = await createPackageUrls(instant).urlFor(entry);
  const digest = await executableGraphSha256(url);
  // Alter only transitive host chunks through the injected reader, never the installed build.
  const files = createNodePlatform().env(root);
  const read = files.readBinaryFile.bind(files);
  const hostRoot = fs.realpathSync(link);
  vi.spyOn(files, 'readBinaryFile').mockImplementation(async (file, context) => {
    const result = await read(file, context);
    if (result.ok && file.startsWith(hostRoot + path.sep) && file.endsWith('.mjs') && !file.endsWith('pluginAbi.mjs'))
      return { ...result, value: new Uint8Array([...result.value, 32]) };
    return result;
  });
  await expect(verifyExecutableGraph(url, digest, files)).rejects.toThrow(/integrity/);
  fs.unlinkSync(link);
  fs.mkdirSync(link);
  fs.writeFileSync(
    path.join(link, 'package.json'),
    JSON.stringify({ name: '@agimon-ai/po-core', exports: { './pluginAbi': './fake.mjs' } }),
  );
  fs.writeFileSync(path.join(link, 'fake.mjs'), 'export default 0');
  await expect(verifyExecutableGraph(url, digest)).rejects.toThrow(/Shadowed/);
});

it('refuses executable symlinks outside the package and tampering on snapshot reuse', async () => {
  const root = workspace();
  const entry = writePackage(root, 'symlink');
  const urls = createPackageUrls(instant);
  const url = await urls.urlFor(entry);
  fs.writeFileSync(new URL('./chunk.mjs', url), 'export const value=1');
  await expect(urls.urlFor(entry)).rejects.toThrow(/integrity/);
  const importer = vi.fn();
  await expect(createSnapshotImporter(importer)(url)).rejects.toThrow(/integrity/);
  expect(importer).not.toHaveBeenCalled();
  const outside = path.join(root, 'outside.mjs');
  fs.writeFileSync(outside, 'export default 0');
  fs.symlinkSync(outside, path.join(path.dirname(entry), 'other.mjs'));
  await expect(urls.urlFor(entry)).rejects.toThrow(/canonical/);
});

it('restarts shared cold discovery when publication changes between fence reads', async () => {
  const root = workspace();
  const source = await import('../../src/builders/server/packageUrl');
  const fence = vi.spyOn(source, 'packageFence').mockResolvedValueOnce(new Map([[root, 'before']]));
  const bundler = createBundlerService({ homeDirectory: root, environment: {}, readOnly: true });
  const pending = bundler.packageEntries(root);
  expect(bundler.packageEntries(root)).toBe(pending);
  await pending;
  expect(fence).toHaveBeenCalledTimes(4);
  fence.mockRestore();
});

it('keeps the last verified package during a fenced write and only advances on complete bytes', async () => {
  const entry = writePackage(workspace(), 'fenced');
  const root = path.dirname(path.dirname(entry));
  const marker = path.join(root, '.po-publication');
  const urls = createPackageUrls({ settleMs: 0 });
  const first = await urls.urlFor(entry);
  fs.writeFileSync(marker + '.lock', 'busy');
  fs.unlinkSync(path.join(root, 'dist/self.mjs'));
  fs.writeFileSync(entry, 'export const value=2');
  expect(await urls.urlFor(entry)).toBe(first);
  fs.writeFileSync(path.join(root, 'dist/self.mjs'), 'export {}');
  fs.writeFileSync(marker, 'next');
  fs.unlinkSync(marker + '.lock');
  expect(await urls.urlFor(entry)).not.toBe(first);
});
