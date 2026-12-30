/**
 * ViteReactNativeBundlerService Tests
 *
 * TESTING PATTERNS:
 * - Temporary fake app with its own node_modules copies of react, react-dom and react-native-web
 * - Real Vite resolution through the service's resolve config
 * - Behavior-focused assertions that React and React Native resolve into the app, even when
 *   imported from style-system's own dev copy of react-native-web (the React #527 mismatch case)
 */

import { promises as fs, realpathSync } from 'node:fs';
import { createNodeStyleSystemHost } from '../../../src/bin/nodeHost';
const host = createNodeStyleSystemHost();

import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

import { chromium } from 'playwright';
import { createServer, type AliasOptions, type Plugin, type UserConfig, type ViteDevServer } from 'vite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ViteReactBundlerService, ViteReactNativeBundlerService } from '../../../src/services/BundlerService';

const TEMP_PREFIX = 'style-system-vite-react-native-';
const require = createRequire(import.meta.url);
// style-system's own dev copy of react-native-web, next to its own React: never what a story should get.
const REACT_NATIVE_WEB_IMPORTER = require.resolve('react-native-web');

interface ResolveConfigProvider {
  getViteResolveConfig(appPath: string): Promise<{ alias: AliasOptions; extensions?: string[] }>;
}

it('loads SVG assets asynchronously and ignores missing assets', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), TEMP_PREFIX));
  const service = new ViteReactNativeBundlerService({}, undefined, host) as unknown as {
    getAdditionalVitePlugins(): Promise<Array<{ name: string; load?: (id: string) => Promise<string | null> }>>;
  };
  try {
    const source = '<svg xmlns="http://www.w3.org/2000/svg" />';
    const svgPath = path.join(directory, 'icon.svg');
    await fs.writeFile(svgPath, source);
    const plugin = (await service.getAdditionalVitePlugins()).find(
      ({ name }) => name === 'vite-react-native-svg-component',
    );
    expect(plugin).toBeDefined();
    await expect(plugin!.load!(svgPath)).resolves.toContain(
      `data:image/svg+xml;base64,${Buffer.from(source).toString('base64')}`,
    );
    await expect(plugin!.load!(`${svgPath}?import`)).resolves.toContain('function SvgAsset');
    await expect(plugin!.load!(path.join(directory, 'missing.svg'))).resolves.toBeNull();
    await expect(plugin!.load!(path.join(directory, 'other.ts'))).resolves.toBeNull();
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

it('stubs native-only modules that web bundles still reach', async () => {
  const service = new ViteReactNativeBundlerService({}, undefined, host) as unknown as {
    getAdditionalVitePlugins(): Promise<Array<{ name: string; load?: (id: string) => string | null }>>;
  };
  const plugin = (await service.getAdditionalVitePlugins()).find(
    ({ name }) => name === 'vite-stub-expo-type-declarations',
  );
  const svgModule = '/repo/node_modules/react-native-svg/lib/module';

  expect(plugin).toBeDefined();
  expect(plugin!.load!('/repo/node_modules/expo-modules-core/build/ts-declarations/global.ts')).toBe('export {};');
  expect(plugin!.load!(`${svgModule}/fabric/NativeSvgSoundModule.js`)).toBe('export {};');
  expect(plugin!.load!(`${svgModule}/fabric/NativeSvgViewModule.js`)).toBe('export {};');
  expect(plugin!.load!(`${svgModule}/fabric/CircleNativeComponent.js`)).toBeNull();
  expect(plugin!.load!(`${svgModule}/elements.web.js`)).toBeNull();
});

it('stubs native-only modules in the dev-server dependency optimizer', async () => {
  const service = new ViteReactNativeBundlerService({}, undefined, host) as unknown as {
    getAdditionalVitePlugins(): Promise<Plugin[]>;
  };
  const optimizePlugin = (await service.getAdditionalVitePlugins()).find(
    ({ name }) => name === 'vite-react-native-optimize-deps',
  );
  const config = (optimizePlugin!.config as (config: UserConfig) => UserConfig)({});
  const plugins = config.optimizeDeps!.rolldownOptions!.plugins;
  const stub: unknown = Array.isArray(plugins) ? plugins[0] : undefined;
  if (!stub || typeof stub !== 'object' || !('load' in stub) || typeof stub.load !== 'function') {
    throw new Error('Expected a native module stub with a load hook');
  }

  expect(stub.load('/repo/node_modules/react-native-svg/lib/module/fabric/NativeSvgSoundModule.js')).toBe('export {};');
});

async function writeFakePackage(appPath: string, name: string, files: string[]): Promise<void> {
  const dir = path.join(appPath, 'node_modules', name);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name, version: '0.0.0-fake', main: 'index.js' }));
  for (const file of files) {
    await fs.writeFile(path.join(dir, file), `export const marker = ${JSON.stringify(`${name}/${file}`)};\n`);
  }
}

describe('ViteReactNativeBundlerService React aliases', () => {
  let appPath: string;
  let server: ViteDevServer | undefined;

  beforeEach(async () => {
    appPath = realpathSync(await fs.mkdtemp(path.join(os.tmpdir(), TEMP_PREFIX)));
    await fs.writeFile(path.join(appPath, 'package.json'), JSON.stringify({ name: 'fake-app', private: true }));
    await writeFakePackage(appPath, 'react', ['index.js', 'jsx-runtime.js']);
    await writeFakePackage(appPath, 'react-dom', ['index.js', 'client.js']);
    await writeFakePackage(appPath, 'react-native-unistyles', ['index.js']);
    await writeFakePackage(appPath, 'react-native-web', ['index.js']);
  });

  afterEach(async () => {
    await server?.close();
    server = undefined;
    await fs.rm(appPath, { recursive: true, force: true });
  });

  it.each([
    ['react', 'node_modules/react/index.js'],
    ['react/jsx-runtime', 'node_modules/react/jsx-runtime.js'],
    ['react-dom', 'node_modules/react-dom/index.js'],
    ['react-dom/client', 'node_modules/react-dom/client.js'],
    ['react-native', 'node_modules/react-native-web/index.js'],
  ])('resolves %s into the app from react-native-web', async (specifier, expected) => {
    const service = new ViteReactNativeBundlerService({}, undefined, host) as unknown as ResolveConfigProvider;
    server = await createServer({
      root: appPath,
      configFile: false,
      logLevel: 'silent',
      resolve: await service.getViteResolveConfig(appPath),
      server: { middlewareMode: true, hmr: false, watch: null },
      optimizeDeps: { noDiscovery: true, include: [] },
    });

    const resolved = await server.pluginContainer.resolveId(specifier, REACT_NATIVE_WEB_IMPORTER);

    expect(resolved?.id).toBe(path.join(appPath, expected));
  });

  it.each([
    ['react', 'node_modules/react/index.js'],
    ['react-dom/client', 'node_modules/react-dom/client.js'],
  ])('web stories resolve %s into the app, not the tool', async (specifier, expected) => {
    const service = new ViteReactBundlerService({}, undefined, host) as unknown as ResolveConfigProvider;
    server = await createServer({
      root: appPath,
      configFile: false,
      logLevel: 'silent',
      resolve: await service.getViteResolveConfig(appPath),
      server: { middlewareMode: true, hmr: false, watch: null },
      optimizeDeps: { noDiscovery: true, include: [] },
    });

    const resolved = await server.pluginContainer.resolveId(specifier, REACT_NATIVE_WEB_IMPORTER);

    expect(resolved?.id).toBe(path.join(appPath, expected));
  });
});

it('cold renders native dependencies with discovery and nested CommonJS optimization enabled', async () => {
  const appPath = path.resolve(import.meta.dirname, '../../../../../../packages/clients/po-native');
  const tempRoot = realpathSync(await fs.mkdtemp(path.join(os.tmpdir(), TEMP_PREFIX)));
  const service = new ViteReactNativeBundlerService({}, undefined, host) as unknown as ResolveConfigProvider & {
    getAdditionalVitePlugins(appPath: string): Promise<Plugin[]>;
    getViteDefineConfig(): UserConfig['define'];
  };
  let server: ViteDevServer | undefined;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  const errors: string[] = [];
  const requests: string[] = [];
  try {
    await fs.symlink(path.join(appPath, 'node_modules'), path.join(tempRoot, 'node_modules'), 'dir');
    await fs.writeFile(
      path.join(tempRoot, 'index.html'),
      '<div id="root"></div><script type="module" src="/entry.jsx"></script>',
    );
    await fs.writeFile(
      path.join(tempRoot, 'entry.jsx'),
      `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import SegmentedControl from '@react-native-segmented-control/segmented-control';
      import { SafeAreaProvider } from 'react-native-safe-area-context';
      import { GestureHandlerRootView } from 'react-native-gesture-handler';
      // Discovered after the first optimize, like a story loaded on demand.
      const Sheet = React.lazy(() => import('./sheet.jsx'));
      createRoot(document.getElementById('root')).render(
        <SafeAreaProvider initialMetrics={{ frame: { x: 0, y: 0, width: 393, height: 852 }, insets: { top: 0, right: 0, bottom: 0, left: 0 } }}>
          <GestureHandlerRootView>
            <SegmentedControl values={['Cold', 'Render']} selectedIndex={0} />
            <React.Suspense fallback={null}><Sheet /></React.Suspense>
          </GestureHandlerRootView>
        </SafeAreaProvider>
      );
    `,
    );
    // bottom-sheet pulls reanimated into the optimizer, where only .web.* resolution avoids
    // the native findHostInstance.js and its missing ReactFabric require. The direct
    // reanimated import must be pre-bundled too, or its CommonJS scripts load raw.
    // expo-image-picker ships a TypeScript entry and quick-base64 binds a TurboModule at
    // import; either one fails the re-optimize and leaves every dep at 504.
    await fs.writeFile(
      path.join(tempRoot, 'sheet.jsx'),
      `
      import React from 'react';
      import { Text } from 'react-native';
      import { BottomSheetView } from '@gorhom/bottom-sheet';
      import 'expo/build/winter/runtime';
      import { launchImageLibraryAsync } from 'expo-image-picker';
      import { fromByteArray } from 'react-native-quick-base64';
      import Animated, { useAnimatedStyle, useSharedValue } from 'react-native-reanimated';
      export default function Sheet() {
        const opacity = useSharedValue(1);
        const style = useAnimatedStyle(() => ({ opacity: opacity.value }));
        const ready = BottomSheetView && launchImageLibraryAsync && fromByteArray(new Uint8Array([1])) === 'AQ==';
        return <Animated.View style={style}><Text>{ready ? 'Sheet' : 'Missing'}</Text></Animated.View>;
      }
    `,
    );
    server = await createServer({
      root: tempRoot,
      configFile: false,
      cacheDir: path.join(tempRoot, 'cache/node_modules/.vite'),
      plugins: await service.getAdditionalVitePlugins(appPath),
      resolve: await service.getViteResolveConfig(appPath),
      define: service.getViteDefineConfig(),
      oxc: false,
      server: { port: 0, host: '127.0.0.1', watch: null },
      customLogger: {
        hasWarned: false,
        info() {},
        warn() {},
        warnOnce() {},
        clearScreen() {},
        hasErrorLogged: () => false,
        error: (message) => {
          errors.push(message);
        },
      },
    });
    expect(server.config.optimizeDeps.noDiscovery).not.toBe(true);
    await server.listen();
    const address = server.httpServer?.address();
    if (!address || typeof address === 'string') throw new Error('Missing test server address');
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('request', (request) => requests.push(request.url()));
    await page.goto(`http://127.0.0.1:${address.port}`);
    for (const text of ['Cold', 'Sheet']) {
      await page
        .getByText(text, { exact: true })
        .waitFor({ timeout: 15_000 })
        .catch((error: unknown) => {
          throw new Error(`Cold render of ${text} failed: ${errors.join('\n')}`, { cause: error });
        });
    }
    expect(requests.some((url) => url.includes('.web.js'))).toBe(true);
    expect(requests.some((url) => url.includes('invariant'))).toBe(true);
    expect(errors).toEqual([]);
  } finally {
    await browser?.close();
    await server?.close();
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
}, 60_000);

it('cold renders a pre-bundled dependency that imports @expo/vector-icons', async () => {
  const appPath = path.resolve(import.meta.dirname, '../../../../../../packages/clients/po-native');
  const tempRoot = realpathSync(await fs.mkdtemp(path.join(os.tmpdir(), TEMP_PREFIX)));
  const service = new ViteReactNativeBundlerService({}, undefined, host) as unknown as ResolveConfigProvider & {
    getAdditionalVitePlugins(appPath: string): Promise<Plugin[]>;
    getViteDefineConfig(): UserConfig['define'];
  };
  let server: ViteDevServer | undefined;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  const errors: string[] = [];
  try {
    // A real node_modules folder (links to the app's packages) so a fake UI library can sit
    // beside them, like @example/frontend-native-ui in a consumer app.
    const modules = path.join(tempRoot, 'node_modules');
    await fs.mkdir(modules);
    for (const name of ['react', 'react-dom', 'react-native-web', '@expo']) {
      await fs.symlink(path.join(appPath, 'node_modules', name), path.join(modules, name), 'dir');
    }
    const uiLibrary = path.join(modules, 'fake-icon-ui');
    await fs.mkdir(uiLibrary);
    await fs.writeFile(
      path.join(uiLibrary, 'package.json'),
      JSON.stringify({ name: 'fake-icon-ui', version: '0.0.0-fake', main: 'index.js' }),
    );
    // @expo/vector-icons ships JSX in .js files: pre-bundling it fails the optimizer and
    // leaves every newly discovered dep at 504.
    await fs.writeFile(
      path.join(uiLibrary, 'index.js'),
      `
      import React from 'react';
      import MaterialIcons from '@expo/vector-icons/MaterialIcons';
      export function Glyph() {
        return React.createElement(MaterialIcons, { name: 'home', size: 24 });
      }
    `,
    );
    await fs.writeFile(
      path.join(tempRoot, 'index.html'),
      '<div id="root"></div><script type="module" src="/entry.jsx"></script>',
    );
    await fs.writeFile(
      path.join(tempRoot, 'entry.jsx'),
      `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { Text } from 'react-native';
      import { Glyph } from 'fake-icon-ui';
      createRoot(document.getElementById('root')).render(<><Glyph /><Text>Icons</Text></>);
    `,
    );
    server = await createServer({
      root: tempRoot,
      configFile: false,
      cacheDir: path.join(tempRoot, 'cache/node_modules/.vite'),
      plugins: await service.getAdditionalVitePlugins(appPath),
      resolve: await service.getViteResolveConfig(appPath),
      define: service.getViteDefineConfig(),
      oxc: false,
      server: { port: 0, host: '127.0.0.1', watch: null },
      customLogger: {
        hasWarned: false,
        info() {},
        warn() {},
        warnOnce() {},
        clearScreen() {},
        hasErrorLogged: () => false,
        error: (message) => {
          errors.push(message);
        },
      },
    });
    await server.listen();
    const address = server.httpServer?.address();
    if (!address || typeof address === 'string') throw new Error('Missing test server address');
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${address.port}`);
    await page
      .getByText('Icons', { exact: true })
      .waitFor({ timeout: 15_000 })
      .catch((error: unknown) => {
        throw new Error(`Cold render with @expo/vector-icons failed: ${errors.join('\n')}`, { cause: error });
      });
    expect(errors).toEqual([]);
  } finally {
    await browser?.close();
    await server?.close();
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
}, 60_000);

it('strips Flow from segmented-control without transforming unrelated dependencies', async () => {
  const appPath = path.resolve(import.meta.dirname, '../../../../../../packages/clients/po-native');
  const appRequire = createRequire(path.join(appPath, 'package.json'));
  const service = new ViteReactNativeBundlerService({}, undefined, host) as unknown as {
    getAdditionalVitePlugins(appPath: string): Promise<
      Array<{
        name: string;
        transform?: (code: string, id: string) => Promise<{ code: string } | null>;
      }>
    >;
  };
  const plugin = (await service.getAdditionalVitePlugins(appPath)).find(
    ({ name }) => name === 'vite-react-native-babel',
  );
  const id = path.join(
    path.dirname(appRequire.resolve('@react-native-segmented-control/segmented-control')),
    'SegmentedControl.js',
  );
  const source = await fs.readFile(id, 'utf8');
  expect(source).toContain('import type');
  const result = await plugin?.transform?.(source, `${id}?v=cold-discovery`);
  expect(result?.code).toBeTruthy();
  expect(result?.code).not.toContain('import type');
  expect(result?.code).not.toContain('type Props');
  expect(result?.code).toContain('React.createElement');
  expect(result?.code).not.toContain('<View');
  expect(
    await plugin?.transform?.('export const value: number = 1;', path.join(appPath, 'node_modules/unrelated/index.js')),
  ).toBeNull();
});
