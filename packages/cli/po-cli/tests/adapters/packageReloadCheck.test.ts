import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createHeadlessHub } from '@agimon-ai/po-core/headlessHub';
import { loadServerPackages } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createBundlerService } from '../../src/builders/server/bundlerService';
import { createIdleRestart } from '../../src/builders/server/idleRestart';
import {
  createLiveModuleCache,
  createPackageReloadCheck,
  createScopeCheckQueue,
  matchingReloads,
  validateWorkspaceReload,
  validateReloadSelection,
  packageDrift,
  type ScopePackageIdentity,
} from '../../src/builders/server/packageReloadCheck';
import { createPackageUrls } from '../../src/builders/server/packageUrl';
import { classifyPackageChange } from '../../src/builders/server/watcherService';

it('allows an independent workspace revision but gates a matching pending host build', () => {
  const planned = new Map([['po-lint', 'workspace']]);
  const live = new Map([['po-lint', 'host']]);
  expect(() => validateWorkspaceReload(planned, live, live)).not.toThrow();
  expect(() => validateWorkspaceReload(planned, new Map(), live)).not.toThrow();
  expect(() => validateWorkspaceReload(planned, planned, live)).toThrow(/po-lint.*host/);
  expect(() => validateWorkspaceReload(planned, planned, new Map())).toThrow(/po-lint.*host/);
  expect(() => validateWorkspaceReload(planned, planned, planned)).not.toThrow();
});
it('detects host drift without offering a snapshot hash for approval', () => {
  const snapshot = 'a'.repeat(64);
  const candidate = { identity: snapshot, revision: null };
  expect(packageDrift('host', 'example', null, candidate)).toEqual({
    packageName: 'example',
    loaded: null,
    built: null,
    changed: true,
  });
  expect(packageDrift('host', 'example', snapshot, candidate).changed).toBe(false);
  expect(packageDrift('workspace', 'example', null, candidate).built).toBe(snapshot);
  expect(packageDrift('host', 'example', null, { identity: snapshot, revision: snapshot }).built).toBe(snapshot);
  expect(packageDrift('host', 'example', snapshot, undefined)).toMatchObject({
    built: null,
    changed: true,
    removalRevision: `remove:${snapshot}`,
  });
  expect(packageDrift('host', 'example', 'old', candidate)).not.toHaveProperty('removalRevision');
});

it('limits graph reload to the same successful builds, rejecting stale child selections', () => {
  const parent = new Map([
    ['added', 'v1'],
    ['edited', 'v2'],
    ['other-copy', 'v2'],
    ['failed', 'v2'],
    ['host-only', 'v1'],
  ]);
  const child = new Map([
    ['added', 'v1'],
    ['edited', 'v2'],
    ['other-copy', 'v3'],
    ['failed', 'v2'],
    ['unrelated', 'v1'],
  ]);
  const planned = matchingReloads(parent, child, new Set(['failed']));
  expect([...planned]).toEqual([
    ['added', 'v1'],
    ['edited', 'v2'],
  ]);
  expect(() => validateReloadSelection(planned, child)).not.toThrow();
  child.set('edited', 'v3');
  expect(() => validateReloadSelection(planned, child)).toThrow(/edited/);
  child.delete('added');
  expect(() => validateReloadSelection(planned, child)).toThrow(/added/);
});

const temporary: string[] = [];
afterEach(() => {
  for (const directory of temporary.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
  delete (globalThis as { __poReloadEvents?: string[] }).__poReloadEvents;
});

function workspace(): string {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-reload-check-')));
  temporary.push(directory);
  return directory;
}

/** A local package whose built server plugin records its apply and dispose with a version. */
function writeServerPackage(root: string, name: string, version: string): string {
  const directory = path.join(root, 'packages', name);
  fs.mkdirSync(path.join(directory, 'dist'), { recursive: true });
  fs.writeFileSync(
    path.join(directory, 'package.json'),
    JSON.stringify({
      name,
      type: 'module',
      poServer: { dist: './dist/server.mjs' },
    }),
  );
  fs.writeFileSync(
    path.join(directory, 'dist', 'server.mjs'),
    [
      `import { Effect } from ${JSON.stringify(import.meta.resolve('effect'))};`,
      `import { defineEffectServerPlugin, defineRoot } from ${JSON.stringify(import.meta.resolve('@agimon-ai/po-core/pluginAbi'))};`,
      `const name = decodeURIComponent("${encodeURIComponent(name)}");`,
      `export const version = decodeURIComponent("${encodeURIComponent(version)}");`,
      'const push = (event) => (globalThis.__poReloadEvents ??= []).push(event);',
      'const root = defineRoot(',
      '  Effect.gen(function* () {',
      '    push(`apply ${name}@${version}`);',
      '    yield* Effect.addFinalizer(() => Effect.sync(() => push(`dispose ${name}@${version}`)));',
      '  }),',
      ');',
      'export const plugin = defineEffectServerPlugin({ name, host: { roots: [root], contributions: {} } });',
      'export default plugin;',
      '',
    ].join('\n'),
  );
  return path.join(directory, 'dist', 'server.mjs');
}

const events = (): string[] => (globalThis as { __poReloadEvents?: string[] }).__poReloadEvents ?? [];
const instant = { settleMs: 0, sleep: async () => undefined };
const owners = [{ preset: 'code', layer: 'default' }];

describe('createPackageReloadCheck', () => {
  const identity = (module: string, url: string, selection?: string): ScopePackageIdentity => ({
    module,
    url,
    ...(selection === undefined ? {} : { selection }),
  });

  it('reports only changed URLs, removals and reselections, and records nothing until commit', () => {
    const check = createPackageReloadCheck();
    const first = [identity('/a', 'a1'), identity('/b', 'b1', 'x')];
    expect(check.diff('global', first)).toEqual({
      first: true,
      changed: ['a1', 'b1'],
      reselected: [],
      removed: [],
      superseded: [],
      changedPackages: [],
    });
    expect(check.diff('global', first).first).toBe(true);
    check.commit('global', first);
    expect(check.diff('global', first)).toEqual({
      first: false,
      changed: [],
      reselected: [],
      removed: [],
      superseded: [],
      changedPackages: [],
    });
    expect(check.diff('global', [identity('/a', 'a2'), identity('/b', 'b1', 'y'), identity('/c', 'c1')])).toEqual({
      first: false,
      changed: ['a2', 'c1'],
      reselected: ['/b'],
      removed: [],
      superseded: ['a1'],
      changedPackages: [],
    });
    expect(check.diff('global', [identity('/a', 'a1')]).removed).toEqual(['/b']);
    // Scopes are independent, and a forgotten scope starts over.
    expect(check.diff('workspace:one', first).first).toBe(true);
    check.forget('global');
    expect(check.diff('global', first).first).toBe(true);
  });

  it('supersedes only applied targets and retains absent unrelated modules', () => {
    const check = createPackageReloadCheck();
    const entries = ['a', 'b', 'c'].map((name) => ({ packageName: name, module: name, url: name }));
    check.commit('ws', entries);
    const next = entries.map((entry) => ({ ...entry, url: `${entry.url}2` }));
    expect(check.commit('ws', next.slice(0, 2), new Set(['b']), new Set(['a', 'b']))).toEqual(['a']);
    expect(check.diff('ws', next).superseded).toEqual(['b', 'c']);
  });

  it('keeps the previous identity of a held module so the next diff retries it', () => {
    const check = createPackageReloadCheck();
    check.commit('global', [identity('/a', 'a1'), identity('/b', 'b1')]);
    // a2 failed to apply and b2 applied; c1 is new and failed, so it has nothing to keep.
    const next = [identity('/a', 'a2'), identity('/b', 'b2'), identity('/c', 'c1')];
    check.commit('global', next, new Set(['/a', '/c']));
    expect(check.diff('global', next).changed).toEqual(['a2', 'c1']);
  });
});

describe('createLiveModuleCache', () => {
  it('imports a URL once and retries one that failed', async () => {
    const importer = vi.fn(async (url: string) => {
      if (url === 'bad') throw new Error('broken');
      return { url };
    });
    const load = createLiveModuleCache(importer);
    expect(await load('one')).toEqual({ url: 'one' });
    expect(await load('one')).toEqual({ url: 'one' });
    await expect(load('bad')).rejects.toThrow('broken');
    await expect(load('bad')).rejects.toThrow('broken');
    expect(importer.mock.calls.map(([url]) => url)).toEqual(['one', 'bad', 'bad']);
  });
});

/**
 * The reload check as the po server runs it for a global or workspace scope, with real
 * package snapshots, real imports and a real headless hub: recompute URLs, diff, load,
 * `installPackages`, commit.
 */
describe('extension check over live packages', () => {
  async function scope(modules: readonly string[], urls: ReturnType<typeof createPackageUrls>) {
    return Promise.all(
      modules.map(async (module) => ({
        packageName: path.basename(path.dirname(path.dirname(module))),
        entry: './src/server.ts',
        module,
        url: await urls.urlFor(module),
        scopes: ['host' as const, 'session' as const],
        owners,
        required: false,
      })),
    );
  }

  it('re-imports only the rebuilt package and reinstalls only it in the served scope', async () => {
    const root = workspace();
    const modules = ['alpha', 'beta', 'gamma'].map((name) => writeServerPackage(root, name, '1'));
    const urls = createPackageUrls(instant);
    const imported: string[] = [];
    const importLive = createLiveModuleCache(async (url) => {
      imported.push(url);
      return import(url);
    });
    const check = createPackageReloadCheck();
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession: vi.fn() } as never });
    const load = async () => {
      const entries = await scope(modules, urls);
      return loadServerPackages('host', {
        entries,
        preset: 'code',
        activeLayers: [],
        importer: importLive,
        poisoned: new Set(),
      });
    };
    const identities = (entries: readonly { module: string; url: string }[]) =>
      entries.map(({ module, url }) => ({ module, url }));

    const initial = await load();
    await hub.serveScope(undefined, initial.packages);
    check.commit('global', identities(initial.entries));
    expect(imported).toHaveLength(3);
    expect(events()).toEqual(['apply alpha@1', 'apply beta@1', 'apply gamma@1']);

    // Nothing changed: the check imports nothing and leaves the mount alone.
    expect(check.diff('global', identities(await scope(modules, urls)))).toMatchObject({ changed: [] });

    // Rebuild one package's dist.
    writeServerPackage(root, 'beta', '2');
    const change = check.diff('global', identities(await scope(modules, urls)));
    expect(change.changed).toHaveLength(1);
    const reloaded = await load();
    await hub.installPackages({ scope: 'host' }, reloaded.packages);
    check.commit('global', identities(reloaded.entries));

    expect(imported).toHaveLength(4);
    expect(imported[3]).toBe(change.changed[0]);
    // Unchanged packages load as the same plugin objects, so the scope skips them.
    // Two-phase: beta@2 mounts beside beta@1, which retires once beta@2 is live.
    await vi.waitFor(() => expect(events().slice(3)).toEqual(['apply beta@2', 'dispose beta@1']));
    await hub.close();
  });

  it('accounts real shared generations and forgets withdrawn bytes without an explicit reload', async () => {
    const root = workspace();
    const module = writeServerPackage(root, 'alpha', '1');
    const urls = createPackageUrls(instant);
    const bundler = createBundlerService({ homeDirectory: root, environment: {}, readOnly: true });
    const preset = (await bundler.defaultSelection(root)).preset;
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession: vi.fn() } as never });
    const load = async () =>
      loadServerPackages('host', {
        entries: (await scope([module], urls)).map((entry) => ({ ...entry, owners: [{ preset, layer: 'default' }] })),
        preset,
        activeLayers: [],
        importer: createLiveModuleCache(),
      });
    try {
      const first = await load();
      await hub.serveScope(undefined, first.packages);
      const live = await hub.sessionParentScope(undefined);
      const publish = vi.fn();
      bundler.observeScope('host', live, publish);
      const commit = (bundle: typeof first) => bundler.commitScope('host', root, 'host', bundle, live);
      expect(commit(first)).toEqual([]);
      writeServerPackage(root, 'alpha', '2');
      const next = await load();
      expect(commit(next)).toEqual([]);
      await hub.installPackages({ scope: 'host' }, next.packages);
      expect(commit(next)).toEqual([first.entries[0].url]);
      expect(bundler.retainedGenerations()).toBe(1);
      await hub.uninstallPackages({ scope: 'host' }, ['alpha']);
      await vi.waitFor(() => expect(bundler.retainedGenerations()).toBe(0));
      expect(publish).toHaveBeenCalled();
      expect(commit(first)).toEqual([]);
    } finally {
      await hub.close();
    }
  });

  it('gives a new session the rebuilt code while a running session keeps the module it loaded', async () => {
    const root = workspace();
    const module = writeServerPackage(root, 'tooling', '1');
    const urls = createPackageUrls(instant);
    const importLive = createLiveModuleCache();
    // A session holds the module objects it loaded at creation.
    const running = (await importLive(await urls.urlFor(module))) as {
      version: string;
    };
    writeServerPackage(root, 'tooling', '2');
    const started = Date.now();
    const next = (await importLive(await urls.urlFor(module))) as {
      version: string;
    };
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(next.version).toBe('2');
    expect(running.version).toBe('1');
    // "Reload extensions" recreates the session, which resolves the current URL again.
    const restarted = (await importLive(await urls.urlFor(module))) as {
      version: string;
    };
    expect(restarted.version).toBe('2');
  });
});

describe('scope check queue', () => {
  it('shares bursts, waits for the covering pass, and picks up changes during a rerun', async () => {
    const releases: (() => void)[] = [];
    const pass = vi.fn(() => new Promise<void>((resolve) => releases.push(resolve)));
    const check = createScopeCheckQueue(pass);
    const first = check('watch');
    const burst = [check('watch'), check('sync'), check('explicit')];
    expect(pass).toHaveBeenCalledTimes(1);
    expect(burst[0]).toBe(burst[1]);
    releases.shift()!();
    await first;
    expect(pass).toHaveBeenCalledTimes(2);
    let covered = false;
    const late = check('watch').then(() => {
      covered = true;
    });
    expect(pass).toHaveBeenCalledTimes(2);
    releases.shift()!();
    await Promise.all(burst);
    expect(covered).toBe(false);
    expect(pass).toHaveBeenCalledTimes(3);
    releases.shift()!();
    await late;
    expect(covered).toBe(true);
  });

  it('reports a failed pass to its callers and still runs the pending pass', async () => {
    let fail!: (error: Error) => void;
    const pass = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            fail = reject;
          }),
      )
      .mockResolvedValue(undefined);
    const check = createScopeCheckQueue(pass);
    const first = check('watch');
    const rejected = expect(first).rejects.toThrow('broken');
    const next = check('sync');
    fail(new Error('broken'));
    await rejected;
    await next;
    expect(pass).toHaveBeenCalledTimes(2);
    await check('explicit');
    expect(pass).toHaveBeenCalledTimes(3);
  });

  it('accounts a session-only replacement once across repeated and shared-scope checks', () => {
    const check = createPackageReloadCheck();
    const idle = createIdleRestart({ busy: async () => true, restart: vi.fn(), onError: vi.fn(), limit: 8 });
    const before = [{ module: 'session-only', url: 'v1' }];
    const after = [{ module: 'session-only', url: 'v2' }];
    check.commit('session', before);
    idle.supersede(check.diff('session', after).superseded);
    check.commit('session', after);
    idle.supersede(check.diff('session', after).superseded);
    check.commit('other-session', before);
    idle.supersede(check.diff('other-session', after).superseded);
    expect(idle.supersededCount()).toBe(1);
    idle.dispose();
  });
});

it('classifies authority before membership, build, election, selection and non-executable refreshes', () => {
  const entry = {
    module: '/one',
    packageName: 'one',
    url: 'file:///old',
    authority: 3,
    eligible: true,
    election: 'first',
  };
  const decide = (change: Partial<ScopePackageIdentity>) => classifyPackageChange(entry, { ...entry, ...change });
  expect(decide({ authority: 1, eligible: false, url: 'new' })).toBe('revoke');
  expect(decide({ eligible: false, url: 'new' })).toBe('membership');
  expect(decide({ url: 'new', election: 'second' })).toBe('structural');
  expect(decide({ election: 'second' })).toBe('election');
  expect(decide({ election: 'second', selection: 'new', reactive: 'new' })).toBe('selection');
  expect(decide({ reactive: 'new' })).toBe('reactive');
  expect(decide({ presentation: 'new' })).toBe('presentation');
  const check = createPackageReloadCheck();
  check.commit('host', [entry]);
  expect(check.diff('host', [{ ...entry, authority: 2 }]).revoked).toEqual(['one']);
  expect(check.diff('host', [{ ...entry, module: '/moved', authority: 0 }], new Set(['other'])).revoked).toEqual([
    'one',
  ]);
  expect(check.diff('host', [{ ...entry, election: 'second' }])).toMatchObject({
    changedPackages: [],
    refresh: ['/one'],
  });
});

it('uses a null-revision snapshot hash for reload only, never for approval', () => {
  const hash = 'a'.repeat(64);
  const entry = {
    module: '/one',
    url: 'file:///p/node_modules/.po-snapshots/' + hash + '/one.js',
    contentRevision: null,
  };
  expect(classifyPackageChange(entry, { ...entry, url: entry.url + '?new' })).toBe('unchanged');
  expect(classifyPackageChange(entry, { ...entry, url: entry.url.replace(hash, 'b'.repeat(64)) })).toBe('structural');
  expect(entry.contentRevision).toBeNull();
});
