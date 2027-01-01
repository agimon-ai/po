/**
 * ViteReactBundlerService Tests
 *
 * TESTING PATTERNS:
 * - Unit tests for generated Tailwind wrapper CSS
 * - Temporary filesystem fixtures for CSS entrypoint discovery
 * - Behavior-focused assertions for fallback and explicit CSS paths
 */

import { promises as fs, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import * as vite from 'vite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ViteReactBundlerService, ViteReactNativeBundlerService } from '../../../src/services/BundlerService';
import { takeScreenshot } from '../../../src/utils/screenshot';
import { createNodeStyleSystemHost } from '../../../src/bin/nodeHost';
const host = createNodeStyleSystemHost();

vi.mock('vite', async (importOriginal) => {
  const original = await importOriginal<typeof vite>();
  return { ...original, createServer: vi.fn(original.createServer) };
});

const TEMP_PREFIX = 'style-system-vite-react-';
const APP_DIR = 'test-app';
const APP_MAIN_CSS = 'src/assets/main.css';
const EXPLICIT_CSS = 'src/styles/custom.css';
const TAILWIND_IMPORT = "@import 'tailwindcss';";
const APPS_SOURCE = '/apps';
const FRONTEND_PACKAGES_SOURCE = '/packages/frontend';
const NATIVE_BABEL_TRANSFORM_PLUGIN = 'vite-react-native-babel';
const WORKSPACE_ROOT = path.resolve(process.cwd(), '../../..');
const UNSENDBOX_NATIVE_APP_PATH = path.join(WORKSPACE_ROOT, 'apps/unsendbox-native-app');
const USAGE_METER_STORY_PATH = path.join(UNSENDBOX_NATIVE_APP_PATH, 'src/components/UsageMeter/View.stories.tsx');
const UNSENDBOX_UNISTYLES_CONFIG = 'unistyles.ts';
const PLAYGROUND_STORY = 'Playground';
const NATIVE_VIEWPORT = { width: 393, height: 852 } as const;
const DEFAULT_STORY = 'Default';
const MISSING_START_ENTRY_SPECIFIER = '#tanstack-start-entry';
const TANSTACK_START_BUILD_TIMEOUT_MS = 180_000;
const INLINE_DYNAMIC_IMPORTS_WARNING =
  '`inlineDynamicImports` option is ignored because `codeSplitting: false` is set.';
const BUNDLER_SOURCE_PATH = path.join(
  WORKSPACE_ROOT,
  'packages/tooling/style-system/src/services/BundlerService/ViteReactBundlerService.ts',
);
const TANSTACK_START_STORIES = [
  {
    label: 'pubroo-template-classic-forum TopicsRouteView',
    appPath: path.join(WORKSPACE_ROOT, 'apps/pubroo-template-classic-forum'),
    componentPath: path.join(
      WORKSPACE_ROOT,
      'apps/pubroo-template-classic-forum/src/routes/topics/-ui/components/TopicsRoute/TopicsRouteView.stories.tsx',
    ),
  },
  {
    label: 'boomlink-template-tanstack-start TemplateStyleGuide',
    appPath: path.join(WORKSPACE_ROOT, 'apps/boomlink-template-tanstack-start'),
    componentPath: path.join(
      WORKSPACE_ROOT,
      'apps/boomlink-template-tanstack-start/src/TemplateStyleGuide.stories.tsx',
    ),
  },
] as const;

/**
 * Some suites below render real stories from sibling applications (apps/*) and
 * resolve the React Native toolchain from those applications. Both are provided
 * by the AgiFlow application monorepo, not by this publishing repository, so the
 * affected tests are skipped when either fixture is unavailable.
 *
 * The probe checks for an application manifest rather than the directory, because
 * a skipped run must not be re-enabled by the scratch directories these bundler
 * tests themselves create under `<appPath>/.tmp`.
 */
function hasApplicationFixture(appPath: string): boolean {
  return existsSync(path.join(appPath, 'package.json'));
}

const hasTanStackAppFixtures = TANSTACK_START_STORIES.every(({ appPath }) => hasApplicationFixture(appPath));
const hasNativeToolchain = (() => {
  try {
    createRequire(path.join(process.cwd(), 'package.json')).resolve('react-native-unistyles/package.json');
    return true;
  } catch {
    return false;
  }
})();
const hasNativeAppFixtures = hasApplicationFixture(UNSENDBOX_NATIVE_APP_PATH) && hasNativeToolchain;

interface WrapperCssGenerator {
  generateWrapperCss(appPath: string, cssFiles: string[]): Promise<string>;
  generateEntryFile(options: {
    componentPath: string;
    storyName: string;
    args: Record<string, unknown>;
    appPath: string;
    darkMode: boolean;
    wrapperCssPath: string;
  }): string;
  getViteResolveConfig(appPath: string): Promise<{
    alias: Array<{ find: string | RegExp; replacement: string }>;
  }>;
  prerenderComponent(options: {
    componentPath: string;
    storyName: string;
    appPath: string;
    cssFiles: string[];
  }): Promise<{ htmlFilePath: string }>;
}

interface NativePluginProvider {
  getAdditionalVitePlugins(appPath: string): Promise<
    Array<{
      name: string;
      transform?: (code: string, id: string) => Promise<{ code: string } | null>;
    }>
  >;
  generatePreviewStyles(): string;
  generateEntryFile(options: {
    componentPath: string;
    storyName: string;
    args: Record<string, unknown>;
    appPath: string;
    darkMode: boolean;
    wrapperCssPath: string;
    unistylesConfig: string;
  }): string;
  getViteResolveConfig(appPath: string): Promise<{
    alias: Array<{ find: string | RegExp; replacement: string }>;
  }>;
  prerenderComponent(options: {
    componentPath: string;
    storyName: string;
    args: Record<string, unknown>;
    appPath: string;
    darkMode: boolean;
    cssFiles: string[];
    unistylesConfig: string;
  }): Promise<{ htmlFilePath: string }>;
}

describe('ViteReactBundlerService', () => {
  let tempRoot: string;
  let appPath: string;
  let service: WrapperCssGenerator;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), TEMP_PREFIX));
    appPath = path.join(tempRoot, APP_DIR);
    await fs.mkdir(appPath, { recursive: true });
    service = new ViteReactBundlerService({}, undefined, host) as unknown as WrapperCssGenerator;
  });

  afterEach(async () => {
    await fs.rm(tempRoot, { recursive: true, force: true });
    ViteReactBundlerService.resetInstance();
  });

  it.each([false, true])('closes a failed startup and allows retry (close rejects: %s)', async (closeRejects) => {
    const bundler = new ViteReactBundlerService({}, undefined, host);
    const failure = new Error('listen failed');
    const close = closeRejects
      ? vi.fn().mockRejectedValue(new Error('close failed'))
      : vi.fn().mockResolvedValue(undefined);
    const create = vi.spyOn(vite, 'createServer');
    create.mockResolvedValueOnce({
      listen: vi.fn().mockRejectedValue(failure),
      close,
    } as unknown as vite.ViteDevServer);
    create.mockResolvedValueOnce({
      listen: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
      httpServer: { address: () => ({ port: 12345 }) },
    } as unknown as vite.ViteDevServer);

    try {
      await expect(bundler.startDevServer(appPath)).rejects.toMatchObject({ cause: failure });
      expect(close).toHaveBeenCalledTimes(1);
      expect(bundler.isServerRunning()).toBe(false);
      await expect(bundler.startDevServer(appPath)).resolves.toEqual({ url: 'http://localhost:12345', port: 12345 });
      expect(create).toHaveBeenCalledTimes(2);
    } finally {
      await bundler.cleanup();
      create.mockRestore();
    }
  });

  it('inlines the discovered app main stylesheet when no cssFiles are configured', async () => {
    await fs.mkdir(path.dirname(path.join(appPath, APP_MAIN_CSS)), { recursive: true });
    await fs.writeFile(path.join(appPath, APP_MAIN_CSS), '.main-marker {}');

    const css = await service.generateWrapperCss(appPath, []);

    expect(css).toContain(`/* ${APP_MAIN_CSS} */\n.main-marker {}`);
    expect(css).not.toContain(TAILWIND_IMPORT);
    expect(css).toContain(APPS_SOURCE);
    expect(css).toContain(FRONTEND_PACKAGES_SOURCE);
  });

  it('inlines explicit cssFiles before sources and does not add fallback Tailwind imports', async () => {
    await fs.mkdir(path.dirname(path.join(appPath, EXPLICIT_CSS)), { recursive: true });
    await fs.writeFile(path.join(appPath, EXPLICIT_CSS), '.custom-marker {}');

    const css = await service.generateWrapperCss(appPath, [EXPLICIT_CSS]);

    expect(css).toContain('.custom-marker {}');
    expect(css).not.toContain(TAILWIND_IMPORT);
    expect(css.indexOf('.custom-marker')).toBeLessThan(css.indexOf('@source'));
  });

  it('roots the dev server in an empty folder so stale .tmp builds are never scanned', async () => {
    // A retained build that imports a missing package used to break and bloat the dependency scan
    await fs.mkdir(path.join(appPath, '.tmp', 'dist-old'), { recursive: true });
    await fs.writeFile(
      path.join(appPath, '.tmp', 'dist-old', 'index.html'),
      '<script type="module">import "missing-package";</script>',
    );
    const bundler = new ViteReactBundlerService({}, undefined, host);
    const create = vi.spyOn(vite, 'createServer');
    create.mockResolvedValueOnce({
      listen: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
      httpServer: { address: () => ({ port: 12345 }) },
    } as unknown as vite.ViteDevServer);

    try {
      await bundler.startDevServer(appPath);
      const viteRoot = path.join(appPath, '.tmp', 'style-system', 'root');
      expect(create.mock.calls[0]?.[0]?.root).toBe(viteRoot);
      expect(await fs.readdir(viteRoot)).toEqual([]);
    } finally {
      await bundler.cleanup();
      create.mockRestore();
    }
    const scopes = await fs.readdir(path.join(appPath, '.tmp', 'style-system'));
    expect(scopes).toEqual(['root']);
  });

  it('preserves absolute CSS file paths', async () => {
    const absoluteCssPath = path.join(tempRoot, 'shared', 'fonts.css');

    const css = await service.generateWrapperCss(appPath, [absoluteCssPath]);

    expect(css).toContain(`@import '${absoluteCssPath}';`);
  });

  it('adds a bare Tailwind import when no app stylesheet exists', async () => {
    const css = await service.generateWrapperCss(appPath, []);

    expect(css).toContain(TAILWIND_IMPORT);
    expect(css).toContain(APPS_SOURCE);
    expect(css).toContain(FRONTEND_PACKAGES_SOURCE);
  });

  it('does not pass the obsolete inlineDynamicImports option to Vite', async () => {
    const source = await fs.readFile(BUNDLER_SOURCE_PATH, 'utf8');

    expect(source).not.toContain('inlineDynamicImports');
  });

  it('generates a root mount that tolerates single-file scripts in head', () => {
    const entryFile = service.generateEntryFile({
      componentPath: path.join(appPath, 'src/Button.stories.tsx'),
      storyName: 'Playground',
      args: {},
      appPath,
      darkMode: false,
      wrapperCssPath: path.join(appPath, '.tmp/style-system/root/wrapper-Playground.css'),
    });

    expect(entryFile).toContain('requestAnimationFrame(mount)');
    expect(entryFile).toContain("document.getElementById('root')");
    expect(entryFile).toContain('mountAttempts > 120');
  });

  it('wraps rendered output with story and meta decorators and supports meta.render fallback', () => {
    const entryFile = service.generateEntryFile({
      componentPath: path.join(appPath, 'src/Button.stories.tsx'),
      storyName: 'Playground',
      args: {},
      appPath,
      darkMode: false,
      wrapperCssPath: path.join(appPath, '.tmp/style-system/root/wrapper-Playground.css'),
    });

    expect(entryFile).toContain('meta.render');
    expect(entryFile).toContain('Story?.decorators');
    expect(entryFile).toContain('applyDecorators');
    expect(entryFile).toContain('storyContext');
    expect(entryFile).toContain('const args = { ...metaArgs, ...storyArgs');
  });

  it('resolves web-theme directly to the Tailwind merge source module', async () => {
    const resolveConfig = await service.getViteResolveConfig(appPath);

    expect(resolveConfig.alias).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          replacement: expect.stringContaining('packages/frontend/web-theme/src/modules/tailwindMerge.ts'),
        }),
      ]),
    );
  });

  it('resolves workspace paths from the app workspace, not the process working directory', async () => {
    await fs.mkdir(path.join(tempRoot, '.git'));

    const resolveConfig = await service.getViteResolveConfig(appPath);
    const css = await service.generateWrapperCss(appPath, ['packages/ui/styles.css']);

    expect(resolveConfig.alias).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          replacement: path.join(tempRoot, 'packages/frontend/web-theme/src/modules/tailwindMerge.ts'),
        }),
      ]),
    );
    expect(css).toContain(`@import '${path.join(tempRoot, 'packages/ui/styles.css')}';`);
    expect(css).toContain(`@source "${path.join(tempRoot, 'apps/')}";`);
  });

  it('rejects absolute CSS paths in a sibling directory that shares the workspace prefix', async () => {
    await fs.mkdir(path.join(tempRoot, '.git'));

    await expect(
      service.prerenderComponent({
        componentPath: path.join(appPath, 'src/Button.stories.tsx'),
        storyName: 'Playground',
        appPath,
        cssFiles: [`${tempRoot}-evil/theme.css`],
      }),
    ).rejects.toThrow(/within workspace boundaries/);
  });

  it('removes its build scope and output when the build fails', async () => {
    const storyPath = path.join(appPath, 'Broken.stories.tsx');
    await fs.writeFile(storyPath, "import './missing-module';\nexport default {};\nexport const Playground = {};\n");

    await expect(
      service.prerenderComponent({ componentPath: storyPath, storyName: 'Playground', appPath, cssFiles: [] }),
    ).rejects.toThrow(/Failed to build component/);

    const styleSystemDir = path.join(appPath, '.tmp', 'style-system');
    expect(await fs.readdir(styleSystemDir)).toEqual(['root']);
    expect(await fs.readdir(path.join(styleSystemDir, 'root'))).toEqual([]);
  });
});

describe.skipIf(!hasTanStackAppFixtures)('ViteReactBundlerService single-file prerendering', () => {
  afterEach(async () => {
    await ViteReactBundlerService.getInstance().cleanup();
    ViteReactBundlerService.resetInstance();
  });

  it(
    'builds inline JavaScript and CSS without the Rolldown option warning',
    async () => {
      const service = new ViteReactBundlerService({}, undefined, host);
      const story = TANSTACK_START_STORIES[1];
      let stderr = '';
      let outputDirectory: string | undefined;
      const stderrWrite = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
        stderr += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
        return true;
      });

      try {
        const { htmlFilePath } = await service.prerenderComponent({
          componentPath: story.componentPath,
          storyName: DEFAULT_STORY,
          args: {},
          appPath: story.appPath,
          darkMode: false,
          cssFiles: [],
        });
        outputDirectory = path.dirname(htmlFilePath);
        const html = await fs.readFile(htmlFilePath, 'utf8');
        const documentMarkup = html
          .replace(/(<script\b[^>]*>)[\s\S]*?<\/script(?:[\s/][^>]*)?>/gi, '$1</script>')
          .replace(/(<style\b[^>]*>)[\s\S]*?<\/style(?:[\s/][^>]*)?>/gi, '$1</style>');

        expect(stderr.split(INLINE_DYNAMIC_IMPORTS_WARNING)).toHaveLength(1);
        expect((await fs.stat(htmlFilePath)).size).toBeGreaterThan(0);
        expect(html).toMatch(/<script\b(?![^>]*\bsrc\s*=)[^>]*>[\s\S]*?\S[\s\S]*?<\/script(?:[\s/][^>]*)?>/i);
        expect(html).toMatch(/<style\b[^>]*>[\s\S]*?\S[\s\S]*?<\/style(?:[\s/][^>]*)?>/i);
        expect(documentMarkup).not.toMatch(/<script\b[^>]*\bsrc\s*=/i);
        expect(documentMarkup).not.toMatch(/<link\b[^>]*\brel\s*=\s*["']?stylesheet\b/i);
      } finally {
        stderrWrite.mockRestore();
        if (outputDirectory) await fs.rm(outputDirectory, { recursive: true, force: true });
      }
    },
    TANSTACK_START_BUILD_TIMEOUT_MS,
  );
});

/**
 * Regression coverage for PXX1-264.
 *
 * Stories in TanStack Start apps fail to build because `@tanstack/start-server-core`
 * imports `#tanstack-start-entry`, a subpath-imports specifier only declared by
 * `@tanstack/start-client-core`. The story renderer never registers the `tanstackStart()`
 * Vite plugin that normally intercepts it, so Vite falls through to Node resolution and
 * fails with: Missing "#tanstack-start-entry" specifier in "@tanstack/start-server-core" package
 *
 * These tests drive the same prerender path as `style-system get-ui-component` and stay
 * agnostic about which fix route resolves the specifier. App sources are read-only here.
 */
describe.skipIf(!hasTanStackAppFixtures)('ViteReactBundlerService TanStack Start story rendering', () => {
  afterEach(async () => {
    await ViteReactBundlerService.getInstance().cleanup();
    ViteReactBundlerService.resetInstance();
  });

  it.each(TANSTACK_START_STORIES)(
    'prerenders the $label story without unresolved TanStack Start subpath imports',
    async ({ appPath, componentPath }) => {
      const service = new ViteReactBundlerService({}, undefined, host);

      const outcome = await service
        .prerenderComponent({
          componentPath,
          storyName: DEFAULT_STORY,
          args: {},
          appPath,
          darkMode: false,
          cssFiles: [],
        })
        .catch((error: unknown) => (error instanceof Error ? error : new Error(String(error))));

      // Assert the specifier message first so a regression reads clearly in CI output
      if (outcome instanceof Error) {
        expect(outcome.message).not.toContain(MISSING_START_ENTRY_SPECIFIER);
      }
      expect(outcome).not.toBeInstanceOf(Error);

      const { htmlFilePath } = outcome as { htmlFilePath: string };
      expect((await fs.stat(htmlFilePath)).size).toBeGreaterThan(0);
    },
    TANSTACK_START_BUILD_TIMEOUT_MS,
  );
});

describe('ViteReactNativeBundlerService', () => {
  it.skipIf(!hasNativeToolchain)('includes the native Babel transform required for Unistyles styles', async () => {
    const service = new ViteReactNativeBundlerService({}, undefined, host) as unknown as NativePluginProvider;

    const plugins = await service.getAdditionalVitePlugins(process.cwd());

    expect(plugins.map((plugin) => plugin.name)).toContain(NATIVE_BABEL_TRANSFORM_PLUGIN);
  });

  it.skipIf(!hasNativeAppFixtures)(
    'remaps React Native imports for component files outside the preview app',
    async () => {
      const service = new ViteReactNativeBundlerService({}, undefined, host) as unknown as NativePluginProvider;
      const workspaceRoot = path.resolve(process.cwd(), '../../..');
      const appPath = path.join(workspaceRoot, 'apps/storybook-native-app');
      const componentPath = path.join(workspaceRoot, 'apps/boomlink-native-app/src/components/TestView.tsx');
      const plugin = (await service.getAdditionalVitePlugins(appPath)).find(
        ({ name }) => name === NATIVE_BABEL_TRANSFORM_PLUGIN,
      );
      const previousNodeEnvironment = process.env.NODE_ENV;
      process.env.NODE_ENV = 'development';

      try {
        const result = await plugin?.transform?.(
          "import { Pressable, View } from 'react-native'; export const TestView = () => <Pressable><View /></Pressable>;",
          componentPath,
        );

        expect(result?.code).toContain('react-native-unistyles/components/native/Pressable');
        expect(result?.code).toContain('react-native-unistyles/components/native/View');
      } finally {
        process.env.NODE_ENV = previousNodeEnvironment;
      }
    },
  );

  it.skipIf(!hasNativeToolchain)(
    'resolves Unistyles base and transformed component imports from one package instance',
    async () => {
      const service = new ViteReactNativeBundlerService({}, undefined, host) as unknown as NativePluginProvider;

      const aliases = (await service.getViteResolveConfig(process.cwd())).alias;
      const unistylesAlias = aliases.find(({ replacement }) =>
        replacement.endsWith('react-native-unistyles/lib/module/index.js'),
      );
      const unistylesComponentAlias = aliases.find(({ replacement }) =>
        replacement.includes('react-native-unistyles/lib/module/components/native/$1.js'),
      );

      expect(unistylesAlias?.find).toEqual(/^react-native-unistyles$/);
      expect(unistylesComponentAlias?.find).toEqual(/^react-native-unistyles\/components\/native\/(.+)$/);
    },
  );

  it('sizes native preview roots from the browser viewport', () => {
    const service = new ViteReactNativeBundlerService({}, undefined, host) as unknown as NativePluginProvider;

    const styles = service.generatePreviewStyles();

    expect(styles).toContain('width: 100%');
    expect(styles).toContain('min-height: 100vh');
    expect(styles).toContain('html.dark { color-scheme: dark; }');
    expect(styles).not.toContain('393px');
  });

  it('paints the native body with the active Po theme instead of the raw Canvas colour', () => {
    const service = new ViteReactNativeBundlerService({}, undefined, host) as unknown as NativePluginProvider;

    const styles = service.generatePreviewStyles();

    expect(styles).toContain('background: var(--colors-background, var(--po-bg, Canvas));');
    expect(styles).toContain('color: var(--colors-foreground, var(--po-text, CanvasText));');
  });

  it('paints the web body with the active Po theme so a dark theme fills the whole frame', () => {
    const styles = (
      new ViteReactBundlerService({}, undefined, host) as unknown as NativePluginProvider
    ).generatePreviewStyles();

    expect(styles).toContain(
      'background: var(--color-background-shade, var(--color-background, var(--po-bg, Canvas)));',
    );
    expect(styles).toContain('color: var(--color-foreground, var(--po-text, CanvasText));');
  });

  it('selects the requested theme before loading the story and provides safe area context', () => {
    const service = new ViteReactNativeBundlerService({}, undefined, host) as unknown as NativePluginProvider;
    const appPath = path.join(process.cwd(), 'apps/native-app');

    const entryFile = service.generateEntryFile({
      componentPath: path.join(appPath, 'src/Card.stories.tsx'),
      storyName: 'Playground',
      args: {},
      appPath,
      darkMode: true,
      wrapperCssPath: path.join(appPath, '.tmp/style-system/root/wrapper-Playground.css'),
      unistylesConfig: 'unistyles.ts',
    });

    expect(entryFile).toContain("UnistylesRuntime.setTheme('dark')");
    expect(entryFile).toContain('const Stories = await import(');
    expect(entryFile.indexOf("UnistylesRuntime.setTheme('dark')")).toBeLessThan(
      entryFile.indexOf('const Stories = await import('),
    );
    expect(entryFile).toContain('React.createElement(SafeAreaProvider');
  });

  it.skipIf(!hasNativeAppFixtures).each([
    { darkMode: false, themeName: 'light' },
    { darkMode: true, themeName: 'dark' },
  ])(
    'renders the external UsageMeter story with the requested $themeName theme',
    async ({ darkMode, themeName }) => {
      const service = new ViteReactNativeBundlerService({}, undefined, host) as unknown as NativePluginProvider;
      const screenshotDir = await fs.mkdtemp(path.join(os.tmpdir(), `${TEMP_PREFIX}${themeName}-`));
      const screenshotPath = path.join(screenshotDir, 'usage-meter.png');

      try {
        const { htmlFilePath } = await service.prerenderComponent({
          componentPath: USAGE_METER_STORY_PATH,
          storyName: PLAYGROUND_STORY,
          args: {},
          appPath: UNSENDBOX_NATIVE_APP_PATH,
          darkMode,
          cssFiles: [],
          unistylesConfig: UNSENDBOX_UNISTYLES_CONFIG,
        });

        const screenshot = await takeScreenshot({
          host,
          url: `file://${htmlFilePath}`,
          output: screenshotPath,
          ...NATIVE_VIEWPORT,
          darkMode,
          waitTime: 0,
        });

        expect(screenshot).toMatchObject({
          imagePath: screenshotPath,
          ...NATIVE_VIEWPORT,
        });
        expect((await fs.stat(screenshotPath)).size).toBeGreaterThan(0);
      } finally {
        await fs.rm(screenshotDir, { recursive: true, force: true });
      }
    },
    30_000,
  );
});
