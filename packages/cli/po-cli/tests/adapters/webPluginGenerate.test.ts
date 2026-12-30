import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { mountWebPluginIds, mountWebPluginSlots, unslottedWebPackages } from '../../src/builders/web';
import {
  BUILTIN_CLIENT_MODULE,
  BUILTIN_CSS_MODULE,
  ensureBuiltinWebPluginModules,
  renderBuiltinWebPluginModules,
  writeSyncWebPluginModules,
  webPluginPackageFingerprint,
  webPluginPackageFingerprintV2,
  writeWebPluginStyleEntries,
} from '../../src/builders/web/webPluginGenerate';
import { pluginSlot } from '../../src/builders/web/webPluginManifest';
import { scanWebPlugins } from '../../src/builders/web/webPluginScan';

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function tempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFile(file: string, content = ''): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

/** A po-web host whose own manifest declares the given built-in plugins, entries included. */
function hostPackage(blocks: readonly Record<string, unknown>[] = []): string {
  // Installed beside bundled templates that ship no extensions folder, so they add no source.
  const modules = path.join(tempDir('po-web-install-'), 'node_modules', '@agimon-ai');
  const root = path.join(modules, 'po-web');
  for (const name of ['po-template-elegant', 'po-template-advanced', 'po-template-desktop'])
    writeFile(
      path.join(modules, name, 'package.json'),
      JSON.stringify({ name: `@agimon-ai/${name}`, exports: { './package.json': './package.json' } }),
    );
  writeFile(path.join(root, 'package.json'), JSON.stringify({ name: '@agimon-ai/po-web', poWeb: blocks }));
  writeFile(path.join(root, 'src', 'web', 'styles', 'app.css'), '@import "tailwindcss";\n');
  for (const block of blocks) writeFile(path.join(root, String(block.client)), 'export const webPlugin = {};\n');
  return root;
}

/** A plugin package with one built client entry. */
function pluginPackage(pluginId: string, options: { entry?: string; extra?: Record<string, unknown> } = {}): string {
  const root = tempDir(`po-web-plugin-${pluginId}-`);
  const entry = options.entry ?? './dist/web.mjs';
  writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({
      name: `@test/${pluginId}`,
      poWeb: { pluginId, scopes: ['workspace'], client: entry, ...options.extra },
    }),
  );
  writeFile(path.join(root, entry), 'export const webPlugin = {};\n');
  return root;
}

describe('scanWebPlugins', () => {
  it('reads the host alone when no plugin roots are given', async () => {
    const host = hostPackage([{ pluginId: 'shell', scopes: ['host'], client: './src/web/shell.ts' }]);

    expect((await scanWebPlugins(host)).map((plugin) => [plugin.pluginId, plugin.isHost])).toEqual([['shell', true]]);
  });

  it('reads each root once and orders plugins by registration order, then id', async () => {
    const host = hostPackage();
    const late = pluginPackage('late', { extra: { registrationOrder: 5 } });
    const beta = pluginPackage('beta');
    const alpha = pluginPackage('alpha');

    const plugins = await scanWebPlugins(host, [beta, alpha, late, `${alpha}/`, host]);

    expect(plugins.map((plugin) => plugin.pluginId)).toEqual(['late', 'alpha', 'beta']);
    expect(plugins.every((plugin) => !plugin.isHost)).toBe(true);
  });

  it('skips a broken plugin package with a notice and keeps the rest', async () => {
    const host = hostPackage();
    const good = pluginPackage('good');
    const malformed = pluginPackage('malformed', { extra: { scopes: [] } });
    const unbuilt = pluginPackage('unbuilt');
    fs.rmSync(path.join(unbuilt, 'dist'), { recursive: true });
    const unreadable = tempDir('po-web-unreadable-');
    writeFile(path.join(unreadable, 'package.json'), '{ not json');
    const notices: string[] = [];

    const plugins = await scanWebPlugins(host, [malformed, unbuilt, unreadable, good], (message) =>
      notices.push(message),
    );

    expect(plugins.map((plugin) => plugin.pluginId)).toEqual(['good']);
    expect(notices).toEqual([
      expect.stringMatching(new RegExp(`^web plugin package ${malformed} skipped: poWeb manifest in .*scopes must`)),
      `web plugin package ${unbuilt} skipped: poWeb manifest in ${unbuilt}: client.entry './dist/web.mjs' does not exist.`,
      expect.stringMatching(new RegExp(`^web plugin package ${unreadable} skipped: .*package.json is unreadable`)),
    ]);
  });

  it('reports an unresolvable client symlink without describing it as a missing build artifact', async () => {
    const host = hostPackage();
    const broken = pluginPackage('broken');
    const entry = path.join(broken, 'dist', 'web.mjs');
    fs.rmSync(entry);
    fs.symlinkSync('web.mjs', entry, 'file');
    const notices: string[] = [];

    await expect(scanWebPlugins(host, [broken], (message) => notices.push(message))).resolves.toEqual([]);
    expect(notices).toEqual([expect.stringContaining(`web plugin package ${broken} skipped: Error: ELOOP`)]);
  });

  it('retains copies of a shared plugin id for independently mounted roots', async () => {
    const host = hostPackage();
    const first = pluginPackage('same');
    const second = pluginPackage('same');
    const notices: string[] = [];
    const plugins = await scanWebPlugins(host, [second, first], (message) => notices.push(message));
    const build = { plugins };

    expect(plugins.map((plugin) => plugin.packageDir)).toEqual([first, second].sort());
    expect(notices).toEqual([]);
    for (const root of [first, second]) {
      expect(mountWebPluginSlots(build, [root])).toEqual([
        await pluginSlot({ pluginId: 'same', packageDir: root, isHost: false }),
      ]);
      expect(mountWebPluginIds(build, [root])).toEqual(['same']);
      expect(await unslottedWebPackages(build, [root])).toEqual([]);
    }
    expect(mountWebPluginSlots(build, [first, second])).toHaveLength(1);
  });

  it('reports an unreadable manifest without disclosing it or blocking later slot checks', async () => {
    const broken = tempDir('private-root-');
    const valid = tempDir('valid-root-');
    writeFile(path.join(broken, 'package.json'), 'private-content');
    writeFile(path.join(valid, 'package.json'), JSON.stringify({ name: 'missing', poWeb: {} }));
    const notices: string[] = [];
    expect(await unslottedWebPackages({ plugins: [] }, [broken, valid], undefined, (m) => notices.push(m))).toEqual([
      'missing',
    ]);
    expect(notices).toEqual(['Could not read web package manifest; skipping slot check.']);
  });

  it.each(['poWeb', 'poNative'] as const)('keeps only the first declaration of one slot in %s', async (field) => {
    const root = pluginPackage('same');
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    manifest[field] = [manifest.poWeb, manifest.poWeb];
    writeFile(path.join(root, 'package.json'), JSON.stringify(manifest));
    const notices: string[] = [];

    expect(await scanWebPlugins(undefined, [root], (message) => notices.push(message), field)).toHaveLength(1);
    expect(notices).toEqual([
      `${field === 'poNative' ? 'native' : 'web'} plugin 'same' from ${root} is skipped: ${root} already declares it.`,
    ]);
  });

  it('retains native package copies for mount admission before bundling by plugin id', async () => {
    const roots = [pluginPackage('same'), pluginPackage('same')].sort();
    for (const root of roots) {
      const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
      manifest.poNative = manifest.poWeb;
      writeFile(path.join(root, 'package.json'), JSON.stringify(manifest));
    }
    const notices: string[] = [];

    const plugins = await scanWebPlugins(undefined, roots, (message) => notices.push(message), 'poNative');
    expect(plugins.map((plugin) => plugin.packageDir)).toEqual(roots);
    expect(notices).toEqual([]);
  });

  it.each([
    ['a block that is not an object', ['example'], 'each block must be an object.'],
    ['a client that is neither a path nor {entry}', { client: 7 }, 'client must be a path or {entry}.'],
    [
      'a client entry outside ./',
      { client: { entry: 'dist/web.mjs' } },
      "client.entry must be a package-relative ./path with no '..'.",
    ],
    [
      'a client entry with ..',
      { client: './../web.mjs' },
      "client.entry must be a package-relative ./path with no '..'.",
    ],
    [
      'a negative registration order',
      { registrationOrder: -1 },
      "'example' needs a non-negative integer registrationOrder.",
    ],
    [
      'a fractional registration order',
      { registrationOrder: 1.5 },
      "'example' needs a non-negative integer registrationOrder.",
    ],
  ])('skips a plugin package declaring %s', async (_label, block, reason) => {
    const host = hostPackage();
    const root = tempDir('po-web-invalid-');
    const poWeb = Array.isArray(block)
      ? block
      : { pluginId: 'example', scopes: ['session'], client: './web.mjs', ...block };
    writeFile(path.join(root, 'package.json'), JSON.stringify({ name: '@test/example', poWeb }));
    writeFile(path.join(root, 'web.mjs'));
    const notices: string[] = [];

    expect(await scanWebPlugins(host, [root], (message) => notices.push(message))).toEqual([]);
    expect(notices).toEqual([`web plugin package ${root} skipped: poWeb manifest in ${root}: ${reason}`]);
  });

  it('accepts an {entry} client and names an unnamed package by its directory', async () => {
    const host = hostPackage();
    const root = tempDir('po-web-unnamed-');
    writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ poWeb: { pluginId: 'example', scopes: ['session'], client: { entry: './web.mjs' } } }),
    );
    writeFile(path.join(root, 'web.mjs'));

    expect(await scanWebPlugins(host, [root])).toEqual([
      {
        pluginId: 'example',
        slot: await pluginSlot({ pluginId: 'example', packageDir: root, isHost: false }),
        registrationOrder: 1000,
        packageDir: root,
        packageName: root,
        isHost: false,
        client: { entry: './web.mjs' },
        scopes: ['session'],
      },
    ]);
  });

  it("throws for the host's own malformed manifest", async () => {
    const host = hostPackage([{ pluginId: 'Shell', scopes: ['host'], client: './src/web/shell.ts' }]);

    await expect(scanWebPlugins(host, [], () => undefined)).rejects.toThrow("pluginId 'Shell' must be kebab-case.");
  });
});

describe('web plugin package fingerprints', () => {
  it('is stable across installation paths, slots, mtimes and manifest key order', async () => {
    const roots = [pluginPackage('same'), pluginPackage('same')];
    const [first, second] = await scanWebPlugins(undefined, roots);
    expect(first!.slot).not.toBe(second!.slot);
    const manifestPath = path.join(second!.packageDir, 'package.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    writeFile(manifestPath, JSON.stringify({ poWeb: manifest.poWeb, name: manifest.name }, null, 2));
    fs.utimesSync(path.join(second!.packageDir, second!.client.entry), new Date(0), new Date(0));
    const fingerprint = await webPluginPackageFingerprint(first!);
    expect(fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(await webPluginPackageFingerprint(second!)).toBe(fingerprint);
  });

  it('changes when the entry bytes or declared package version change', async () => {
    const root = pluginPackage('example');
    const [plugin] = await scanWebPlugins(undefined, [root]);
    const initial = await webPluginPackageFingerprint(plugin!);
    writeFile(path.join(root, plugin!.client.entry), 'export const webPlugin = { changed: true };\n');
    const changed = await webPluginPackageFingerprint(plugin!);
    expect(changed).not.toBe(initial);
    const manifestPath = path.join(root, 'package.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    writeFile(manifestPath, JSON.stringify({ ...manifest, version: '2.0.0' }));
    expect(await webPluginPackageFingerprint(plugin!)).not.toBe(changed);
  });

  it('v2 also changes when a chunk the entry imports changes, where v1 does not', async () => {
    const root = pluginPackage('chunked');
    const [plugin] = await scanWebPlugins(undefined, [root]);
    const entry = path.join(root, plugin!.client.entry);
    writeFile(
      entry,
      "import { a } from './chunks/a.js';\nexport const webPlugin = { a, lazy: () => import('./chunks/b.js') };\n",
    );
    writeFile(
      path.join(path.dirname(entry), 'chunks', 'a.js'),
      "export const a = new URL('../assets/model.bin', import.meta.url);\n",
    );
    writeFile(path.join(path.dirname(entry), 'chunks', 'b.js'), 'export const b = 1;\n');
    writeFile(path.join(path.dirname(entry), 'assets', 'model.bin'), 'model');
    const v1 = await webPluginPackageFingerprint(plugin!);
    const v2 = await webPluginPackageFingerprintV2(plugin!);
    expect(v2).toMatch(/^[0-9a-f]{64}$/);
    expect(v2).not.toBe(v1);
    for (const file of ['chunks/b.js', 'assets/model.bin']) {
      const before = await webPluginPackageFingerprintV2(plugin!);
      writeFile(path.join(path.dirname(entry), file), 'changed ' + file);
      expect(await webPluginPackageFingerprintV2(plugin!)).not.toBe(before);
    }
    expect(await webPluginPackageFingerprint(plugin!)).toBe(v1);
    // A file the entry never reaches is not part of what the plugin ships.
    const shipped = await webPluginPackageFingerprintV2(plugin!);
    writeFile(path.join(path.dirname(entry), 'unrelated.js'), 'export {};');
    expect(await webPluginPackageFingerprintV2(plugin!)).toBe(shipped);
  });

  it('v2 is stable across installation paths', async () => {
    const [first, second] = await scanWebPlugins(undefined, [pluginPackage('same'), pluginPackage('same')]);
    expect(await webPluginPackageFingerprintV2(first!)).toBe(await webPluginPackageFingerprintV2(second!));
  });
});

describe('the committed builtin web plugin modules', () => {
  it('writes a relative module import for an entry next to the builtin registry', async () => {
    const host = hostPackage([{ pluginId: 'shell', scopes: ['host'], client: './src/web/app/shell.ts' }]);
    const modules = await renderBuiltinWebPluginModules(host);
    expect(modules.get(BUILTIN_CLIENT_MODULE)).toContain("import { webPlugin as shellPlugin } from './shell.ts';");
  });
  const builtins = [
    { pluginId: 'session-view', scopes: ['session'], client: './src/web/plugins/sessionView.ts' },
    { pluginId: 'shell', scopes: ['host'], client: './src/web/plugins/shell.ts' },
  ];

  it('imports host plugins by machine-neutral relative paths and sources none of them separately', async () => {
    const host = hostPackage(builtins);

    const modules = await renderBuiltinWebPluginModules(host);

    expect(modules.get(BUILTIN_CLIENT_MODULE)!.split('\n')).toEqual([
      '// Generated by po web builder. Do not edit by hand.',
      "import type { WebPluginDefinition } from '@agimon-ai/po-core/web';",
      "import { webPlugin as sessionViewPlugin } from '../plugins/sessionView.ts';",
      "import { webPlugin as shellPlugin } from '../plugins/shell.ts';",
      '',
      'export const webPlugins: readonly WebPluginDefinition[] = [sessionViewPlugin, shellPlugin];',
      `export const webPluginPackages: readonly { packageName: string; pluginId: string; fingerprint: string }[] = ${JSON.stringify(
        await Promise.all(
          (await scanWebPlugins(host)).map(async (plugin) => ({
            packageName: plugin.packageName,
            pluginId: plugin.pluginId,
            fingerprint: await webPluginPackageFingerprint(plugin),
          })),
        ),
      )};`,
      '',
    ]);
    expect(modules.get(BUILTIN_CSS_MODULE)).toBe('/* Generated by po web builder. Do not edit by hand. */\n');
  });

  it('writes missing modules, then leaves current ones alone', async () => {
    const host = hostPackage(builtins);
    const client = path.join(host, BUILTIN_CLIENT_MODULE);

    await ensureBuiltinWebPluginModules({ packageRoot: host });
    expect(fs.readFileSync(client, 'utf8')).toContain('shellPlugin');
    // A rewrite would move the modification time off the epoch.
    fs.utimesSync(client, new Date(0), new Date(0));

    await ensureBuiltinWebPluginModules({ packageRoot: host });
    expect(fs.statSync(client).mtimeMs).toBe(0);
    await expect(ensureBuiltinWebPluginModules({ packageRoot: host, check: true })).resolves.toBeUndefined();
  });

  it('only reports stale modules in check mode', async () => {
    const host = hostPackage(builtins);
    writeFile(path.join(host, BUILTIN_CLIENT_MODULE), '// hand edited\n');

    await expect(ensureBuiltinWebPluginModules({ packageRoot: host, check: true })).rejects.toThrow(
      `Stale generated web plugin modules: ${BUILTIN_CLIENT_MODULE}, ${BUILTIN_CSS_MODULE}. Run pnpm build in po-web and commit them.`,
    );
    expect(fs.readFileSync(path.join(host, BUILTIN_CLIENT_MODULE), 'utf8')).toBe('// hand edited\n');
    expect(fs.existsSync(path.join(host, BUILTIN_CSS_MODULE))).toBe(false);
  });
});

describe('the shared style entry', () => {
  it('sources every plugin component folder in one Tailwind entry', async () => {
    const host = hostPackage([{ pluginId: 'shell', scopes: ['host'], client: './src/web/shell.ts' }]);
    const routed = pluginPackage('routed', { entry: './src/exports/webClient.ts' });
    writeFile(path.join(routed, 'src', 'extensions', 'route.tsx'));
    writeFile(path.join(routed, 'src', 'web', 'tsconfig.json'), '{}');
    const legacy = pluginPackage('legacy', { entry: './src/exports/webClient.ts' });
    writeFile(path.join(legacy, 'src', 'web', 'view.tsx'));
    const bare = pluginPackage('bare', { entry: './generated/client/web.mjs' });
    const generated = tempDir('po-web-generated-');

    const plugins = await scanWebPlugins(host, [routed, legacy, bare]);
    const entries = await writeWebPluginStyleEntries(plugins, generated, host);

    expect(entries.pluginEntryPaths.size).toBe(0);
    expect(fs.readFileSync(entries.baseEntryPath, 'utf8')).toContain("@import '../../");
    expect(fs.readFileSync(entries.baseEntryPath, 'utf8')).not.toContain('@source');
    const sources = fs.readFileSync(entries.baseSourcesPath, 'utf8');
    expect(sources).toContain(`@source "${path.join(host, 'src', 'web')}";`);
    // src/extensions wins over a src/web that holds only a tsconfig.
    expect(sources).toContain(`@source "${path.join(routed, 'src', 'extensions')}";`);
    expect(sources).not.toContain(`@source "${path.join(routed, 'src', 'web')}";`);
    expect(sources).toContain(`@source "${path.join(legacy, 'src', 'web')}";`);
    expect(sources).toContain(`@source "${path.join(bare, 'generated', 'client')}";`);
  });

  it('scans the same compiled web files with and without workspace sources', async () => {
    const host = hostPackage();
    const plugin = pluginPackage('compiled', { entry: './dist/extensions/web.mjs' });
    const entry = path.join(plugin, 'dist', 'extensions', 'web.mjs');
    const chunk = path.join(plugin, 'dist', 'chunk.mjs');
    writeFile(entry, "export { webPlugin } from '../chunk.mjs';");
    writeFile(chunk, 'export const webPlugin = {};');
    writeFile(path.join(plugin, 'dist', 'extensions', 'server.mjs'));
    const plugins = await scanWebPlugins(host, [plugin]);
    const sources = async () => {
      const entries = await writeWebPluginStyleEntries(plugins, tempDir('po-web-generated-'), host);
      return fs.readFileSync(entries.baseSourcesPath, 'utf8');
    };

    const packed = await sources();
    writeFile(path.join(plugin, 'src', 'extensions', 'view.stories.tsx'));
    expect(await sources()).toBe(packed);
    expect(packed).toContain(`@source "${entry}";`);
    expect(packed).toContain(`@source "${chunk}";`);
    expect(packed).not.toContain('server.mjs');
  });

  it('resolves the base style import against real paths', async () => {
    const host = hostPackage();
    const linkParent = tempDir('po-web-link-');
    const linkedHost = path.join(linkParent, 'po-web');
    fs.symlinkSync(host, linkedHost, 'dir');
    const generated = tempDir('po-web-generated-');

    const { baseEntryPath } = await writeWebPluginStyleEntries([], generated, linkedHost);

    const imported = fs.readFileSync(baseEntryPath, 'utf8').match(/@import '(.*)';/u)?.[1];
    expect(path.resolve(path.dirname(baseEntryPath), imported!)).toBe(
      path.join(host, 'src', 'web', 'styles', 'app.css'),
    );
  });
});

describe('the sync web plugin modules', () => {
  it('names each plugin export after its slot and sources only non-host plugins', async () => {
    const host = hostPackage([{ pluginId: 'shell', scopes: ['host'], client: './src/web/shell.ts' }]);
    const plugin = pluginPackage('git-diff-2');
    const generated = path.join(tempDir('po-web-generated-'), 'nested');

    const modules = await writeSyncWebPluginModules(await scanWebPlugins(host, [plugin]), generated, host);

    const client = fs.readFileSync(modules.clientModulePath, 'utf8');
    const hash = (await pluginSlot({ pluginId: 'git-diff-2', packageDir: plugin, isHost: false })).split('.')[1];
    expect(client).toContain(`[gitDiff2_${hash}Plugin, shellPlugin]`);
    const slots = Object.keys(modules.slotEntryPaths).sort();
    expect(slots).toEqual([`git-diff-2.${hash}`, 'shell']);
    expect(fs.readFileSync(modules.slotEntryPaths[`git-diff-2.${hash}`]!, 'utf8')).toMatch(
      /^export \{ webPlugin \} from 'file:.*';$/m,
    );
    expect(fs.readFileSync(modules.cssModulePath, 'utf8').split('\n')).toEqual([
      '/* Generated by po web builder. Do not edit by hand. */',
      `@source "${path.join(host, 'src', 'web')}";`,
      `@source "${path.join(plugin, 'dist', 'web.mjs')}";`,
      '',
    ]);
  });

  it('scans every bundled template, Elegant first, so the default and the alternatives always compile', async () => {
    const host = hostPackage([{ pluginId: 'shell', scopes: ['host'], client: './src/web/shell.ts' }]);
    const modules = path.dirname(host);
    for (const name of ['po-template-elegant', 'po-template-advanced', 'po-template-desktop']) {
      writeFile(
        path.join(modules, name, 'package.json'),
        JSON.stringify({ name: `@agimon-ai/${name}`, exports: { './package.json': './package.json' } }),
      );
      writeFile(path.join(modules, name, 'dist', 'extensions', 'web.mjs'));
    }
    const css = fs.readFileSync(
      (await writeSyncWebPluginModules(await scanWebPlugins(host), tempDir('po-web-generated-'), host)).cssModulePath,
      'utf8',
    );
    const real = (name: string) => fs.realpathSync(path.join(modules, name, 'dist', 'extensions'));
    expect(css.indexOf(real('po-template-elegant'))).toBeGreaterThan(-1);
    expect(css.indexOf(real('po-template-elegant'))).toBeLessThan(css.indexOf(real('po-template-advanced')));
    expect(css.indexOf(real('po-template-advanced'))).toBeLessThan(css.indexOf(real('po-template-desktop')));
  });

  it('gives the shell only the host plugins, so composition plugins and their assets ship once', async () => {
    const host = hostPackage([{ pluginId: 'shell', scopes: ['host'], client: './src/web/shell.ts' }]);
    const plugin = pluginPackage('voice');
    const generated = tempDir('po-web-generated-');

    const { shell } = await writeSyncWebPluginModules(await scanWebPlugins(host, [plugin]), generated, host);

    const client = fs.readFileSync(shell.clientModulePath, 'utf8');
    expect(client).toContain('= [shellPlugin];');
    expect(client).not.toContain(plugin);
    expect(fs.readFileSync(shell.cssModulePath, 'utf8').split('\n')).toEqual([
      '/* Generated by po web builder. Do not edit by hand. */',
      `@source "${path.join(host, 'src', 'web')}";`,
      '',
    ]);
  });

  it('gives two copies of one pluginId distinct slots and distinct import names', async () => {
    const host = hostPackage([{ pluginId: 'shell', scopes: ['host'], client: './src/web/shell.ts' }]);
    const copies = [pluginPackage('voice'), pluginPackage('voice')];
    const plugins = await scanWebPlugins(host, copies);
    const [shellPlugin, first, second] = plugins;
    expect(shellPlugin?.slot).toBe('shell');
    expect(first?.slot).toMatch(/^voice\.[0-9a-f]{8}$/);
    expect(second?.slot).toMatch(/^voice\.[0-9a-f]{8}$/);
    expect(first?.slot).not.toBe(second?.slot);

    const modules = await writeSyncWebPluginModules(plugins, tempDir('po-web-generated-'), host);

    const names = [...fs.readFileSync(modules.clientModulePath, 'utf8').matchAll(/webPlugin as (\w+)/g)].map(
      (match) => match[1],
    );
    expect(names).toEqual([
      'shellPlugin',
      `${first?.slot.replace('.', '_')}Plugin`,
      `${second?.slot.replace('.', '_')}Plugin`,
    ]);
    expect(new Set(names).size).toBe(3);
  });
});
