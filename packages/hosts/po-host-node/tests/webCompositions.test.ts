import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { FileError } from '@agimon-ai/po-agent/env';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createNodePlatform } from '../src/exports';
import { reapAbandonedPublications } from '../src/services/bundlePublication';
import { createWebCompositions, type GlobalWebBuild } from '../src/services/webCompositions';

const roots: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

/** A global build with two plugins, each with its own content-hashed stylesheet. */
function fixtureBuild(key: string): { build: GlobalWebBuild; state: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-web-compositions-'));
  roots.push(root);
  const webDirectory = path.join(root, 'web');
  const pluginsDirectory = path.join(root, 'plugins');
  fs.mkdirSync(webDirectory, { recursive: true });
  fs.mkdirSync(path.join(pluginsDirectory, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(webDirectory, 'index.html'), '<!doctype html>');
  fs.writeFileSync(path.join(pluginsDirectory, 'index.html'), '<!doctype html>');
  fs.mkdirSync(path.join(pluginsDirectory, 'slots'));
  fs.mkdirSync(path.join(pluginsDirectory, 'chunks'));
  fs.writeFileSync(path.join(pluginsDirectory, 'slots', 'alpha-1.js'), `/* ${key} alpha */`);
  fs.writeFileSync(path.join(pluginsDirectory, 'slots', 'beta-2.js'), `/* ${key} beta */`);
  fs.writeFileSync(path.join(pluginsDirectory, 'chunks', 'shared-3.js'), `/* ${key} shared */`);
  fs.writeFileSync(path.join(pluginsDirectory, 'assets', 'model-4.onnx'), 'model');
  fs.writeFileSync(path.join(pluginsDirectory, 'assets', 'imported-5.css'), '.imported{}');
  fs.writeFileSync(path.join(pluginsDirectory, 'assets', 'alpha-aaaa1111.css'), '.alpha{color:red}');
  fs.writeFileSync(path.join(pluginsDirectory, 'assets', 'beta-bbbb2222.css'), '.beta{color:blue}');
  fs.writeFileSync(path.join(pluginsDirectory, 'assets', 'base-cccc3333.css'), '#root{height:100%}');
  const state = path.join(root, 'state');
  fs.mkdirSync(state);
  return {
    state,
    build: {
      key,
      webDirectory,
      pluginsDirectory,
      plugins: [
        {
          pluginId: 'alpha',
          slot: 'alpha',
          packageDir: '/pkg/alpha',
          isHost: false,
          entry: 'slots/alpha-1.js',
          files: ['slots/alpha-1.js', 'chunks/shared-3.js', 'assets/model-4.onnx', 'assets/unsigned.js'],
          css: ['assets/imported-5.css'],
        },
        {
          pluginId: 'beta',
          slot: 'beta',
          packageDir: '/pkg/beta',
          isHost: false,
          entry: 'slots/beta-2.js',
          files: ['slots/beta-2.js', 'chunks/shared-3.js'],
          css: [],
        },
      ],
      pluginStyles: { alpha: 'assets/alpha-aaaa1111.css', beta: 'assets/beta-bbbb2222.css' },
      baseStyle: 'assets/base-cccc3333.css',
    },
  };
}

describe('abandoned publications', () => {
  const hour = 60 * 60 * 1000;
  const now = Date.UTC(2026, 0, 1);

  function cleanupFixture() {
    const { state } = fixtureBuild('cleanup');
    const platform = createNodePlatform({ homeDirectory: state, temporaryDirectory: state });
    const folder = (name: string, age: number, owner?: unknown) => {
      const directory = path.join(state, name);
      fs.mkdirSync(directory);
      if (owner !== undefined) fs.writeFileSync(path.join(directory, 'owner.json'), JSON.stringify(owner));
      fs.utimesSync(directory, new Date(now - age), new Date(now - age));
      return directory;
    };
    vi.useFakeTimers();
    vi.setSystemTime(now);
    return { state, fs: platform.env(state), folder };
  }

  it('writes the injected owner and still removes its publication on close', async () => {
    const { state } = fixtureBuild('owner');
    const owner = { pid: 123, startedAt: now };
    const publication = createWebCompositions(state, () => {}, owner);
    const directory = path.join(
      state,
      fs.readdirSync(state).find((name) => name.startsWith('plugin-publications-'))!,
    );
    expect(JSON.parse(fs.readFileSync(path.join(directory, 'owner.json'), 'utf8'))).toEqual(owner);
    await publication.close();
    expect(fs.existsSync(directory)).toBe(false);
  });

  it('reaps dead owners only after one hour and retains live owners regardless of age', async () => {
    const fixture = cleanupFixture();
    const dead = fixture.folder('plugin-publications-dead', 0, { pid: 1, startedAt: now - hour - 1 });
    const boundary = fixture.folder('plugin-publications-boundary', 48 * hour, { pid: 2, startedAt: now - hour });
    const live = fixture.folder('plugin-publications-live', 48 * hour, { pid: 3, startedAt: now - 48 * hour });
    const future = fixture.folder('plugin-publications-future', 48 * hour, { pid: 4, startedAt: now + hour });
    const isAlive = vi.fn((pid: number) => pid === 3);
    await reapAbandonedPublications(fixture.fs, fixture.state, isAlive);
    expect(fs.existsSync(dead)).toBe(false);
    for (const directory of [boundary, live, future]) expect(fs.existsSync(directory)).toBe(true);
    expect(isAlive.mock.calls).toEqual([[1], [3]]);
  });

  it('retains a root when ownership cannot be read and surfaces deletion failures', async () => {
    const fixture = cleanupFixture();
    const directory = fixture.folder('plugin-publications-unreadable', 48 * hour, {
      pid: 1,
      startedAt: now - 48 * hour,
    });
    const read = vi.spyOn(fixture.fs, 'openBinaryReader').mockResolvedValue({
      ok: false,
      error: new FileError({ code: 'permission_denied', message: 'unreadable' }),
    });
    await expect(reapAbandonedPublications(fixture.fs, fixture.state, () => false)).resolves.toBeUndefined();
    expect(fs.existsSync(directory)).toBe(true);
    read.mockRestore();
    const remove = vi.spyOn(fixture.fs, 'remove').mockResolvedValue({
      ok: false,
      error: new FileError({ code: 'permission_denied', message: 'cannot remove' }),
    });
    await expect(reapAbandonedPublications(fixture.fs, fixture.state, () => false)).rejects.toThrow('cannot remove');
    expect(fs.existsSync(directory)).toBe(true);
    remove.mockRestore();
  });

  it('never reads oversized ownership into memory or treats it as safe to remove', async () => {
    const fixture = cleanupFixture();
    const directory = fixture.folder('plugin-publications-oversized', 48 * hour);
    fs.writeFileSync(path.join(directory, 'owner.json'), 'x'.repeat(8192));
    const unbounded = vi.spyOn(fixture.fs, 'readTextFile');
    await reapAbandonedPublications(fixture.fs, fixture.state, () => false);
    expect(fs.existsSync(directory)).toBe(true);
    expect(unbounded).not.toHaveBeenCalled();
    unbounded.mockRestore();
  });

  it('uses a strict 24 hour threshold for missing or invalid owners and ignores unrelated paths', async () => {
    const fixture = cleanupFixture();
    const old = fixture.folder('plugin-publications-old', 24 * hour + 1);
    const boundary = fixture.folder('plugin-publications-boundary', 24 * hour);
    const malformed = fixture.folder('plugin-publications-malformed', 24 * hour + 1, { pid: -1, startedAt: 'invalid' });
    const torn = fixture.folder('plugin-publications-torn', 0);
    fs.writeFileSync(path.join(torn, 'owner.json'), '{');
    fs.utimesSync(torn, new Date(now - 25 * hour), new Date(now - 25 * hour));
    const unrelated = fixture.folder('other-directory', 48 * hour);
    const link = path.join(fixture.state, 'plugin-publications-link');
    fs.symlinkSync(unrelated, link);
    const file = path.join(fixture.state, 'plugin-publications-file');
    fs.writeFileSync(file, 'keep');
    const isAlive = vi.fn(() => false);
    await reapAbandonedPublications(fixture.fs, fixture.state, isAlive);
    for (const directory of [old, malformed, torn]) expect(fs.existsSync(directory)).toBe(false);
    for (const entry of [boundary, unrelated, link, file]) expect(fs.existsSync(entry)).toBe(true);
    expect(isAlive).not.toHaveBeenCalled();
    await expect(
      reapAbandonedPublications(fixture.fs, path.join(fixture.state, 'missing'), isAlive),
    ).resolves.toBeUndefined();
  });
});

describe('global web compositions', () => {
  it('serves HTTP on the prior generation while workers are held, then fences superseded preparation', async () => {
    const first = fixtureBuild('held-first');
    const second = fixtureBuild('held-second');
    const third = fixtureBuild('held-third');
    const hold = path.join(first.state, 'hold');
    const started = path.join(first.state, 'started');
    const workerUrl = new URL(
      `data:text/javascript,${encodeURIComponent(`
      import fs from 'node:fs';
      import { workerData } from 'node:worker_threads';
      fs.writeFileSync(${JSON.stringify(started)}, 'ready');
      while (fs.existsSync(${JSON.stringify(hold)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      await import(${JSON.stringify(import.meta.resolve('@agimon-ai/po-host-node/bundlePublicationWorker'))});
    `)}`,
    );
    const compositions = createWebCompositions(first.state, () => {}, undefined, workerUrl);
    const server = createServer((_request, response) => {
      response.end(JSON.stringify(compositions.shellTrust()));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      await compositions.prepare(first.build);
      const old = compositions.publish({ scope: 'host' }, first.build, [], ['alpha']).composition;
      const revision = compositions.shellTrust()!.revision;
      fs.rmSync(started);
      fs.writeFileSync(hold, 'held');
      const preparing = compositions.prepare(second.build);
      await vi.waitFor(() => expect(fs.existsSync(started)).toBe(true));
      const address = server.address() as { port: number };
      const response = await fetch(`http://127.0.0.1:${address.port}`);
      expect(((await response.json()) as { revision: number }).revision).toBe(revision);
      expect((await compositions.request(new Request(`http://local${old.manifestUrl}`)))?.status).toBe(200);
      // Mount discovery must not start work or synchronously fall back to signing.
      expect(() => compositions.publish({ scope: 'host' }, second.build, [], [])).toThrow('Could not publish');
      const latest = compositions.prepare(third.build);
      fs.rmSync(hold);
      expect(await preparing).toBe(false);
      expect(await latest).toBe(true);
      expect(compositions.get({ scope: 'host' })).toEqual(old);
      expect((await compositions.request(new Request(`http://local${old.manifestUrl}`)))?.status).toBe(200);
      compositions.publish({ scope: 'host' }, third.build, [], []);
    } finally {
      await compositions.close();
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    }
  });

  it('keeps shell and mount routes unchanged if any build part fails, and permits retry', async () => {
    const first = fixtureBuild('good');
    const next = fixtureBuild('retry');
    const notices: string[] = [];
    const compositions = createWebCompositions(first.state, (message) => notices.push(message));
    try {
      await compositions.prepare(first.build);
      const old = compositions.publish({ scope: 'host' }, first.build, [], []).composition;
      const trust = compositions.shellTrust();
      await expect(
        compositions.prepare(next.build, {
          key: 'broken-native',
          pluginsDirectory: path.join(next.state, 'missing'),
          pluginEntries: {},
        }),
      ).rejects.toThrow('Could not publish the global build');
      expect(notices.length).toBeGreaterThan(0);
      expect(compositions.shellTrust()).toEqual(trust);
      expect(compositions.get({ scope: 'host' })).toEqual(old);
      expect((await compositions.request(new Request(`http://local${old.manifestUrl}`)))?.status).toBe(200);
      expect(await compositions.prepare(next.build)).toBe(true);
      compositions.publish({ scope: 'host' }, next.build, [], []);
    } finally {
      await compositions.close();
    }
  });

  it('does not install a preparation completed after close', async () => {
    const { build, state } = fixtureBuild('close-race');
    const started = path.join(state, 'worker-started');
    const workerUrl = new URL(
      `data:text/javascript,${encodeURIComponent(`
      import fs from 'node:fs';
      fs.writeFileSync(${JSON.stringify(started)}, 'ready');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    `)}`,
    );
    const compositions = createWebCompositions(state, () => {}, undefined, workerUrl);
    const preparing = compositions.prepare(build);
    await vi.waitFor(() => expect(fs.existsSync(started)).toBe(true));
    await compositions.close();
    expect(await preparing).toBe(false);
    expect(compositions.shellTrust()).toBeUndefined();
    expect(fs.readdirSync(state).some((name) => name.startsWith('plugin-publications-'))).toBe(false);
  });

  it('shares one publication id across mounts and releases it only after the last mount', async () => {
    const { build, state } = fixtureBuild('one');
    const compositions = createWebCompositions(state, () => {});
    try {
      await compositions.prepare(build);
      const global = compositions.publish({ scope: 'host' }, build, [], ['alpha']).composition;
      const workspace = compositions.publish({ scope: 'workspace', workspaceId: 'w' }, build, [], ['beta']).composition;
      expect(global.id).toBe(workspace.id);
      const manifest = (id: string, revision: number) =>
        compositions.request(new Request(`http://local/api/web-plugins/${id}/${String(revision)}/manifest`));

      compositions.remove({ scope: 'host' });
      expect((await manifest(workspace.id, workspace.revision))?.status).toBe(200);
      compositions.remove({ scope: 'workspace', workspaceId: 'w' });
      expect((await manifest(workspace.id, workspace.revision))?.status).toBe(404);
    } finally {
      await compositions.close();
    }
  });

  it('releases the previous build when the last mount moves to a new key', async () => {
    const first = fixtureBuild('first');
    const second = fixtureBuild('second');
    const compositions = createWebCompositions(first.state, () => {});
    try {
      await compositions.prepare(first.build);
      const old = compositions.publish({ scope: 'host' }, first.build, [], ['alpha']).composition;
      const shared = compositions.publish(
        { scope: 'workspace', workspaceId: 'w' },
        first.build,
        [],
        ['alpha'],
      ).composition;
      expect(compositions.publish({ scope: 'host' }, first.build, [], ['alpha']).composition.id).toBe(old.id);
      await compositions.prepare(second.build);
      compositions.publish({ scope: 'host' }, second.build, [], ['alpha']);
      const status = async () =>
        (
          await compositions.request(
            new Request(`http://local/api/web-plugins/${old.id}/${String(old.revision)}/manifest`),
          )
        )?.status;
      expect(await status()).toBe(200);
      compositions.publish({ scope: 'workspace', workspaceId: 'w' }, second.build, [], ['alpha']);
      expect(shared.id).toBe(old.id);
      expect(await status()).toBe(404);
    } finally {
      await compositions.close();
    }
  });

  it('signs a returning shell build at a higher revision than the one it replaced', async () => {
    const first = fixtureBuild('shell-a');
    const second = fixtureBuild('shell-b');
    const compositions = createWebCompositions(first.state, () => {});
    try {
      await compositions.prepare(first.build);
      const a = compositions.shellTrust()!.revision;
      await compositions.prepare(second.build);
      const b = compositions.shellTrust()!.revision;
      await compositions.prepare(first.build);
      expect(b).toBeGreaterThan(a);
      expect(compositions.shellTrust()!.revision).toBeGreaterThan(b);
    } finally {
      await compositions.close();
    }
  });
  it('gives each mount only the stylesheets of its own plugins', async () => {
    const { build, state } = fixtureBuild('styles');
    const compositions = createWebCompositions(state, () => {});
    try {
      await compositions.prepare(build);
      const alpha = compositions.publish({ scope: 'workspace', workspaceId: 'a' }, build, [], ['alpha']).composition;
      const beta = compositions.publish({ scope: 'workspace', workspaceId: 'b' }, build, [], ['beta']).composition;
      const none = compositions.publish({ scope: 'host' }, build, [], []).composition;
      expect(alpha.stylePaths).toEqual(['/assets/imported-5.css', '/assets/alpha-aaaa1111.css']);
      expect(alpha.plugins).toEqual(['alpha']);
      expect(beta.stylePaths).toEqual(['/assets/beta-bbbb2222.css']);
      expect(none.stylePaths).toEqual(['/assets/base-cccc3333.css']);
    } finally {
      await compositions.close();
    }
  });

  it('names each mount slot entry and only the signed files its slots reach', async () => {
    const { build, state } = fixtureBuild('entries');
    const compositions = createWebCompositions(state, () => {});
    try {
      await compositions.prepare(build);
      const alpha = compositions.publish({ scope: 'workspace', workspaceId: 'a' }, build, [], ['alpha']).composition;
      const beta = compositions.publish(
        { scope: 'workspace', workspaceId: 'b' },
        build,
        [],
        ['beta', 'missing'],
      ).composition;
      expect(alpha.pluginEntries).toEqual([['alpha', '/slots/alpha-1.js']]);
      expect(alpha.assetPaths).toEqual([
        '/slots/alpha-1.js',
        '/chunks/shared-3.js',
        '/assets/model-4.onnx',
        '/assets/imported-5.css',
      ]);
      expect(beta.pluginEntries).toEqual([['beta', '/slots/beta-2.js']]);
      expect(beta.assetPaths).toEqual(['/slots/beta-2.js', '/chunks/shared-3.js']);
      expect(beta.plugins).toEqual(['beta', 'missing']);
    } finally {
      await compositions.close();
    }
  });

  it('changes only the edited slot fingerprint when one plugin chunk changes', async () => {
    const { build, state } = fixtureBuild('fingerprints');
    const compositions = createWebCompositions(state, () => {});
    try {
      await compositions.prepare(build);
      const before = compositions.publish({ scope: 'host' }, build, [], ['alpha', 'beta']).composition;
      fs.writeFileSync(path.join(build.pluginsDirectory, 'assets', 'model-4.onnx'), 'model v2');
      const next = { ...build, key: 'fingerprints-2' };
      await compositions.prepare(next);
      const after = compositions.publish({ scope: 'host' }, next, [], ['alpha', 'beta']).composition;
      expect(Object.keys(after.pluginFingerprints ?? {})).toEqual(['alpha', 'beta']);
      expect(after.pluginFingerprints?.alpha).not.toBe(before.pluginFingerprints?.alpha);
      expect(after.pluginFingerprints?.beta).toBe(before.pluginFingerprints?.beta);
      fs.writeFileSync(path.join(build.pluginsDirectory, 'chunks', 'shared-3.js'), '/* shared v2 */');
      const shared = { ...build, key: 'fingerprints-3' };
      await compositions.prepare(shared);
      const third = compositions.publish({ scope: 'host' }, shared, [], ['alpha', 'beta']).composition;
      expect(third.pluginFingerprints?.alpha).not.toBe(after.pluginFingerprints?.alpha);
      expect(third.pluginFingerprints?.beta).not.toBe(after.pluginFingerprints?.beta);
    } finally {
      await compositions.close();
    }
  });

  it('republishes a mount only when its build, slots, channel set or locales change', async () => {
    const { build, state } = fixtureBuild('inputs');
    const compositions = createWebCompositions(state, () => {});
    const host = { scope: 'host' } as const;
    try {
      await compositions.prepare(build);
      const locales = { en: { hi: 'Hi', bye: 'Bye' }, vi: { hi: 'Chao' } };
      const first = compositions.publish(host, build, ['a', 'b'], ['alpha', 'beta'], locales);
      expect(first.changed).toBe(true);
      // Equal content in new objects, with channels and locale keys in another order.
      const again = compositions.publish(host, { ...build }, ['b', 'a'], ['alpha', 'beta'], {
        vi: { hi: 'Chao' },
        en: { bye: 'Bye', hi: 'Hi' },
      });
      expect(again.changed).toBe(false);
      expect(again.composition).toBe(first.composition);
      expect(compositions.get(host)).toBe(first.composition);
      // Each step differs from the one before it in a single input.
      const slots = compositions.publish(host, build, ['a', 'b'], ['beta', 'alpha'], locales);
      expect(slots.changed).toBe(true);
      expect(slots.composition.plugins).toEqual(['beta', 'alpha']);
      const channels = compositions.publish(host, build, ['a', 'b', 'c'], ['beta', 'alpha'], locales);
      expect(channels.changed).toBe(true);
      expect(channels.composition.channels).toEqual(['a', 'b', 'c']);
      const translated = { ...locales, vi: { hi: 'Xin chao' } };
      const locale = compositions.publish(host, build, ['a', 'b', 'c'], ['beta', 'alpha'], translated);
      expect(locale.changed).toBe(true);
      expect(locale.composition.localeCatalogs).toEqual(translated);
      expect(compositions.publish(host, build, ['a', 'b', 'c'], ['beta', 'alpha']).changed).toBe(true);
      const next = { ...build, key: 'inputs-2' };
      await compositions.prepare(next);
      expect(compositions.publish(host, next, ['a', 'b', 'c'], ['beta', 'alpha']).changed).toBe(true);
    } finally {
      await compositions.close();
    }
  });

  it('holds one reference for an unchanged mount and publishes it again after removal', async () => {
    const { build, state } = fixtureBuild('references');
    const compositions = createWebCompositions(state, () => {});
    const workspace = { scope: 'workspace', workspaceId: 'w' } as const;
    try {
      await compositions.prepare(build);
      const { composition } = compositions.publish(workspace, build, [], ['alpha']);
      expect(compositions.publish(workspace, build, [], ['alpha']).changed).toBe(false);
      compositions.remove(workspace);
      expect(compositions.get(workspace)).toBeUndefined();
      expect((await compositions.request(new Request(`http://local${composition.manifestUrl}`)))?.status).toBe(404);
      await compositions.prepare(build);
      const back = compositions.publish(workspace, build, [], ['alpha']);
      expect(back.changed).toBe(true);
      expect((await compositions.request(new Request(`http://local${back.composition.manifestUrl}`)))?.status).toBe(
        200,
      );
    } finally {
      await compositions.close();
    }
  });

  it('signs one shared UI module with each native generation and advertises it to every mount', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-native-publication-'));
    roots.push(root);
    const pluginsDirectory = path.join(root, 'plugins');
    fs.mkdirSync(pluginsDirectory);
    fs.writeFileSync(path.join(pluginsDirectory, 'ui.js'), 'exports.CountBadge = function CountBadge() {};');
    fs.writeFileSync(path.join(pluginsDirectory, 'alpha.js'), 'exports.nativePlugin = { id: "alpha" };');
    fs.writeFileSync(path.join(pluginsDirectory, 'alpha-2.js'), 'exports.nativePlugin = { id: "alpha", copy: 2 };');
    const compositions = createWebCompositions(path.join(root, 'state'), () => {});
    try {
      const build = { key: 'native-ui', pluginsDirectory, pluginEntries: { alpha: 'alpha.js' }, uiEntry: 'ui.js' };
      await compositions.prepare(fixtureBuild('native-shell').build, build);
      const global = compositions.publishNative({ scope: 'host' }, build, [], ['alpha']).composition;
      const session = compositions.publishNative(
        { scope: 'session', sessionId: 's' },
        build,
        [],
        ['alpha'],
      ).composition;
      expect(global.uiEntry).toBe('/ui.js');
      expect(session.uiEntry).toBe(global.uiEntry);
      expect(session.id).toBe(global.id);
      expect(Object.keys(global.pluginFingerprints ?? {})).toEqual(['alpha']);
      expect(session.pluginFingerprints).toEqual(global.pluginFingerprints);
      const channels = compositions.publishNative({ scope: 'host' }, build, ['a', 'b'], ['alpha']);
      expect(channels.changed).toBe(true);
      const reordered = compositions.publishNative({ scope: 'host' }, build, ['b', 'a'], ['alpha']);
      expect(reordered.changed).toBe(false);
      expect(reordered.composition).toBe(channels.composition);
      expect(compositions.publishNative({ scope: 'host' }, build, ['a', 'b'], []).changed).toBe(true);
      // Another copy of the same plugin id in the same build is a different composition.
      const copy = { ...build, pluginEntries: { alpha: 'alpha-2.js' } };
      const moved = compositions.publishNative({ scope: 'session', sessionId: 's' }, copy, [], ['alpha']);
      expect(moved.changed).toBe(true);
      expect(moved.composition.pluginEntries).toEqual([['alpha', '/alpha-2.js']]);
      expect(moved.composition.pluginFingerprints).not.toEqual(session.pluginFingerprints);
      expect(compositions.publishNative({ scope: 'session', sessionId: 's' }, copy, [], ['alpha']).changed).toBe(false);
      const response = await compositions.request(new Request(`http://local${global.manifestUrl}`));
      const signed = (await response!.json()) as { manifest: { assets: { path: string }[]; profile: string } };
      expect(signed.manifest.assets.map((asset) => asset.path).sort()).toEqual(['/alpha-2.js', '/alpha.js', '/ui.js']);
      const ui = await compositions.request(new Request(`http://local${global.rawAssetBaseUrl}/ui.js`));
      expect(await ui!.text()).toContain('CountBadge');
    } finally {
      await compositions.close();
    }
  });

  it('adopts authoritative durable publication across clean restart, preserves A < B < A-prime, and serves HEAD without body', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-durable-pub-'));
    roots.push(root);
    const stateDir = path.join(root, 'state');
    const buildA = fixtureBuild('build-A').build;
    const buildB = fixtureBuild('build-B').build;

    // First process: publish build A.
    const first = createWebCompositions(stateDir, () => {});
    let revA: number;
    try {
      await first.prepare(buildA);
      revA = first.shellTrust()!.revision;
      const headResp = await first.request(
        new Request(`http://local/bundle-assets/${String(revA)}/index.html`, { method: 'HEAD' }),
      );
      expect(headResp?.status).toBe(200);
      expect(Number(headResp?.headers.get('content-length'))).toBeGreaterThan(0);
      expect(await headResp?.text()).toBe('');
    } finally {
      await first.close();
    }

    // Second process (clean restart with unchanged build A): adopts same revision without re-signing.
    const second = createWebCompositions(stateDir, () => {});
    try {
      await second.prepare(buildA);
      expect(second.shellTrust()!.revision).toBe(revA);

      // Switch to B, then back to A: must allocate rev(A) < rev(B) < rev(A').
      await second.prepare(buildB);
      const revB = second.shellTrust()!.revision;
      expect(revB).toBeGreaterThan(revA);

      await second.prepare(buildA);
      const revAPrime = second.shellTrust()!.revision;
      expect(revAPrime).toBeGreaterThan(revB);
    } finally {
      await second.close();
    }
  });
});
