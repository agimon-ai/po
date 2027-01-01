/**
 * ViteReactNativeBundlerService
 *
 * Extends ViteReactBundlerService with React Native → web aliases
 * so native-ui components can be rendered in a browser via Playwright.
 * Uses the app's own React Native Web and Unistyles web runtime.
 *
 * Shim paths resolve relative to this package; React, react-dom and
 * react-native-web are peers and always resolve from the app.
 */

import { requireStyleSystemModule, requireStyleSystemUrl, type StyleSystemHost } from '../host';
import type { AliasOptions, Plugin, UserConfig } from 'vite';
import { pathExists } from '../../utils/fsHelpers';
import { encodeBase64 } from '../../utils/portable';
import type { BuildOptions } from './types';
import { appPackageDir, appReactAliases, ViteReactBundlerService } from './ViteReactBundlerService';

const MODULE_FILE_URL = import.meta.url;
const REACT_NATIVE_PACKAGE = 'react-native';
const REACT_NATIVE_WEB_PACKAGE = 'react-native-web';
const REACT_NATIVE_UNISTYLES_PACKAGE = 'react-native-unistyles';
const REACT_NATIVE_UNISTYLES_BABEL_PLUGIN = 'react-native-unistyles/plugin';
const REACT_NATIVE_REANIMATED_BABEL_PLUGIN = 'react-native-reanimated/plugin';
const BABEL_CORE_PACKAGE = '@babel/core';
const BABEL_PLUGIN_SYNTAX_JSX = '@babel/plugin-syntax-jsx';
const BABEL_PLUGIN_SYNTAX_TYPESCRIPT = '@babel/plugin-syntax-typescript';
const EXPO_SYMBOLS_PACKAGE = 'expo-symbols';
const EXPO_VECTOR_ICONS_PREFIX = '@expo/vector-icons';
const STORYBOOK_REACT_NATIVE_PACKAGE = '@storybook/react-native';
const STORYBOOK_REACT_PACKAGE = '@storybook/react';
const SAFE_AREA_CONTEXT_PACKAGE = 'react-native-safe-area-context';
const APP_SOURCE_ALIAS = '@';
const APP_SOURCE_DIR = 'src';
const VITE_PLUGIN_ENFORCE_PRE = 'pre';
const VITE_REACT_NATIVE_BUNDLER_ID = 'vite-react-native';
const REACT_NATIVE_OPTIMIZE_DEPS_PLUGIN_NAME = 'vite-react-native-optimize-deps';
const EXPO_ICONS_REDIRECT_PLUGIN_NAME = 'vite-redirect-expo-vector-icons';
const NATIVE_BABEL_TRANSFORM_PLUGIN_NAME = 'vite-react-native-babel';
const EXPO_VECTOR_ICONS_VIRTUAL_MODULE_PREFIX = 'virtual:style-system-expo-vector-icons';
const EXPO_VECTOR_ICONS_RESOLVED_MODULE_PREFIX = `\0${EXPO_VECTOR_ICONS_VIRTUAL_MODULE_PREFIX}`;
const DEFAULT_ICON_FAMILY = 'MaterialIcons';
const JAVASCRIPT_EXTENSION = '.js';
const EXPO_VECTOR_ICONS_FALLBACK_CODEPOINT = 9633;
const EXPO_VECTOR_ICONS_SHIM_FILE = 'expo-vector-icons.ts';
const EXPO_SYMBOLS_SHIM_FILE = 'expo-symbols.ts';
const QUICK_BASE64_SHIM_FILE = 'react-native-quick-base64.ts';
const REQUIRED_REACT_NATIVE_SHIM_FILES = [EXPO_VECTOR_ICONS_SHIM_FILE, EXPO_SYMBOLS_SHIM_FILE] as const;
const PACKAGE_JSON_SUBPATH = 'package.json';
const REACT_NATIVE_UNISTYLES_WEB_INDEX = 'lib/module/index.js';
const REACT_NATIVE_UNISTYLES_NATIVE_COMPONENTS = 'lib/module/components/native';
const EXPO_VECTOR_ICONS_GLYPHMAP_DIR = 'build/vendor/react-native-vector-icons/glyphmaps';
const EXPO_VECTOR_ICONS_FONT_DIR = 'build/vendor/react-native-vector-icons/Fonts';
const GLYPHMAP_EXTENSION = '.json';
const FONT_EXTENSION = '.ttf';
// SDK 58 also compiles them to build/ts-declarations, still type-only.
const EXPO_MODULES_CORE_TYPE_DECLARATIONS = /expo-modules-core\/(?:src|build)\/ts-declarations\//u;
// TurboModule specs import TurboModuleRegistry, which react-native-web lacks. The web entry
// still reaches NativeSvgSoundModule through an Android-only lazy require in SvgTouchableMixin.
const REACT_NATIVE_SVG_TURBO_MODULE_SPECS =
  /react-native-svg\/(?:lib\/module|src)\/fabric\/NativeSvg\w+Module\.[jt]s$/u;
const NATIVE_ONLY_MODULE_PATTERNS = [EXPO_MODULES_CORE_TYPE_DECLARATIONS, REACT_NATIVE_SVG_TURBO_MODULE_SPECS] as const;
const EXPO_TYPE_DECLARATION_STUB_PLUGIN_NAME = 'vite-stub-expo-type-declarations';
const EMPTY_MODULE_CODE = 'export {};';
const SVG_COMPONENT_PLUGIN_NAME = 'vite-react-native-svg-component';
const SVG_EXTENSION = '.svg';
const SVG_DATA_URI_PREFIX = 'data:image/svg+xml;base64,';
const SVG_DEFAULT_SIZE = 24;
const VITE_QUERY_SEPARATOR = '?';
const REACT_NATIVE_VISUAL_RENDER_SHIMS_LABEL = 'React Native visual render shims directory';
const REACT_NATIVE_DEV_GLOBAL = '__DEV__';
const REACT_NATIVE_DEV_VALUE = 'false';
const REACT_NATIVE_GLOBAL = 'global';
const REACT_NATIVE_GLOBAL_VALUE = 'globalThis';
// Expo modules read process.env.EXPO_OS at runtime; the browser has no process global.
const EXPO_OS_DEFINE = 'process.env.EXPO_OS';
const EXPO_OS_WEB_VALUE = JSON.stringify('web');
const VITE_RESOLVE_EXTENSIONS = ['.web.tsx', '.web.ts', '.web.js', '.tsx', '.ts', '.js', '.jsx', '.json'] as const;
const BABEL_TRANSFORM_EXTENSION_PATTERN = /\.[cm]?[jt]sx?$/;
const REACT_NATIVE_MARKDOWN_DISPLAY_PATH_SEGMENT = 'react-native-markdown-display';
const VENDORED_BUNDLE_PATH_SEGMENT = '/dist/vendor/';
const WINDOWS_PATH_SEPARATOR_PATTERN = /\\/g;
const POSIX_PATH_SEPARATOR = '/';
const SHIMS_DIR_RELATIVE_CANDIDATES = ['../../shims', 'shims', '../shims', '../src/shims'] as const;

function moduleDir(host: StyleSystemHost): string {
  return host.path.dirname(requireStyleSystemUrl(host, 'ViteReactNativeBundlerService').fileURLToPath(MODULE_FILE_URL));
}

function shimsDirCandidates(host: StyleSystemHost): string[] {
  const dir = moduleDir(host);
  return SHIMS_DIR_RELATIVE_CANDIDATES.map((candidate) => host.path.resolve(dir, candidate));
}

type BabelPluginItem = string | [string, Record<string, unknown>];

interface BabelTransformModule {
  transformAsync(
    code: string,
    options: {
      filename: string;
      configFile: false;
      babelrc: false;
      plugins: BabelPluginItem[];
      sourceMaps: false;
    },
  ): Promise<{ code?: string | null } | null>;
}

async function resolveExistingDir(
  candidates: readonly string[],
  label: string,
  isValidDir: (candidate: string) => Promise<boolean>,
): Promise<string> {
  for (const candidate of candidates) {
    if (await isValidDir(candidate)) return candidate;
  }
  throw new Error(`Could not resolve ${label}. Tried: ${candidates.join(', ')}`);
}

function resolvePackageDirFrom(fromPath: string, packageName: string, host: StyleSystemHost): string {
  return appPackageDir(fromPath, packageName, host);
}

function resolvePackageSubpathFrom(fromPath: string, subpath: string, host: StyleSystemHost): string {
  const fromRequire = requireStyleSystemModule(host, 'ViteReactNativeBundlerService').createRequire(
    host.path.join(fromPath, PACKAGE_JSON_SUBPATH),
  );
  return fromRequire.resolve(subpath);
}

function toViteImportPath(filePath: string): string {
  return filePath.replace(WINDOWS_PATH_SEPARATOR_PATTERN, POSIX_PATH_SEPARATOR);
}

interface IconFamilyAssets {
  family: string;
  fontPath: string;
  glyphMapPath: string;
}

/**
 * Every icon family shipped by `@expo/vector-icons` that has both a glyph map and a
 * matching TrueType font. Metadata-only glyph maps (e.g. `FontAwesome5Free_meta.json`)
 * have no font and are skipped.
 */
async function resolveExpoVectorIconFamilies(appPath: string, host: StyleSystemHost): Promise<IconFamilyAssets[]> {
  const { fs, path } = host;
  const packageDir = path.dirname(
    resolvePackageSubpathFrom(appPath, `${EXPO_VECTOR_ICONS_PREFIX}/${PACKAGE_JSON_SUBPATH}`, host),
  );
  const glyphMapDir = path.join(packageDir, EXPO_VECTOR_ICONS_GLYPHMAP_DIR);
  const fontDir = path.join(packageDir, EXPO_VECTOR_ICONS_FONT_DIR);

  const families: IconFamilyAssets[] = [];
  for (const entry of await fs.readdir(glyphMapDir)) {
    if (!entry.endsWith(GLYPHMAP_EXTENSION)) continue;
    const family = entry.slice(0, -GLYPHMAP_EXTENSION.length);
    const fontPath = path.join(fontDir, `${family}${FONT_EXTENSION}`);
    if (!(await pathExists(fontPath, fs))) continue;
    families.push({
      family,
      fontPath: toViteImportPath(fontPath),
      glyphMapPath: toViteImportPath(path.join(glyphMapDir, entry)),
    });
  }
  return families;
}

function getExpoVectorIconsVirtualModuleId(source: string, families: ReadonlySet<string>): string | null {
  if (source === EXPO_VECTOR_ICONS_PREFIX) return `${EXPO_VECTOR_ICONS_RESOLVED_MODULE_PREFIX}/index`;
  if (!source.startsWith(`${EXPO_VECTOR_ICONS_PREFIX}/`)) return null;

  const iconFamilyWithExtension = source.slice(EXPO_VECTOR_ICONS_PREFIX.length + 1);
  const iconFamily = iconFamilyWithExtension.endsWith(JAVASCRIPT_EXTENSION)
    ? iconFamilyWithExtension.slice(0, -JAVASCRIPT_EXTENSION.length)
    : iconFamilyWithExtension;
  if (!families.has(iconFamily)) return null;
  return `${EXPO_VECTOR_ICONS_RESOLVED_MODULE_PREFIX}/${iconFamily}`;
}

/**
 * Expo ships pure type declarations as `.ts` files that use value-import syntax, and
 * react-native-svg ships native-only TurboModule specs. Neither runs on web, so the
 * bundler stubs them instead of failing on their missing exports.
 */
function createExpoTypeDeclarationStubPlugin(): Plugin {
  return {
    name: EXPO_TYPE_DECLARATION_STUB_PLUGIN_NAME,
    enforce: VITE_PLUGIN_ENFORCE_PRE,
    load(id: string) {
      const importPath = toViteImportPath(id);
      return NATIVE_ONLY_MODULE_PATTERNS.some((pattern) => pattern.test(importPath)) ? EMPTY_MODULE_CODE : null;
    },
  };
}

/**
 * Metro uses `react-native-svg-transformer` so `.svg` imports are React components.
 * Vite treats them as asset URLs, so the bundler wraps each SVG in an image
 * component that accepts the same width/height/style props.
 */
function createSvgComponentPlugin(host: StyleSystemHost): Plugin {
  return {
    name: SVG_COMPONENT_PLUGIN_NAME,
    enforce: VITE_PLUGIN_ENFORCE_PRE,
    async load(id: string) {
      const [filePath] = id.split(VITE_QUERY_SEPARATOR);
      if (!filePath?.endsWith(SVG_EXTENSION)) return null;

      let content: Uint8Array;
      try {
        content = await host.fs.readFile(filePath);
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
        throw error;
      }
      const dataUri = `${SVG_DATA_URI_PREFIX}${encodeBase64(content)}`;
      return `
        import React from 'react';

        const svgSource = '${dataUri}';

        function normalizeStyle(style) {
          if (Array.isArray(style)) return Object.assign({}, ...style.filter(Boolean));
          return style && typeof style === 'object' ? style : {};
        }

        function SvgAsset({ width = ${SVG_DEFAULT_SIZE}, height = ${SVG_DEFAULT_SIZE}, style, ...rest }) {
          return React.createElement('img', {
            src: svgSource,
            width,
            height,
            alt: '',
            style: { width, height, objectFit: 'contain', ...normalizeStyle(style) },
            'aria-hidden': 'true',
          });
        }

        export default SvgAsset;
        export { svgSource as ReactComponent };
      `;
    },
  };
}

function createNativeBabelTransformPlugin(appPath: string, host: StyleSystemHost): Plugin {
  const { path } = host;
  const nodeModulesPathSegment = `${path.sep}node_modules${path.sep}`;
  const unistylesBabelPlugin = resolvePackageSubpathFrom(appPath, REACT_NATIVE_UNISTYLES_BABEL_PLUGIN, host);
  const reanimatedBabelPlugin = resolvePackageSubpathFrom(appPath, REACT_NATIVE_REANIMATED_BABEL_PLUGIN, host);
  const reanimatedPluginRequire = requireStyleSystemModule(host, 'ViteReactNativeBundlerService').createRequire(
    reanimatedBabelPlugin,
  );
  const babel = reanimatedPluginRequire(BABEL_CORE_PACKAGE) as BabelTransformModule;
  const jsxSyntaxPlugin = reanimatedPluginRequire.resolve(BABEL_PLUGIN_SYNTAX_JSX);
  const typescriptSyntaxPlugin = reanimatedPluginRequire.resolve(BABEL_PLUGIN_SYNTAX_TYPESCRIPT);

  return {
    name: NATIVE_BABEL_TRANSFORM_PLUGIN_NAME,
    enforce: VITE_PLUGIN_ENFORCE_PRE,
    async transform(code: string, id: string) {
      // Excluded dependencies still receive Vite's cache-busting query.
      id = id.split(VITE_QUERY_SEPARATOR)[0] ?? id;
      const isFlowModule = toViteImportPath(id).includes('/@react-native-segmented-control/segmented-control/');
      const isSupportedNodeModule = isFlowModule || id.includes(REACT_NATIVE_MARKDOWN_DISPLAY_PATH_SEGMENT);
      if (
        (id.includes(nodeModulesPathSegment) && !isSupportedNodeModule) ||
        // Prebuilt third-party bundles a workspace package ships; minified ESM misparses as TSX.
        toViteImportPath(id).includes(VENDORED_BUNDLE_PATH_SEGMENT) ||
        !BABEL_TRANSFORM_EXTENSION_PATTERN.test(id)
      ) {
        return null;
      }

      let syntaxPlugins: BabelPluginItem[] = [[typescriptSyntaxPlugin, { isTSX: true, allExtensions: true }]];
      if (isFlowModule) {
        const expoPresetRequire = requireStyleSystemModule(host, 'ViteReactNativeBundlerService').createRequire(
          resolvePackageSubpathFrom(appPath, 'babel-preset-expo', host),
        );
        // Vite's React plugin skips node_modules, so strip Flow and compile its JSX here.
        syntaxPlugins = [
          expoPresetRequire.resolve('@babel/plugin-transform-flow-strip-types'),
          expoPresetRequire.resolve('@babel/plugin-transform-react-jsx'),
        ];
      }
      const result = await babel.transformAsync(code, {
        filename: id,
        configFile: false,
        babelrc: false,
        plugins: [
          jsxSyntaxPlugin,
          ...syntaxPlugins,
          [
            unistylesBabelPlugin,
            {
              root: appPath,
              autoProcessPaths: [path.dirname(id)],
              autoProcessImports: [REACT_NATIVE_PACKAGE],
            },
          ],
          reanimatedBabelPlugin,
        ],
        sourceMaps: false,
      });

      if (!result?.code) return null;
      return { code: result.code, map: null };
    },
  };
}

async function createExpoVectorIconsVirtualModule(appPath: string, host: StyleSystemHost): Promise<Plugin> {
  const iconFamilies = await resolveExpoVectorIconFamilies(appPath, host);
  const iconFamilyNames = new Set(iconFamilies.map(({ family }) => family));
  const assetImports = iconFamilies
    .map(
      ({ family, fontPath, glyphMapPath }) =>
        `import ${family}FontUrl from '${fontPath}?url';\n        import ${family}GlyphMap from '${glyphMapPath}';`,
    )
    .join('\n        ');

  return {
    name: EXPO_ICONS_REDIRECT_PLUGIN_NAME,
    enforce: VITE_PLUGIN_ENFORCE_PRE,
    resolveId(source: string) {
      return getExpoVectorIconsVirtualModuleId(source, iconFamilyNames);
    },
    load(id: string) {
      if (!id.startsWith(EXPO_VECTOR_ICONS_RESOLVED_MODULE_PREFIX)) return null;

      const requestedFamily = id.slice(EXPO_VECTOR_ICONS_RESOLVED_MODULE_PREFIX.length + 1);
      const defaultFamily = iconFamilyNames.has(requestedFamily) ? requestedFamily : DEFAULT_ICON_FAMILY;
      const familyExports = iconFamilies
        .map(
          ({ family }) =>
            `export const ${family} = /* @__PURE__ */ createIconComponent('${family}', ${family}FontUrl, ${family}GlyphMap);`,
        )
        .join('\n        ');

      return `
        // @ts-check
        import React from 'react';
        ${assetImports}

        const loadedFonts = new Set();

        /**
         * @param {unknown} style
         * @returns {Record<string, unknown>}
         */
        function normalizeStyle(style) {
          if (Array.isArray(style)) return Object.assign({}, ...style.filter(Boolean));
          return style && typeof style === 'object' ? style : {};
        }

        /**
         * @param {string} fontFamily
         * @param {string} fontUrl
         */
        function ensureFontFace(fontFamily, fontUrl) {
          if (loadedFonts.has(fontFamily) || typeof document === 'undefined') return;
          const style = document.createElement('style');
          style.textContent = '@font-face { font-family: "' + fontFamily + '"; src: url("' + fontUrl + '") format("truetype"); font-weight: normal; font-style: normal; font-display: block; }';
          document.head.appendChild(style);
          loadedFonts.add(fontFamily);
        }

        /**
         * @param {string} fontFamily
         * @param {string} fontUrl
         * @param {Record<string, number>} glyphMap
         */
        function createIconComponent(fontFamily, fontUrl, glyphMap) {
          /**
           * @param {{ name: string; size?: number; color?: string; style?: unknown }} props
           */
          function Icon({ name, size = 24, color = '#000', style }) {
            ensureFontFace(fontFamily, fontUrl);
            const glyph = glyphMap[name];
            return React.createElement('span', {
              style: {
                fontSize: size,
                color,
                fontFamily,
                fontWeight: 'normal',
                fontStyle: 'normal',
                lineHeight: 1,
                letterSpacing: 'normal',
                textTransform: 'none',
                display: 'inline-block',
                width: size,
                height: size,
                overflow: 'hidden',
                textAlign: 'center',
                whiteSpace: 'nowrap',
                verticalAlign: 'middle',
                WebkitFontSmoothing: 'antialiased',
                ...normalizeStyle(style),
              },
              children: String.fromCodePoint(typeof glyph === 'number' ? glyph : ${EXPO_VECTOR_ICONS_FALLBACK_CODEPOINT}),
              'aria-hidden': 'true',
            });
          }
          Icon.glyphMap = glyphMap;
          return Icon;
        }

        ${familyExports}
        const SelectedIcon = ${defaultFamily};
        export { SelectedIcon as default };
      `;
    },
  };
}

function resolveShimsDir(host: StyleSystemHost): Promise<string> {
  return resolveExistingDir(shimsDirCandidates(host), REACT_NATIVE_VISUAL_RENDER_SHIMS_LABEL, (candidate) =>
    hasRequiredReactNativeShims(candidate, host),
  );
}

async function hasRequiredReactNativeShims(candidate: string, host: StyleSystemHost): Promise<boolean> {
  const present = await Promise.all(
    REQUIRED_REACT_NATIVE_SHIM_FILES.map((shimFile) => pathExists(host.path.join(candidate, shimFile), host.fs)),
  );
  return present.every(Boolean);
}

export class ViteReactNativeBundlerService extends ViteReactBundlerService {
  private static nativeInstance: ViteReactNativeBundlerService | null = null;

  static override getInstance(): ViteReactNativeBundlerService {
    if (!ViteReactNativeBundlerService.nativeInstance) {
      ViteReactNativeBundlerService.nativeInstance = new ViteReactNativeBundlerService();
    }
    return ViteReactNativeBundlerService.nativeInstance;
  }

  override getBundlerId(): string {
    return VITE_REACT_NATIVE_BUNDLER_ID;
  }

  protected override async getAdditionalVitePlugins(appPath?: string): Promise<Plugin[]> {
    const { default: react } = await import('@vitejs/plugin-react');
    const reactNativeOptimizeDeps: Plugin = {
      name: REACT_NATIVE_OPTIMIZE_DEPS_PLUGIN_NAME,
      config: (config) => ({
        optimizeDeps: {
          // The optimizer does not read resolve.extensions. Reuse them so pre-bundled deps
          // pick .web.* files too (e.g. reanimated's findHostInstance.web.js). Expo packages
          // such as expo-image-picker ship TypeScript entries; without moduleTypes the
          // optimizer parses them as JSX, fails, and leaves every dep at 504.
          rolldownOptions: {
            resolve: { extensions: config.resolve?.extensions },
            moduleTypes: { '.ts': 'ts', '.tsx': 'tsx' },
            // The optimizer skips Vite plugins, so pre-bundled react-native-svg needs the stub too.
            plugins: [createExpoTypeDeclarationStubPlugin()],
          },
          // These need the normal pipeline's Flow transform and .web.* resolution.
          exclude: [
            '@react-native-segmented-control/segmented-control',
            SAFE_AREA_CONTEXT_PACKAGE,
            // expo-modules-core ships TypeScript source the optimizer cannot bundle (type-only
            // imports without `type`). A failed re-optimize leaves every new dep at 504.
            'expo-haptics',
            'expo-modules-core',
            'react-native-gesture-handler',
            // Ships JSX in .js files, which fails the optimizer when a pre-bundled UI library
            // imports it. Kept external, its imports reach the icon redirect plugin instead.
            EXPO_VECTOR_ICONS_PREFIX,
          ],
          // Expo's winter entry mixes ESM imports with a CommonJS require. It is reached through
          // excluded expo-modules-core, and through bare `expo` imported by excluded expo-haptics,
          // which the optimizer never discovers on its own, so explicitly prebundle both.
          include: ['react-native-gesture-handler > invariant', 'expo', 'expo/build/winter/runtime'],
        },
      }),
    };

    const host = this.requireHost();
    return [
      reactNativeOptimizeDeps,
      createExpoTypeDeclarationStubPlugin(),
      createSvgComponentPlugin(host),
      ...(appPath ? [await createExpoVectorIconsVirtualModule(appPath, host)] : []),
      ...(appPath ? [createNativeBabelTransformPlugin(appPath, host)] : []),
      ...(react() as Plugin[]),
    ];
  }

  protected override generateFrameworkSetupImports(options: BuildOptions): string {
    const { path } = this.requireHost();
    const { appPath, darkMode, unistylesConfig } = options;
    const unistylesSetup = unistylesConfig
      ? `import '${toViteImportPath(path.join(appPath, unistylesConfig))}';
import { UnistylesRuntime } from '${REACT_NATIVE_UNISTYLES_PACKAGE}';

UnistylesRuntime.setAdaptiveThemes(false);
UnistylesRuntime.setTheme('${darkMode ? 'dark' : 'light'}');`
      : '';
    return `${unistylesSetup}
import { SafeAreaProvider } from '${SAFE_AREA_CONTEXT_PACKAGE}';

const styleSystemSafeAreaMetrics = {
  frame: { x: 0, y: 0, width: 393, height: 852 },
  insets: { top: 0, right: 0, bottom: 0, left: 0 },
};`;
  }

  protected override generateStoryImport(componentPath: string): string {
    return `const Stories = await import('${componentPath}');`;
  }

  protected override wrapFrameworkElement(elementExpression: string): string {
    return `React.createElement(SafeAreaProvider, { initialMetrics: styleSystemSafeAreaMetrics }, ${elementExpression})`;
  }

  protected override getViteEsbuildConfig(): undefined {
    return undefined;
  }

  protected override getViteOxcConfig(): false {
    return false;
  }

  protected override getViteDefineConfig(): UserConfig['define'] {
    return {
      [REACT_NATIVE_DEV_GLOBAL]: REACT_NATIVE_DEV_VALUE,
      [REACT_NATIVE_GLOBAL]: REACT_NATIVE_GLOBAL_VALUE,
      [EXPO_OS_DEFINE]: EXPO_OS_WEB_VALUE,
    };
  }

  protected override generatePreviewStyles(): string {
    return `html { color-scheme: light; }
    html.dark { color-scheme: dark; }
    body {
      margin: 0;
      padding: 0;
      background: var(--colors-background, var(--po-bg, Canvas));
      color: var(--colors-foreground, var(--po-text, CanvasText));
    }
    #root {
      display: block;
      width: 100%;
      min-height: 100vh;
      overflow: hidden;
    }
    #root > * {
      min-height: 100vh;
    }`;
  }

  protected override async getViteResolveConfig(appPath: string): Promise<{
    alias: AliasOptions;
    extensions?: string[];
  }> {
    const host = this.requireHost();
    const { path } = host;
    const shimsDir = await resolveShimsDir(host);
    const reactNativeUnistylesDir = resolvePackageDirFrom(appPath, REACT_NATIVE_UNISTYLES_PACKAGE, host);
    const reactNativeUnistylesEntry = path.join(reactNativeUnistylesDir, REACT_NATIVE_UNISTYLES_WEB_INDEX);
    const reactNativeWebDir = resolvePackageDirFrom(appPath, REACT_NATIVE_WEB_PACKAGE, host);
    return {
      extensions: [...VITE_RESOLVE_EXTENSIONS],
      alias: [
        ...appReactAliases(appPath, host),
        { find: APP_SOURCE_ALIAS, replacement: path.join(appPath, APP_SOURCE_DIR) },
        { find: /^react-native$/, replacement: reactNativeWebDir },
        {
          find: /^react-native-unistyles\/components\/native\/(.+)$/,
          replacement: path.join(reactNativeUnistylesDir, REACT_NATIVE_UNISTYLES_NATIVE_COMPONENTS, '$1.js'),
        },
        { find: new RegExp(`^${REACT_NATIVE_UNISTYLES_PACKAGE}$`), replacement: reactNativeUnistylesEntry },
        { find: EXPO_SYMBOLS_PACKAGE, replacement: path.join(shimsDir, EXPO_SYMBOLS_SHIM_FILE) },
        { find: /^react-native-quick-base64$/, replacement: path.join(shimsDir, QUICK_BASE64_SHIM_FILE) },
        { find: STORYBOOK_REACT_NATIVE_PACKAGE, replacement: STORYBOOK_REACT_PACKAGE },
      ],
    };
  }
}
