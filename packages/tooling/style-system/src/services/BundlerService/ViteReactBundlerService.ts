/**
 * ViteReactBundlerService
 *
 * DESIGN PATTERNS:
 * - Concrete implementation of BaseBundlerService
 * - Singleton pattern for dev server management
 * - Programmatic Vite build for React component SSR
 *
 * CODING STANDARDS:
 * - Use async/await for asynchronous operations
 * - Throw descriptive errors for error cases
 * - Keep methods focused and well-named
 * - Document complex logic with comments
 *
 * AVOID:
 * - Mixing concerns (keep focused on Vite + React)
 * - Direct tool implementation (services should be tool-agnostic)
 */

import {
  requireStyleSystemHost,
  requireStyleSystemModule,
  type StyleSystemHost,
  type StyleSystemPathService,
} from '../host';
import { isContained } from '../../utils/fsHelpers';
import { utf8ByteLength } from '../../utils/portable';
import { log } from '../../utils/log';
import { TemplatesManagerService } from '../../utils/TemplatesManagerService';
import type { Alias, AliasOptions, Connect, Plugin, UserConfig, ViteDevServer } from 'vite';
import { BaseBundlerService } from './BaseBundlerService';
import type {
  BuildOptions,
  BundlerServiceConfig,
  DevServerResult,
  PrerenderResult,
  RenderOptions,
  ServeComponentResult,
} from './types';
import { createVirtualFilesPlugin, flattenCss, VirtualFileStore } from './virtualFiles';

/**
 * Maximum age for story configs in milliseconds (5 minutes).
 * Configs older than this are cleaned up to prevent memory leaks.
 */
const STORY_CONFIG_MAX_AGE_MS = 5 * 60 * 1000;

/**
 * Maximum number of story configs to keep in memory.
 * Oldest configs are removed when this limit is exceeded.
 */
const STORY_CONFIG_MAX_COUNT = 100;

/**
 * Maximum size for serialized args in bytes (1MB).
 * Prevents memory issues with extremely large payloads.
 */
const MAX_ARGS_SIZE_BYTES = 1024 * 1024;

/**
 * Valid pattern for story names.
 * Allows alphanumeric characters, underscores, hyphens, and spaces.
 */
const VALID_STORY_NAME_PATTERN = /^[a-zA-Z0-9_\- ]+$/;

/**
 * Valid pattern for component paths.
 * Must end with .stories.tsx, .stories.ts, .stories.jsx, or .stories.js
 */
const VALID_COMPONENT_PATH_PATTERN = /\.stories\.(tsx?|jsx?)$/;
const UTF8_ENCODING = 'utf-8';
const TMP_DIR_NAME = '.tmp';
const STYLE_SYSTEM_TMP_DIR = 'style-system';
// Vite's root for every run: always empty, so Vite's dependency scan and Tailwind's source scan
// never read past renders. It is stable because Vite's dependency cache hash includes the root.
const VITE_ROOT_DIR = 'root';
const SCOPE_DIR_PREFIX = 'scope-';
const WRAPPER_CSS_FILE_PREFIX = 'wrapper-';
const CSS_FILE_EXTENSION = '.css';
const VIRTUAL_STORY_ENTRY_MODULE = 'virtual:story-entry';
const VIRTUAL_STORY_ENTRY_SCRIPT_PREFIX = `@${VIRTUAL_STORY_ENTRY_MODULE}?id=`;
const PREVIEW_ROUTE_PREFIX = '/preview/';
const PREVIEW_ROUTE_PATTERN = /^\/preview\/([^/?]+)/;
const LOCALHOST_URL_PREFIX = 'http://localhost:';
const VITE_BUNDLER_ID = 'vite';
const REACT_FRAMEWORK_ID = 'react';
const BUILD_HTML_FILE_PREFIX = 'index-';
const BUILD_OUTPUT_DIR_PREFIX = 'out-';
const HTML_FILE_EXTENSION = '.html';
const JSON_INDENT_SPACES = 2;
const HTTP_STATUS_OK = 200;
const CONTENT_TYPE_HEADER = 'Content-Type';
const TEXT_HTML_CONTENT_TYPE = 'text/html';
const RANDOM_ID_RADIX = 36;
const RANDOM_ID_SLICE_START = 2;
const PACKAGE_IMPORT_PREFIX = '@';
const TAILWIND_IMPORT_PREFIX = 'tailwindcss/';
const WORKSPACE_PACKAGE_DIR_PREFIX = 'packages/';
const WORKSPACE_APP_DIR_PREFIX = 'apps/';
const APP_SOURCE_DIR = 'src';
const APP_SOURCE_ALIAS_PATTERN = /^@\//;
const WEB_THEME_PACKAGE_PATTERN = /^@agimonai\/frontend-web-theme$/;
const DEFAULT_CSS_ENTRYPOINTS: readonly string[] = [
  'src/assets/main.css',
  'src/assets/index.css',
  'src/assets/global.css',
  'src/styles/main.css',
  'src/styles/globals.css',
  'src/styles/tailwind.css',
];
const STORY_ID_BUILD_PREFIX = 'build-';
const ROOT_ELEMENT_ID = 'root';
const STORY_ENTRY_PLUGIN_NAME = 'vite-plugin-story-entry';
const TANSTACK_START_STUB_PLUGIN_NAME = 'vite-plugin-tanstack-start-stub';
const TANSTACK_START_STUB_ID_PREFIX = '\0tanstack-start-stub:';
/**
 * Browser-safe AsyncLocalStorage replacement for `node:async_hooks`.
 *
 * `@tanstack/start-storage-context` constructs an `AsyncLocalStorage` at module scope, so once a
 * story's graph reaches TanStack Start's server modules the browser bundle throws
 * `Module "node:async_hooks" has been externalized for browser compatibility`. Story rendering only
 * exercises client render paths, so a synchronous stand-in is sufficient: no real request context
 * is ever stored or read.
 */
const ASYNC_LOCAL_STORAGE_BROWSER_STUB = `export class AsyncLocalStorage {
  constructor() {
    this.store = undefined;
  }
  getStore() {
    return this.store;
  }
  run(store, callback, ...args) {
    const previous = this.store;
    this.store = store;
    try {
      return callback(...args);
    } finally {
      this.store = previous;
    }
  }
  exit(callback, ...args) {
    return this.run(undefined, callback, ...args);
  }
  enterWith(store) {
    this.store = store;
  }
  disable() {
    this.store = undefined;
  }
}
`;
const VITE_PLUGIN_ENFORCE_PRE = 'pre';
const VITE_ROOT_BASE = '/';
const VITE_RELATIVE_BASE = './';
const VITE_PREVIEW_MODE = 'development';
// Vite's default logger writes its banner and build summary to stdout.
// The CLI reserves stdout for its JSON result, so Vite must stay silent on this stream.
const VITE_LOG_LEVEL = 'silent';
const JSX_RUNTIME_AUTOMATIC = 'automatic';
const SUPPORTED_CSS_EXTENSIONS: readonly string[] = ['.css', '.scss', '.sass', '.less', '.pcss', '.postcss'] as const;
const SUPPORTED_CSS_EXTENSIONS_LABEL = SUPPORTED_CSS_EXTENSIONS.join(', ');

/**
 * Validates a story name to prevent code injection.
 * @param storyName - The story name to validate
 * @throws Error if the story name contains invalid characters
 */
function validateStoryName(storyName: string): void {
  if (!storyName || typeof storyName !== 'string') {
    throw new Error('Story name is required and must be a string');
  }
  if (!VALID_STORY_NAME_PATTERN.test(storyName)) {
    throw new Error(
      `Story name "${storyName}" contains invalid characters. Only alphanumeric characters, underscores, hyphens, and spaces are allowed.`,
    );
  }
}

/**
 * Validates a component path to prevent code injection.
 * @param componentPath - The component path to validate
 * @throws Error if the component path is invalid
 */
function validateComponentPath(componentPath: string): void {
  if (!componentPath || typeof componentPath !== 'string') {
    throw new Error('Component path is required and must be a string');
  }
  if (!VALID_COMPONENT_PATH_PATTERN.test(componentPath)) {
    throw new Error(
      `Component path "${componentPath}" must be a valid Storybook story file (*.stories.tsx, *.stories.ts, *.stories.jsx, or *.stories.js)`,
    );
  }
  // Prevent path traversal attacks
  if (componentPath.includes('..')) {
    throw new Error('Component path must not contain path traversal sequences (..)');
  }
}

/**
 * Validates args object size to prevent memory issues.
 * @param args - The args object to validate
 * @throws Error if args exceed size limit
 */
function validateArgsSize(args: Record<string, unknown>): void {
  const serialized = JSON.stringify(args);
  const sizeBytes = utf8ByteLength(serialized);
  if (sizeBytes > MAX_ARGS_SIZE_BYTES) {
    throw new Error(`Args payload too large: ${sizeBytes} bytes exceeds maximum of ${MAX_ARGS_SIZE_BYTES} bytes (1MB)`);
  }
}

/**
 * Validates CSS file paths to prevent path traversal attacks.
 * @param cssFiles - Array of CSS file paths to validate
 * @param workspaceRoot - The workspace root directory
 * @throws Error if any path is invalid or escapes workspace
 */
function validateCssFiles(cssFiles: string[], workspaceRoot: string, path: StyleSystemPathService): void {
  for (const cssFile of cssFiles) {
    if (typeof cssFile !== 'string') {
      throw new Error('CSS file path must be a string');
    }
    // Check for path traversal sequences
    if (cssFile.includes('..')) {
      throw new Error(`CSS file path "${cssFile}" must not contain path traversal sequences (..)`);
    }
    // Check for absolute paths that escape workspace
    if (path.isAbsolute(cssFile) && !isContained(workspaceRoot, path.normalize(cssFile), path)) {
      throw new Error(`CSS file path "${cssFile}" must be within workspace boundaries`);
    }
    // Validate file extension
    const ext = path.extname(cssFile).toLowerCase();
    if (!SUPPORTED_CSS_EXTENSIONS.includes(ext)) {
      throw new Error(`CSS file "${cssFile}" must have a valid CSS extension (${SUPPORTED_CSS_EXTENSIONS_LABEL})`);
    }
  }
}

/**
 * Helper to create a Vite plugin that serves story entry files from memory.
 */
function createStoryEntryPlugin(
  getStoryConfig: (id: string) => BuildOptions | undefined,
  generateCode: (opts: BuildOptions) => string,
): Plugin {
  // Virtual module pattern for serving story entry files from memory
  // The /@virtual:story-entry?id=xxx pattern is used in HTML script src
  return {
    name: STORY_ENTRY_PLUGIN_NAME,
    enforce: VITE_PLUGIN_ENFORCE_PRE, // Run before Vite's built-in plugins (especially vite:build-html)
    resolveId(id: string): string | undefined {
      // Match virtual module requests (with or without leading /)
      if (id.includes(VIRTUAL_STORY_ENTRY_MODULE)) {
        log.debug(`[vite-plugin-story-entry] resolveId: ${id}`);
        return `\0${id.replace(/^\//, '')}`; // Remove leading / if present
      }
      return undefined;
    },
    load(id: string): string | undefined {
      if (id.includes(VIRTUAL_STORY_ENTRY_MODULE)) {
        log.debug(`[vite-plugin-story-entry] load: ${id}`);
        // Extract story ID from the virtual module id
        const idMatch = id.match(/id=([^&]+)/);
        const storyId = idMatch?.[1];

        if (storyId) {
          const config = getStoryConfig(storyId);
          if (config) {
            return generateCode(config);
          }
        }
        throw new Error(`[Vite] Story config not found for id: ${storyId}`);
      }
      return undefined;
    },
  };
}

/** Where a package the app depends on is installed, resolved from the app rather than from this tool. */
export function appPackageDir(appPath: string, packageName: string, host?: StyleSystemHost): string {
  const resolvedHost = requireStyleSystemHost(host, 'appPackageDir');
  const moduleService = requireStyleSystemModule(resolvedHost, 'appPackageDir');
  return resolvedHost.path.dirname(
    moduleService.createRequire(resolvedHost.path.join(appPath, 'package.json')).resolve(`${packageName}/package.json`),
  );
}

/**
 * React and react-dom are peers of this tool: every story bundle takes the app's own pair, so the
 * story, the generated entry and any workspace package it imports share one React that matches its
 * react-dom. A pair resolved from the tool fails in the browser with React error #527.
 */
export function appReactAliases(appPath: string, host?: StyleSystemHost): Alias[] {
  const resolvedHost = requireStyleSystemHost(host, 'appReactAliases');
  const { path } = resolvedHost;
  const reactDir = appPackageDir(appPath, 'react', resolvedHost);
  const reactDomDir = appPackageDir(appPath, 'react-dom', resolvedHost);
  return [
    { find: /^react$/, replacement: reactDir },
    { find: /^react\/(.*)$/, replacement: path.join(reactDir, '$1') },
    { find: /^react-dom$/, replacement: reactDomDir },
    { find: /^react-dom\/(.*)$/, replacement: path.join(reactDomDir, '$1') },
  ];
}
/**
 * Helper to create a Vite plugin that resolves the module specifiers TanStack Start's
 * `tanstackStart()` plugin normally provides to inert client-safe stubs, so stories in TanStack
 * Start apps build and render without that plugin.
 */
function createTanStackStartStubPlugin(): Plugin {
  /**
   * Stub modules that let TanStack Start apps' stories build and render in isolation.
   *
   * `@tanstack/start-server-core` imports `#tanstack-start-entry` / `#tanstack-router-entry`, but
   * only `@tanstack/start-client-core` declares them in its `package.json` `imports` map. Node and
   * Vite resolve `#` specifiers against the *importing* package's own map, so these fail with
   * `Missing "#tanstack-start-entry" specifier in "@tanstack/start-server-core"`. It also imports
   * the `tanstack-start-manifest:v` virtual module, which only the plugin provides. Real apps never
   * hit either problem because the `tanstackStart()` Vite plugin intercepts the specifiers first and
   * strips server-only code from the client bundle; the story renderer intentionally builds without
   * that plugin.
   *
   * Isolated story rendering never runs the SSR start handler or hydration, so these mirror the shape
   * of TanStack's own fake entries (`dist/esm/fake-entries/*`). Specifiers a package declares itself
   * (`#tanstack-start-server-fn-resolver`, `#tanstack-start-plugin-adapters`) resolve natively and are
   * deliberately not stubbed here.
   */
  const stubModules = new Map<string, string>([
    ['#tanstack-start-entry', 'export const startInstance = undefined;\n'],
    ['#tanstack-router-entry', 'export function getRouter() {}\n'],
    ['tanstack-start-manifest:v', 'export function tsrStartManifest() {\n  return { routes: {} };\n}\n'],
    ['node:async_hooks', ASYNC_LOCAL_STORAGE_BROWSER_STUB],
  ]);
  return {
    name: TANSTACK_START_STUB_PLUGIN_NAME,
    enforce: VITE_PLUGIN_ENFORCE_PRE, // Must run before vite:resolve attempts native subpath-imports resolution
    resolveId(id: string): string | undefined {
      return stubModules.has(id) ? `${TANSTACK_START_STUB_ID_PREFIX}${id}` : undefined;
    },
    load(id: string): string | undefined {
      if (!id.startsWith(TANSTACK_START_STUB_ID_PREFIX)) {
        return undefined;
      }
      const specifier = id.slice(TANSTACK_START_STUB_ID_PREFIX.length);
      const stub = stubModules.get(specifier);
      if (!stub) {
        throw new Error(`[Vite] No TanStack entry stub registered for specifier: ${specifier}`);
      }
      return stub;
    },
  };
}

function styleSystemTmpDir(appPath: string, path: StyleSystemPathService): string {
  return path.join(appPath, TMP_DIR_NAME, STYLE_SYSTEM_TMP_DIR);
}

function viteRootDir(appPath: string, path: StyleSystemPathService): string {
  return path.join(styleSystemTmpDir(appPath, path), VITE_ROOT_DIR);
}

function toImportPath(filePath: string): string {
  return filePath.replace(/\\/g, '/');
}
/**
 * ViteReactBundlerService provides Vite + React bundling for component rendering.
 *
 * This is the default implementation of BaseBundlerService that uses Vite
 * as the bundler and React as the framework for rendering components.
 *
 * @example
 * ```typescript
 * const service = ViteReactBundlerService.getInstance();
 * await service.startDevServer('apps/my-app');
 * const { url } = await service.serveComponent({
 *   componentPath: '/path/to/Button.stories.tsx',
 *   storyName: 'Primary',
 *   appPath: 'apps/my-app'
 * });
 * ```
 */
export class ViteReactBundlerService extends BaseBundlerService {
  private static instance: ViteReactBundlerService | null = null;

  private server: ViteDevServer | null = null;
  private monorepoRoot: Promise<string> | undefined;
  private serverUrl: string | null = null;
  private serverPort: number | null = null;
  private currentAppPath: string | null = null;
  private storyConfigs = new Map<string, BuildOptions>();
  /** Timestamps for when each story config was created, used for cleanup */
  private storyConfigTimestamps = new Map<string, number>();
  /** Promise that resolves when server startup completes, prevents race conditions */
  private serverStartPromise: Promise<DevServerResult> | null = null;
  /** Virtual files of the running dev server */
  private devStore: VirtualFileStore | null = null;

  /**
   * Creates a new ViteReactBundlerService instance.
   * Use getInstance() for singleton access.
   * @param config - Service configuration options
   */
  constructor(
    config: BundlerServiceConfig = {},
    private readonly workspaceRoot?: string,
    private readonly host?: StyleSystemHost,
  ) {
    super(config);
    this.monorepoRoot = workspaceRoot !== undefined ? Promise.resolve(workspaceRoot) : undefined;
  }

  protected requireHost(): StyleSystemHost {
    return requireStyleSystemHost(this.host, this.constructor.name);
  }

  /**
   * Get the singleton instance of ViteReactBundlerService.
   * Singleton pattern ensures only one dev server runs at a time,
   * preventing port conflicts and resource duplication.
   * @returns The singleton ViteReactBundlerService instance
   */
  static getInstance(): ViteReactBundlerService {
    // Create instance only if it doesn't exist (lazy initialization)
    if (!ViteReactBundlerService.instance) {
      ViteReactBundlerService.instance = new ViteReactBundlerService();
    }
    return ViteReactBundlerService.instance;
  }

  /**
   * Reset the singleton instance.
   * This is primarily used in testing to ensure a fresh instance.
   * @example
   * ```typescript
   * afterEach(() => {
   *   ViteReactBundlerService.resetInstance();
   * });
   * ```
   */
  static resetInstance(): void {
    ViteReactBundlerService.instance = null;
  }

  /**
   * Get the bundler identifier.
   * @returns The bundler ID string ('vite')
   */
  getBundlerId(): string {
    return VITE_BUNDLER_ID;
  }

  /**
   * Get the framework identifier.
   * @returns The framework ID string ('react')
   */
  getFrameworkId(): string {
    return REACT_FRAMEWORK_ID;
  }

  /**
   * Get the current server URL.
   * @returns Server URL or null if not running
   */
  getServerUrl(): string | null {
    return this.serverUrl;
  }

  /**
   * Get the current server port.
   * @returns Server port or null if not running
   */
  getServerPort(): number | null {
    return this.serverPort;
  }

  /**
   * Check if the dev server is running.
   * @returns True if server is running
   */
  isServerRunning(): boolean {
    return this.server !== null && this.serverUrl !== null;
  }

  /**
   * Get the current app path being served.
   * @returns App path or null if not running
   */
  getCurrentAppPath(): string | null {
    return this.currentAppPath;
  }

  /**
   * Start a Vite dev server for hot reload and caching.
   * Handles concurrent calls by returning the same promise if server is already starting.
   * @param appPath - Absolute or relative path to the app directory
   * @returns Promise resolving to server URL and port
   * @throws Error if server fails to start
   */
  async startDevServer(appPath: string): Promise<DevServerResult> {
    const host = this.requireHost();
    const { path } = host;
    const monorepoRoot = await (this.monorepoRoot ??= TemplatesManagerService.getWorkspaceRoot(undefined, host));
    const resolvedAppPath = path.isAbsolute(appPath) ? appPath : path.join(monorepoRoot, appPath);

    // If server is already running for the same app, return existing info
    if (this.isServerRunning() && this.currentAppPath === resolvedAppPath) {
      log.debug(`[ViteReactBundlerService] Server already running for ${resolvedAppPath}`);
      return { url: this.serverUrl!, port: this.serverPort! };
    }

    // If server is currently starting, wait for it to complete (prevents race condition)
    if (this.serverStartPromise) {
      log.debug('[ViteReactBundlerService] Server start already in progress, waiting...');
      return this.serverStartPromise;
    }

    // Start the server and store the promise to prevent concurrent starts
    this.serverStartPromise = this.doStartDevServer(resolvedAppPath);

    try {
      return await this.serverStartPromise;
    } finally {
      // Clear the promise after completion (success or failure)
      this.serverStartPromise = null;
    }
  }

  /**
   * Internal method that performs the actual server startup.
   * @param resolvedAppPath - Resolved absolute path to the app directory
   * @returns Promise resolving to server URL and port
   */
  private async doStartDevServer(resolvedAppPath: string): Promise<DevServerResult> {
    const host = this.requireHost();
    const { fs, path } = host;
    const root = viteRootDir(resolvedAppPath, path);
    let createdServer: ViteDevServer | undefined;

    try {
      await fs.mkdir(root, { recursive: true });
      this.devStore = await VirtualFileStore.open(
        path.join(styleSystemTmpDir(resolvedAppPath, path), `${SCOPE_DIR_PREFIX}${globalThis.crypto.randomUUID()}`),
        host,
      );

      const { createServer } = await import('vite');
      const { default: tailwindcss } = await import('@tailwindcss/vite');

      this.server = await createServer({
        root,
        base: VITE_ROOT_BASE,
        mode: VITE_PREVIEW_MODE,
        envDir: resolvedAppPath,
        configFile: false,
        logLevel: VITE_LOG_LEVEL,
        plugins: [
          createVirtualFilesPlugin(this.devStore, root, host),
          tailwindcss(),
          createTanStackStartStubPlugin(),
          ...(await this.getAdditionalVitePlugins(resolvedAppPath)),
          {
            // configureServer runs before Vite's own middlewares; a middleware added after
            // createServer lands behind Vite's 404 handler and never sees /preview/ requests.
            name: 'style-system-preview-html',
            configureServer: (server) => {
              server.middlewares.use(async (req, res, next: Connect.NextFunction) => {
                const url = req.url || '/';
                // Match preview URLs like /preview/{storyId} - captures the storyId parameter
                const match = url.match(PREVIEW_ROUTE_PATTERN);

                if (match) {
                  const storyId = match[1];
                  const config = this.storyConfigs.get(storyId);

                  if (config) {
                    try {
                      const htmlTemplate = this.generateHtmlTemplate(
                        `${VIRTUAL_STORY_ENTRY_SCRIPT_PREFIX}${storyId}`,
                        config.darkMode,
                      );
                      // Transform HTML using Vite (injects client scripts, HMR, etc.)
                      const transformedHtml = await server.transformIndexHtml(url, htmlTemplate);

                      res.statusCode = HTTP_STATUS_OK;
                      res.setHeader(CONTENT_TYPE_HEADER, TEXT_HTML_CONTENT_TYPE);
                      res.end(transformedHtml);
                      return;
                    } catch (e) {
                      const err = e as Error;
                      log.error(`[ViteMiddleware] Error serving preview: ${err.message}`);
                      next(err);
                      return;
                    }
                  }
                }
                next();
              });
            },
          },
          createStoryEntryPlugin(
            (id) => this.storyConfigs.get(id),
            (opts) => this.generateEntryFile(opts),
          ),
        ],
        resolve: await this.getViteResolveConfig(resolvedAppPath),
        define: this.getViteDefineConfig(),
        esbuild: this.getViteEsbuildConfig(),
        oxc: this.getViteOxcConfig(),
        server: {
          strictPort: false,
          open: false,
        },
      });

      createdServer = this.server;
      await this.server.listen();

      // httpServer.address() returns AddressInfo object on success, string for pipe/socket, or null on error
      // We need the AddressInfo object to extract the port number
      const address = this.server.httpServer?.address();
      if (!address || typeof address === 'string') {
        throw new Error('Failed to start Vite dev server. Ensure no other process is using the port.');
      }

      const port = address.port;
      const url = `${LOCALHOST_URL_PREFIX}${port}`;
      this.serverUrl = url;
      this.serverPort = port;
      this.currentAppPath = resolvedAppPath;

      log.info(`[ViteReactBundlerService] Vite dev server started at ${url}`);

      return { url, port };
    } catch (error) {
      try {
        await createdServer?.close();
      } catch (closeError) {
        log.warn(`[ViteReactBundlerService] Failed to close server after startup failure: ${String(closeError)}`);
      }
      this.server = null;
      this.serverUrl = null;
      this.serverPort = null;
      this.currentAppPath = null;
      await this.disposeDevStore();
      const err = new Error(
        `Failed to start dev server for ${resolvedAppPath}: ${error instanceof Error ? error.message : String(error)}`,
      );
      err.cause = error;
      throw err;
    }
  }

  /**
   * Serve a component dynamically through the dev server.
   * @param options - Component rendering options
   * @returns Promise resolving to the component URL and HTML file path
   * @throws Error if dev server is not running or file operations fail
   */
  async serveComponent(options: RenderOptions): Promise<ServeComponentResult> {
    if (!this.isServerRunning()) {
      throw new Error('Dev server is not running. Start it first using startDevServer().');
    }

    const {
      componentPath,
      storyName,
      args = {},
      darkMode = false,
      appPath,
      cssFiles = [],
      rootComponent,
      unistylesConfig,
    } = options;

    // Validate inputs to prevent code injection, memory issues, and path traversal
    validateStoryName(storyName);
    validateComponentPath(componentPath);
    validateArgsSize(args);

    const host = this.requireHost();
    const { path } = host;
    const monorepoRoot = await (this.monorepoRoot ??= TemplatesManagerService.getWorkspaceRoot(undefined, host));
    const resolvedAppPath = path.isAbsolute(appPath) ? appPath : path.join(monorepoRoot, appPath);
    validateCssFiles(
      cssFiles,
      this.workspaceRoot ?? (await TemplatesManagerService.getWorkspaceRoot(resolvedAppPath, host)),
      path,
    );

    if (this.currentAppPath !== resolvedAppPath) {
      throw new Error(`Dev server is running for ${this.currentAppPath} but requested ${resolvedAppPath}.`);
    }

    const store = this.devStore;
    if (!store) {
      throw new Error('Dev server has no virtual file store. Start it first using startDevServer().');
    }

    try {
      // Clean up stale story configs to prevent memory leaks
      this.cleanupStaleStoryConfigs();

      const timestamp = Date.now();
      const storyId = `${timestamp}-${Math.random().toString(RANDOM_ID_RADIX).slice(RANDOM_ID_SLICE_START)}`;
      const config: BuildOptions = {
        componentPath,
        storyName,
        args,
        appPath: resolvedAppPath,
        darkMode,
        cssFiles,
        rootComponent,
        unistylesConfig,
        wrapperCssPath: path.join(
          viteRootDir(resolvedAppPath, path),
          `${WRAPPER_CSS_FILE_PREFIX}${storyId}${CSS_FILE_EXTENSION}`,
        ),
      };

      // Snapshot this render's sources; a module Vite already transformed must pick up the new content
      for (const changedFile of await this.snapshotRender(store, storyId, config)) {
        const moduleGraph = this.server?.environments.client.moduleGraph;
        for (const module of moduleGraph?.getModulesByFile(changedFile) ?? []) moduleGraph?.invalidateModule(module);
      }

      // Store config in memory with timestamp for cleanup
      this.storyConfigs.set(storyId, config);
      this.storyConfigTimestamps.set(storyId, timestamp);

      const url = `${this.serverUrl}${PREVIEW_ROUTE_PREFIX}${storyId}`;
      const htmlContent = this.generateHtmlTemplate(`${VIRTUAL_STORY_ENTRY_SCRIPT_PREFIX}${storyId}`, darkMode);

      log.debug(`[ViteReactBundlerService] Component served at: ${url}`);

      return {
        url,
        htmlContent,
      };
    } catch (error) {
      const err = new Error(
        `Failed to serve component ${storyName}: ${error instanceof Error ? error.message : String(error)}`,
      );
      err.cause = error;
      throw err;
    }
  }

  /**
   * Pre-render a component to a static HTML file.
   * @param options - Component rendering options
   * @returns Promise resolving to the HTML file path
   * @throws Error if build fails
   */
  async prerenderComponent(options: RenderOptions): Promise<PrerenderResult> {
    const {
      componentPath,
      storyName,
      args = {},
      darkMode = false,
      appPath,
      cssFiles = [],
      rootComponent,
      unistylesConfig,
    } = options;

    // Validate inputs to prevent code injection, memory issues, and path traversal
    validateStoryName(storyName);
    validateComponentPath(componentPath);
    validateArgsSize(args);

    const host = this.requireHost();
    const { path } = host;
    const monorepoRoot = await (this.monorepoRoot ??= TemplatesManagerService.getWorkspaceRoot(undefined, host));
    const resolvedAppPath = path.isAbsolute(appPath) ? appPath : path.join(monorepoRoot, appPath);
    validateCssFiles(
      cssFiles,
      this.workspaceRoot ?? (await TemplatesManagerService.getWorkspaceRoot(resolvedAppPath, host)),
      path,
    );

    try {
      const htmlFilePath = await this.buildComponent({
        componentPath,
        storyName,
        args,
        appPath: resolvedAppPath,
        darkMode,
        cssFiles,
        rootComponent,
        unistylesConfig,
      });

      return { htmlFilePath };
    } catch (error) {
      const err = new Error(
        `Failed to prerender component ${storyName}: ${error instanceof Error ? error.message : String(error)}`,
      );
      err.cause = error;
      throw err;
    }
  }

  /**
   * Get Vite resolve configuration for the given app path.
   * Subclasses can override to add platform-specific aliases (e.g., react-native-web).
   */
  protected async getViteResolveConfig(appPath: string): Promise<{
    alias: AliasOptions;
    extensions?: string[];
  }> {
    const host = this.requireHost();
    const { path } = host;
    const workspaceRoot = this.workspaceRoot ?? (await TemplatesManagerService.getWorkspaceRoot(appPath, host));
    const frontendPackagePath = (packageDir: string, sourcePath = 'index.ts') =>
      path.join(workspaceRoot, WORKSPACE_PACKAGE_DIR_PREFIX, 'frontend', packageDir, APP_SOURCE_DIR, sourcePath);

    return {
      alias: [
        ...appReactAliases(appPath, host),
        {
          find: APP_SOURCE_ALIAS_PATTERN,
          replacement: `${path.join(appPath, APP_SOURCE_DIR)}/`,
        },
        {
          find: WEB_THEME_PACKAGE_PATTERN,
          replacement: frontendPackagePath('web-theme', 'modules/tailwindMerge.ts'),
        },
        {
          find: /^@agimonai\/frontend-web-theme\/modules\/(.*)$/,
          replacement: `${path.join(
            workspaceRoot,
            WORKSPACE_PACKAGE_DIR_PREFIX,
            'frontend',
            'web-theme',
            APP_SOURCE_DIR,
            'modules',
          )}/$1`,
        },
      ],
    };
  }

  /**
   * Get Vite define replacements.
   * Subclasses can override to provide platform globals.
   */
  protected getViteDefineConfig(): UserConfig['define'] {
    return undefined;
  }

  /**
   * Generate preview HTML styles.
   * Subclasses can override for platform-specific layout constraints.
   */
  protected generatePreviewStyles(): string {
    // Po themes name their tokens --po-*; Canvas follows the requested color-scheme when none is set.
    return 'body { margin: 0; padding: 0; background: var(--color-background-shade, var(--color-background, var(--po-bg, Canvas))); color: var(--color-foreground, var(--po-text, CanvasText)); }\n    #root { display: inline-block; }';
  }

  /**
   * Get Vite esbuild configuration.
   * Subclasses can override to handle platform-specific JSX needs.
   */
  protected getViteEsbuildConfig(): UserConfig['esbuild'] {
    return {
      jsx: JSX_RUNTIME_AUTOMATIC,
      jsxImportSource: REACT_FRAMEWORK_ID,
    };
  }

  /**
   * Get Vite Oxc configuration.
   * Subclasses can override to disable Oxc for platform-specific parsing needs.
   */
  protected getViteOxcConfig(): UserConfig['oxc'] {
    return undefined;
  }

  /**
   * Get additional Vite plugins.
   * Subclasses can override to add platform-specific plugins (e.g., @vitejs/plugin-react).
   */
  protected getAdditionalVitePlugins(_appPath?: string): Plugin[] | Promise<Plugin[]> {
    return [];
  }

  /**
   * Clean up server resources and reset state.
   * Closes the Vite dev server if running.
   *
   * Note: Errors during server close are intentionally logged but not re-thrown.
   * This ensures cleanup always completes and state is reset, even if the server
   * is in an unexpected state. Callers should not depend on cleanup failure detection.
   */
  async cleanup(): Promise<void> {
    if (this.server) {
      log.debug('[ViteReactBundlerService] Closing Vite dev server...');
      try {
        await this.server.close();
      } catch (error) {
        // Intentionally suppressed - cleanup should always complete
        log.error(
          `[ViteReactBundlerService] Error closing server: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      this.server = null;
      this.serverUrl = null;
      this.serverPort = null;
      this.currentAppPath = null;
      this.serverStartPromise = null;
      // Clear story configs to free memory
      this.storyConfigs.clear();
      this.storyConfigTimestamps.clear();
      await this.disposeDevStore();
      log.info('[ViteReactBundlerService] Vite dev server closed');
    }
  }

  private async disposeDevStore(): Promise<void> {
    const store = this.devStore;
    this.devStore = null;
    await store
      ?.dispose()
      .catch((error: Error) => log.warn(`[ViteReactBundlerService] Failed to remove virtual files: ${error.message}`));
  }

  /**
   * Store the files one render reads: the wrapper CSS and snapshots of its declared sources.
   * Transitive imports, nested CSS imports and node_modules are still read from disk.
   * @returns Snapshotted source paths whose content changed
   */
  private async snapshotRender(store: VirtualFileStore, renderId: string, options: BuildOptions): Promise<string[]> {
    const { fs, path } = this.requireHost();
    const { appPath, componentPath, rootComponent, unistylesConfig } = options;
    const declaredSources = [
      componentPath,
      // An extensionless rootComponent is left to Vite's resolver
      ...[rootComponent, unistylesConfig]
        .filter((file): file is string => !!file && path.extname(file) !== '')
        .map((file) => path.join(appPath, file)),
    ];
    const changed: string[] = [];
    for (const filePath of declaredSources) {
      if (store.put(filePath, renderId, await fs.readFile(filePath, UTF8_ENCODING))) changed.push(filePath);
    }
    store.put(options.wrapperCssPath, renderId, await this.generateWrapperCss(appPath, options.cssFiles));
    return changed;
  }
  /**
   * Clean up stale story configs to prevent memory leaks.
   * Removes configs that are older than STORY_CONFIG_MAX_AGE_MS or
   * when the number of configs exceeds STORY_CONFIG_MAX_COUNT.
   */
  private cleanupStaleStoryConfigs(): void {
    const now = Date.now();
    const entriesToDelete: string[] = [];

    // Find configs that are too old
    for (const [storyId, timestamp] of this.storyConfigTimestamps) {
      if (now - timestamp > STORY_CONFIG_MAX_AGE_MS) {
        entriesToDelete.push(storyId);
      }
    }

    // Delete stale entries
    for (const storyId of entriesToDelete) {
      this.storyConfigs.delete(storyId);
      this.storyConfigTimestamps.delete(storyId);
      this.devStore?.evict(storyId);
    }

    if (entriesToDelete.length > 0) {
      log.debug(`[ViteReactBundlerService] Cleaned up ${entriesToDelete.length} stale story configs`);
    }

    // If still over limit, remove oldest entries
    if (this.storyConfigs.size > STORY_CONFIG_MAX_COUNT) {
      const sortedEntries = Array.from(this.storyConfigTimestamps.entries()).sort((a, b) => a[1] - b[1]); // Sort by timestamp ascending (oldest first)

      const toRemove = sortedEntries.slice(0, this.storyConfigs.size - STORY_CONFIG_MAX_COUNT);
      for (const [storyId] of toRemove) {
        this.storyConfigs.delete(storyId);
        this.storyConfigTimestamps.delete(storyId);
        this.devStore?.evict(storyId);
      }

      log.debug(`[ViteReactBundlerService] Removed ${toRemove.length} oldest story configs to stay under limit`);
    }
  }

  /**
   * Generate the wrapper CSS with @source directives for Tailwind v4.
   * Stylesheets inside the app are snapshotted into it, so a render does not see later edits or a
   * theme file removed mid-render; package and workspace stylesheets stay imports.
   * @param appPath - Absolute path to the app directory
   * @param cssFiles - Array of CSS file paths to import
   * @returns Generated CSS content with @source directive
   */
  private async generateWrapperCss(appPath: string, cssFiles: string[]): Promise<string> {
    const host = this.requireHost();
    const { fs, path } = host;
    const resolvedCssFiles = cssFiles.length > 0 ? cssFiles : await this.getDefaultCssFiles(appPath);
    const workspaceRoot = this.workspaceRoot ?? (await TemplatesManagerService.getWorkspaceRoot(appPath, host));

    const cssStatements = await Promise.all(
      resolvedCssFiles.map(async (cssFile) => {
        if (cssFile.startsWith(PACKAGE_IMPORT_PREFIX) || cssFile.startsWith(TAILWIND_IMPORT_PREFIX)) {
          return `@import '${cssFile}';`;
        }
        const filePath = path.isAbsolute(cssFile)
          ? cssFile
          : cssFile.startsWith(WORKSPACE_PACKAGE_DIR_PREFIX) || cssFile.startsWith(WORKSPACE_APP_DIR_PREFIX)
            ? path.join(workspaceRoot, cssFile)
            : path.join(appPath, cssFile);
        // Preprocessor sources must keep their own extension, so only plain CSS is inlined
        if (!isContained(appPath, filePath, path) || path.extname(filePath).toLowerCase() !== CSS_FILE_EXTENSION) {
          return `@import '${filePath}';`;
        }
        const css = await fs.readFile(filePath, UTF8_ENCODING);
        return `/* ${path.relative(appPath, filePath)} */\n${flattenCss(css, path.dirname(filePath), viteRootDir(appPath, path), host)}`;
      }),
    );
    const cssImportStatements = cssStatements.join('\n');

    const tailwindImport = resolvedCssFiles.length === 0 ? "@import 'tailwindcss';\n" : '';

    // Add @source directives to tell Tailwind v4 where to find component files.
    // This is necessary because the Vite root is empty and components are in app/package source folders.
    return `${tailwindImport}${cssImportStatements}

/* Tailwind v4 source configuration for component scanning */
@source "${path.join(workspaceRoot, WORKSPACE_APP_DIR_PREFIX)}";
@source "${path.join(workspaceRoot, WORKSPACE_PACKAGE_DIR_PREFIX, 'frontend')}";
@source "${path.join(appPath, APP_SOURCE_DIR)}";
`;
  }

  /**
   * Infer an app stylesheet when project.json does not define style-system.cssFiles.
   * Many Vite apps keep their Tailwind/theme entrypoint in src/assets/main.css.
   */
  private async getDefaultCssFiles(appPath: string): Promise<string[]> {
    const { fs, path } = this.requireHost();
    const discoveredFiles: string[] = [];

    for (const candidate of DEFAULT_CSS_ENTRYPOINTS) {
      const candidatePath = path.join(appPath, candidate);
      try {
        await fs.access(candidatePath);
        discoveredFiles.push(candidate);
      } catch {
        // Candidate does not exist for this app; continue checking common locations.
      }
    }

    return discoveredFiles;
  }

  /**
   * Generate the React entry file content for rendering a story.
   * @param options - Build options including component path and story name
   * @returns Generated TypeScript/JSX entry file content
   */
  private generateEntryFile(options: BuildOptions): string {
    const { path } = this.requireHost();
    const { componentPath, storyName, args, appPath, darkMode, rootComponent, wrapperCssPath } = options;
    const argsJson = JSON.stringify(args, null, JSON_INDENT_SPACES);

    // Use absolute path to wrapper CSS with @source directive for Tailwind v4
    // Virtual modules don't have a real location, so relative paths don't work
    const cssImports = `import '${toImportPath(wrapperCssPath)}';`;
    const frameworkSetupImports = this.generateFrameworkSetupImports(options);
    const storyImport = this.generateStoryImport(componentPath);

    // Import root component wrapper if specified (e.g., theme provider, layout wrapper)
    const rootComponentImport = rootComponent
      ? `import { RootDocument } from '${toImportPath(path.join(appPath, rootComponent))}';`
      : '';

    // Determine wrapper component - use RootDocument if provided, otherwise React.Fragment
    const wrapWithRoot = rootComponent ? 'RootDocument' : 'React.Fragment';
    const wrapperProps = rootComponent ? `{ darkMode: ${darkMode} }` : '{}';

    // Generate the entry file with the following structure:
    // 1. CSS imports for styling
    // 2. React and story imports
    // 3. Story resolution and args merging
    // 4. Element creation (supports both render function and component patterns)
    // 5. Wrapper application and DOM mounting
    return `${cssImports}
${frameworkSetupImports}

import React from 'react';
import { createRoot } from 'react-dom/client';
${storyImport}
${rootComponentImport}

// Extract story metadata and the specific story to render
const meta = Stories.default;
const storyName = ${JSON.stringify(storyName)};
const storyExportName = storyName.replace(/[^a-zA-Z0-9]/g, '');
const Story = Stories[storyName] ?? Stories[storyExportName] ?? Object.values(Stories).find((story) => {
  return story?.name === storyName || story?.storyName === storyName;
});
const metaArgs = meta?.args || {};
const storyArgs = Story?.args || {};
// Merge story's default args with any custom args passed in
const args = { ...metaArgs, ...storyArgs, ...${argsJson} };
const storyContext = { loaded: {}, args };

          // Resolve the story element in the same order style-system visualizes it:
          // 1. A render() function on the story export
          // 2. A render() function on the meta export
          // 3. A component reference in meta.component
const renderStory = () => {
  if (Story?.render) {
    return Story.render(args, storyContext);
  }

  if (meta.render) {
    return meta.render(args, storyContext);
  }

  const Component = meta.component;
  if (!Component) {
    throw new Error('Story is missing meta.component and render functions');
  }

  return React.createElement(Component, args);
};

const decorators = [
  ...(Array.isArray(meta.decorators) ? meta.decorators : []),
  ...(Array.isArray(Story?.decorators) ? Story.decorators : []),
];

const applyDecorators = (storyFn, storyDecorators) =>
  storyDecorators.reduceRight((acc, decorator) => {
    return () => decorator(acc, storyContext);
  }, storyFn);

const RenderComponent = () => applyDecorators(renderStory, decorators)();
const element = React.createElement(RenderComponent);

// Wrap element with root component (theme provider, etc.) if specified
const Wrapper = ${wrapWithRoot};
const wrappedElement = React.createElement(Wrapper, ${wrapperProps}, element);
const frameworkWrappedElement = ${this.wrapFrameworkElement('wrappedElement', options)};

// Mount to DOM. The single-file Vite plugin may inline the module script into
// <head>, so retry briefly until the parsed document contains the root node.
let mountAttempts = 0;
const mount = () => {
  const rootEl = document.getElementById('${ROOT_ELEMENT_ID}');
  if (!rootEl) {
    mountAttempts += 1;
    if (mountAttempts > 120) throw new Error('Root element not found');
    requestAnimationFrame(mount);
    return;
  }
  const root = createRoot(rootEl);
  root.render(frameworkWrappedElement);
};

mount();
`;
  }

  /**
   * Generate framework-specific setup imports that must run before story imports.
   * Native rendering overrides this to load app-specific runtime setup.
   */
  protected generateFrameworkSetupImports(_options: BuildOptions): string {
    return '';
  }

  protected generateStoryImport(componentPath: string): string {
    return `import * as Stories from '${componentPath}';`;
  }

  protected wrapFrameworkElement(elementExpression: string, _options: BuildOptions): string {
    return elementExpression;
  }

  /**
   * Generate the HTML template for component preview.
   * @param entryFileName - Name of the entry file to include
   * @param darkMode - Whether to add dark mode class to HTML
   * @returns Generated HTML template string
   */
  private generateHtmlTemplate(entryFileName: string, darkMode: boolean): string {
    return `<!DOCTYPE html>
<html class="${darkMode ? 'dark' : ''}">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Component Preview</title>
  <style>
    ${this.generatePreviewStyles()}
  </style>
</head>
<body>
  <div id="root"></div>
  <script type="module" src="/${entryFileName}"></script>
</body>
</html>`;
  }

  private async buildComponent(options: Omit<BuildOptions, 'wrapperCssPath'>): Promise<string> {
    const host = this.requireHost();
    const { fs, path } = host;
    const { appPath, darkMode } = options;
    // One id names this build's scope, output folder, template, wrapper and virtual entry
    const renderId = globalThis.crypto.randomUUID();
    const root = viteRootDir(appPath, path);
    const outDir = path.join(styleSystemTmpDir(appPath, path), `${BUILD_OUTPUT_DIR_PREFIX}${renderId}`);
    const htmlTemplateFileName = `${BUILD_HTML_FILE_PREFIX}${renderId}${HTML_FILE_EXTENSION}`;
    const htmlTemplatePath = path.join(root, htmlTemplateFileName);
    const buildOptions: BuildOptions = {
      ...options,
      wrapperCssPath: path.join(root, `${WRAPPER_CSS_FILE_PREFIX}${renderId}${CSS_FILE_EXTENSION}`),
    };
    let store: VirtualFileStore | undefined;

    try {
      await fs.mkdir(root, { recursive: true });
      store = await VirtualFileStore.open(
        path.join(styleSystemTmpDir(appPath, path), `${SCOPE_DIR_PREFIX}${renderId}`),
        host,
      );
      await this.snapshotRender(store, renderId, buildOptions);

      // Use a unique ID for the virtual module in this build
      const storyId = `${STORY_ID_BUILD_PREFIX}${renderId}`;
      const virtualModuleId = `${VIRTUAL_STORY_ENTRY_SCRIPT_PREFIX}${storyId}`;

      // The HTML template is the build input; it lives only in the store
      store.put(htmlTemplatePath, renderId, this.generateHtmlTemplate(virtualModuleId, darkMode));

      const { build } = await import('vite');
      const { viteSingleFile } = await import('vite-plugin-singlefile');
      const { default: tailwindcss } = await import('@tailwindcss/vite');

      // Create a map for this specific build
      const buildStoryConfigs = new Map<string, BuildOptions>();
      buildStoryConfigs.set(storyId, buildOptions);

      await build({
        root,
        base: VITE_RELATIVE_BASE,
        mode: VITE_PREVIEW_MODE,
        envDir: appPath,
        configFile: false,
        logLevel: VITE_LOG_LEVEL,
        plugins: [
          createVirtualFilesPlugin(store, root, host),
          tailwindcss(),
          viteSingleFile(),
          createTanStackStartStubPlugin(),
          ...(await this.getAdditionalVitePlugins(appPath)),
          createStoryEntryPlugin(
            (id) => buildStoryConfigs.get(id),
            (opts) => this.generateEntryFile(opts),
          ),
        ],
        resolve: await this.getViteResolveConfig(appPath),
        define: this.getViteDefineConfig(),
        esbuild: this.getViteEsbuildConfig(),
        oxc: this.getViteOxcConfig(),
        build: {
          outDir,
          emptyOutDir: false,
          cssCodeSplit: false,
          rollupOptions: {
            input: htmlTemplatePath,
            treeshake: false,
          },
        },
      });

      const builtHtmlPath = path.join(outDir, htmlTemplateFileName);
      log.debug(`[ViteReactBundlerService] Component built to: ${builtHtmlPath}`);

      return builtHtmlPath;
    } catch (error) {
      await fs.rm(outDir, { recursive: true, force: true });
      const err = new Error(`Failed to build component: ${error instanceof Error ? error.message : String(error)}`);
      err.cause = error;
      throw err;
    } finally {
      // The store holds only this build's inputs - non-critical, log debug on failure
      await store
        ?.dispose()
        .catch((err: Error) => log.debug(`[ViteReactBundlerService] Failed to cleanup virtual files: ${err.message}`));
    }
  }
}
