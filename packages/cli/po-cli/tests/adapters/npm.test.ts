import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createNodeNpm, parseNpmSpecifier } from '../../src/builders/npm';
import { syncLockPath, withSyncLock } from '../../src/composition/syncService';
const installer = vi.hoisted(() => vi.fn());
vi.mock('@agimon-ai/po-host-node/runtimePackages', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agimon-ai/po-host-node/runtimePackages')>()),
  installRuntimePackages: installer,
}));

const directories: string[] = [];
afterEach(async () => {
  installer.mockReset();
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function workspace() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'po-npm-'));
  directories.push(root);
  return {
    poHome: path.join(root, 'po-home'),
    homeDirectory: root,
    temporaryDirectory: root,
    environment: {},
  };
}

async function installFixture({ dir }: { dir: string }) {
  const manifest = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8')) as {
    dependencies: Record<string, string>;
  };
  for (const [name, version] of Object.entries(manifest.dependencies)) {
    const directory = path.join(dir, 'node_modules', name);
    await mkdir(directory, { recursive: true });
    await writeFile(
      path.join(directory, 'package.json'),
      JSON.stringify({
        name,
        version,
        type: 'module',
        exports: { '.': './index.mjs', './sync': './sync.cjs' },
      }),
    );
    await writeFile(
      path.join(directory, 'index.mjs'),
      `export const version = ${JSON.stringify(version)}; export default (n) => n * 2;`,
    );
    await writeFile(path.join(directory, 'sync.cjs'), 'module.exports = (n) => n + 1;');
  }
}

describe('parseNpmSpecifier', () => {
  it.each([
    ['npm:effect', 'effect', '*', 'effect'],
    ['npm:csv-parse@^5/sync', 'csv-parse', '^5', 'csv-parse/sync'],
    ['npm:@scope/pkg@1.2.3/sub/path.js', '@scope/pkg', '1.2.3', '@scope/pkg/sub/path.js'],
    ['npm:pkg@>=1 <3', 'pkg', '>=1 <3', 'pkg'],
    ['npm:pkg@1.2.3+build.1', 'pkg', '1.2.3+build.1', 'pkg'],
  ])('parses %s', (specifier, name, version, module) => {
    expect(parseNpmSpecifier(specifier)).toMatchObject({
      name,
      version,
      module,
    });
  });

  it.each([
    'effect',
    'node:fs',
    'npm:https://example.com/a',
    'npm:file:../x',
    'npm:pkg@npm:other',
    'npm:pkg@',
    'npm:pkg/../escape',
    'npm:pkg/./x',
    'npm:pkg//x',
    'npm:pkg\\x',
    'npm:pkg/#x',
    'npm:pkg/%2e%2e/x',
    'npm:pkg@github:user/repo',
    'npm:pkg/',
    'npm:pkg@ ',
  ])('rejects %s before installing', (specifier) => {
    expect(() => parseNpmSpecifier(specifier)).toThrow('Invalid npm import');
    expect(installer).not.toHaveBeenCalled();
  });
});

describe('createNodeNpm', () => {
  it.skipIf(process.env.PO_CODEMODE_NPM_SMOKE !== '1')(
    'installs a real registry package through upm',
    async () => {
      const runtime = await vi.importActual<typeof import('@agimon-ai/po-host-node/runtimePackages')>(
        '@agimon-ai/po-host-node/runtimePackages',
      );
      installer.mockImplementation(runtime.installRuntimePackages);
      const npm = createNodeNpm(await workspace());
      const module = await npm.import('npm:is-number@7', {
        sessionId: 'registry-smoke',
      });
      expect((module.default as (input: unknown) => boolean)(42)).toBe(true);
      expect((module.default as (input: unknown) => boolean)('not-a-number')).toBe(false);
    },
    120_000,
  );

  it('loads builtin-named registry packages through their native exports, including after loader restart', async () => {
    installer.mockImplementation(installFixture);
    const host = await workspace();
    const options = { sessionId: 'builtin-name' };
    const npm = createNodeNpm(host);
    const root = await npm.import('npm:events@1', options);
    expect(root.version).toBe('1');
    expect((root.default as (n: number) => number)(3)).toBe(6);
    const subpath = await npm.import('npm:events@1/sync', options);
    expect((subpath.default as (n: number) => number)(3)).toBe(4);
    expect(await createNodeNpm(host).import('npm:events@1', options)).toBe(root);
  });

  it('loads validated node: built-ins without installing and honours abort around the import', async () => {
    const npm = createNodeNpm(await workspace());
    const os = await npm.import('node:os', { sessionId: 'builtin' });
    expect(os.EOL).toBe(path.sep === '/' ? '\n' : '\r\n');
    expect((await npm.import('node:crypto', { sessionId: 'builtin' })).createHash).toBeTypeOf('function');
    expect((await npm.import('node:stream/promises', { sessionId: 'builtin' })).pipeline).toBeTypeOf('function');
    await expect(npm.import('node:nope', { sessionId: 'builtin' })).rejects.toThrow('Unknown Node built-in');
    const controller = new AbortController();
    controller.abort();
    await expect(
      npm.import('node:os', {
        sessionId: 'builtin',
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(installer).not.toHaveBeenCalled();
  });

  it('shares one hub install across sessions and refuses a conflicting selector', async () => {
    installer.mockImplementation(installFixture);
    const host = await workspace();
    const npm = createNodeNpm(host);
    const options = { sessionId: 'session-1' };
    const [first, same, subpath] = await Promise.all([
      npm.import('npm:@scope/pkg@1', options),
      npm.import('npm:@scope/pkg@1', options),
      npm.import('npm:@scope/pkg@1/sync', options),
    ]);
    expect(first).toBe(same);
    expect(first.version).toBe('1');
    expect((first.default as (n: number) => number)(3)).toBe(6);
    expect((subpath.default as (n: number) => number)(3)).toBe(4);
    expect(installer).toHaveBeenCalledTimes(1);
    expect(
      await createNodeNpm(host).import('npm:@scope/pkg@1', {
        sessionId: 'session-2',
      }),
    ).toBe(first);
    await expect(npm.import('npm:@scope/pkg@2', options)).rejects.toThrow('hub already uses @scope/pkg@1');
    expect(installer).toHaveBeenCalledTimes(1);
    expect(installer.mock.calls[0]?.[0]).toMatchObject({
      dir: path.join(host.poHome, 'runtime'),
      preferOffline: true,
    });
  });

  it('allows a retry after an install fails', async () => {
    installer.mockRejectedValueOnce(new Error('registry down')).mockImplementationOnce(installFixture);
    const npm = createNodeNpm(await workspace());
    await expect(npm.import('npm:pkg@1', { sessionId: 'retry' })).rejects.toThrow('registry down');
    expect((await npm.import('npm:pkg@1', { sessionId: 'retry' })).version).toBe('1');
    expect(installer).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])(
    'retries a failed promotion of a transitive package (partially installed: %s)',
    async (partial) => {
      const host = await workspace();
      const dir = path.join(host.poHome, 'runtime');
      const packageRoot = path.join(dir, 'node_modules/pkg');
      await mkdir(packageRoot, { recursive: true });
      await writeFile(path.join(dir, 'package.json'), JSON.stringify({ private: true }));
      await writeFile(
        path.join(packageRoot, 'package.json'),
        JSON.stringify({
          name: 'pkg',
          version: '1',
          type: 'module',
          exports: './index.mjs',
        }),
      );
      await writeFile(path.join(packageRoot, 'index.mjs'), 'export const version = "1";');
      installer
        .mockImplementationOnce(async (options) => {
          if (partial) await installFixture(options);
          throw new Error('install interrupted');
        })
        .mockImplementation(installFixture);
      const npm = createNodeNpm(host);
      await expect(npm.import('npm:pkg@2', { sessionId: 'first' })).rejects.toThrow('install interrupted');
      expect((await npm.import('npm:pkg@2', { sessionId: 'retry' })).version).toBe('2');
      expect((await createNodeNpm(host).import('npm:pkg@2', { sessionId: 'warm' })).version).toBe('2');
      expect(installer).toHaveBeenCalledTimes(2);
    },
  );

  it('reuses the successfully resolved version of a range across loader restarts', async () => {
    installer.mockImplementation(async (options) => {
      await installFixture(options);
      const root = path.join(options.dir, 'node_modules/pkg');
      const manifest = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
      manifest.version = '2.1.0';
      await writeFile(path.join(root, 'package.json'), JSON.stringify(manifest));
      await writeFile(path.join(root, 'index.mjs'), 'export const version = "2.1.0";');
    });
    const host = await workspace();
    expect((await createNodeNpm(host).import('npm:pkg@^2', { sessionId: 'first' })).version).toBe('2.1.0');
    expect((await createNodeNpm(host).import('npm:pkg@^2', { sessionId: 'second' })).version).toBe('2.1.0');
    expect(installer).toHaveBeenCalledTimes(1);
  });
  it('keeps installing for other callers but never evaluates for an aborted run', async () => {
    let finish!: () => void;
    installer.mockImplementation(async (options) => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      await installFixture(options);
      const packageFile = path.join(options.dir, 'node_modules/pkg/index.mjs');
      await writeFile(packageFile, 'throw new Error("evaluated after abort");');
    });
    const npm = createNodeNpm(await workspace());
    const controller = new AbortController();
    const load = npm.import('npm:pkg@1', {
      sessionId: 'abort',
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    controller.abort();
    finish();
    await expect(load).rejects.toMatchObject({ name: 'AbortError' });
    await expect(npm.import('npm:pkg@1', { sessionId: 'abort' })).rejects.toThrow('evaluated after abort');
    expect(installer).toHaveBeenCalledTimes(1);
  });

  it('rejects aborted requests without installation', async () => {
    const npm = createNodeNpm(await workspace());
    const controller = new AbortController();
    controller.abort();
    await expect(npm.import('npm:pkg', { sessionId: 'x', signal: controller.signal })).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(installer).not.toHaveBeenCalled();
  });
  it('restores an import after sync drops its dependency and runtime files', async () => {
    installer.mockImplementation(installFixture);
    const host = await workspace();
    const npm = createNodeNpm(host);
    await npm.import('npm:pkg@1', { sessionId: 'first' });
    const directory = path.join(host.poHome, 'runtime');
    const manifestPath = path.join(directory, 'package.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    delete manifest.dependencies.pkg;
    await writeFile(manifestPath, JSON.stringify(manifest));
    await rm(path.join(directory, 'node_modules'), { recursive: true });
    expect((await npm.import('npm:pkg@1', { sessionId: 'second' })).version).toBe('1');
    expect(installer).toHaveBeenCalledTimes(2);
    await expect(npm.import('npm:pkg@2', { sessionId: 'second' })).rejects.toThrow('hub already uses pkg@1');
  });

  it('refuses existing Po dependencies and catalogue packages before installing', async () => {
    const host = await workspace();
    const directory = path.join(host.poHome, 'runtime');
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, 'package.json'), JSON.stringify({ dependencies: { pkg: '1' } }));
    await expect(createNodeNpm(host).import('npm:pkg@1', { sessionId: 'x' })).rejects.toThrow(
      'Po manages this runtime dependency',
    );
    const catalog = path.join(host.homeDirectory, 'catalog.json');
    await writeFile(
      catalog,
      JSON.stringify({
        version: 1,
        packages: { other: { version: '1', dependencies: [] } },
      }),
    );
    await expect(
      createNodeNpm({
        ...host,
        environment: { PO_PACKAGE_CATALOG: catalog },
      }).import('npm:other@1', {
        sessionId: 'x',
      }),
    ).rejects.toThrow('Po manages this runtime dependency');
    expect(installer).not.toHaveBeenCalled();
  });

  it('waits for sync, aborts a waiting import and releases the lock on failure', async () => {
    installer.mockImplementation(installFixture);
    const host = await workspace();
    let release!: () => void;
    const held = withSyncLock(
      host.poHome,
      undefined,
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    const npm = createNodeNpm(host);
    const controller = new AbortController();
    const aborted = npm.import('npm:pkg@1', {
      sessionId: 'wait',
      signal: controller.signal,
    });
    const loaded = npm.import('npm:pkg@1', { sessionId: 'other' });
    controller.abort();
    await expect(aborted).rejects.toMatchObject({ name: 'AbortError' });
    expect(installer).not.toHaveBeenCalled();
    release();
    await held;
    expect((await loaded).version).toBe('1');
    await expect(readFile(syncLockPath(host.poHome))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(
      withSyncLock(host.poHome, undefined, async () => {
        throw new Error('failed');
      }),
    ).rejects.toThrow('failed');
    await expect(readFile(syncLockPath(host.poHome))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });
});
