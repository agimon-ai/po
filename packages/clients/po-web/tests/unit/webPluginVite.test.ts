import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  WEB_PLUGIN_RUNTIME_SPECIFIERS,
  readDevPluginRoots,
  webPluginOverridePlugin,
  webPluginRuntimeAliases,
  webPluginRuntimeGlobal,
} from '@agimon-ai/po-cli/webBuilder';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { installPoFixturePackages } from '../../../../cli/po-cli/tests/support/installPoFixturePackages.js';

const temporaryDirectories: string[] = [];

function temporaryDirectory(): string {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-web-vite-')));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  vi.clearAllMocks();
  for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe('the standalone plugin runtime facade', () => {
  it('externalizes the complete shared singleton set by exact specifier', () => {
    expect(WEB_PLUGIN_RUNTIME_SPECIFIERS).toEqual([
      'react',
      'react/jsx-runtime',
      'react/jsx-dev-runtime',
      'react-dom',
      'react-dom/client',
      '@tanstack/store',
      '@tanstack/react-store',
      '@tanstack/react-router',
      '@agimon-ai/po-web-dashboard',
      '@agimon-ai/po-web-dashboard/views',
      '@agimon-ai/po-core/web',
      '@agimon-ai/po-web-components',
      '@agimon-ai/po-web-security/browser',
      '@codemirror/state',
      '@codemirror/view',
    ]);
    expect(webPluginRuntimeGlobal('react/jsx-runtime')).toBe('globalThis.PoWebPluginRuntime.reactJsxRuntime');
    expect(webPluginRuntimeGlobal('react/jsx-dev-runtime')).toBe('globalThis.PoWebPluginRuntime.reactJsxDevRuntime');
    expect(webPluginRuntimeGlobal('@codemirror/view')).toBe('globalThis.PoWebPluginRuntime.codemirrorView');
    expect(webPluginRuntimeGlobal('@agimon-ai/po-web-dashboard')).toBe('globalThis.PoWebPluginRuntime.dashboard');
    expect(webPluginRuntimeGlobal('@agimon-ai/po-web-dashboard/views')).toBe(
      'globalThis.PoWebPluginRuntime.dashboardViews',
    );
    expect(webPluginRuntimeGlobal('@tanstack/react-router')).toBe('globalThis.PoWebPluginRuntime.tanstackRouter');
  });

  it('resolves transformed plugin imports from the host runtime dependency tree', () => {
    const clientRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/web');
    const alias = webPluginRuntimeAliases(clientRoot).find(
      ({ find }) => find instanceof RegExp && find.test('react/jsx-dev-runtime'),
    );

    if (alias === undefined || !(alias.find instanceof RegExp)) {
      throw new Error('The host runtime did not resolve the React JSX development runtime.');
    }
    expect(alias.find.test('react/jsx-dev-runtime/extra')).toBe(false);
    expect(fs.existsSync(alias.replacement)).toBe(true);
  });
  it('only delegates resolution for generated registry imports', async () => {
    const root = '/host/web';
    const generated = {
      clientModulePath: '/generated/client.ts',
      cssModulePath: '/generated/styles.css',
    };
    const hook = webPluginOverridePlugin(root, generated).resolveId;
    if (typeof hook !== 'function') throw new Error('Expected a resolveId hook.');
    const resolve = vi.fn(async (source: string) => ({
      id:
        source === './webPlugins.generated'
          ? path.join(root, 'app/webPlugins.generated.ts')
          : source === './webPluginSources.generated.css'
            ? path.join(root, 'styles/webPluginSources.generated.css')
            : source,
    }));
    const context = { resolve } as never;
    const resolveOptions = { isEntry: false, attributes: {}, importerRawId: undefined, importerAttributes: {} };
    for (const source of ['react', './unrelated.ts', '\0virtual-module']) {
      expect(await hook.call(context, source, undefined, resolveOptions)).toBeNull();
    }
    expect(resolve).not.toHaveBeenCalled();
    expect(await hook.call(context, './webPlugins.generated', undefined, resolveOptions)).toBe(
      generated.clientModulePath,
    );
    expect(await hook.call(context, './webPluginSources.generated.css', undefined, resolveOptions)).toBe(
      generated.cssModulePath,
    );
    expect(await hook.call(context, '/elsewhere/webPlugins.generated.ts', undefined, resolveOptions)).toBeNull();
    expect(resolve).toHaveBeenCalledTimes(3);
  });
});
describe('readDevPluginRoots', () => {
  it('prefers an explicit roots list without reading a registration', async () => {
    expect(await readDevPluginRoots({ PO_WEB_PLUGIN_ROOTS: ['/one', '/two'].join(path.delimiter) }, '/home')).toEqual([
      '/one',
      '/two',
    ]);
  });

  it('returns no roots when no repository is selected', async () => {
    expect(await readDevPluginRoots({}, '/home')).toEqual([]);
  });

  it('resolves roots live from the selected repository configuration', async () => {
    const repo = temporaryDirectory();
    const home = temporaryDirectory();
    installPoFixturePackages(repo);
    installPoFixturePackages(home);
    fs.mkdirSync(path.join(repo, '.po'));
    fs.writeFileSync(
      path.join(repo, '.po', 'presets.yaml'),
      'layers: {}\ndefaultPreset: plain\npreset:\n  plain: []\n',
    );

    const roots = await readDevPluginRoots({ PO_ROOT: repo, HOME: home }, home);

    // Po's own fixed packages compose into every root; each root is a package directory.
    expect(roots.length).toBeGreaterThan(0);
    for (const root of roots) expect(fs.existsSync(path.join(root, 'package.json'))).toBe(true);
  });
});
