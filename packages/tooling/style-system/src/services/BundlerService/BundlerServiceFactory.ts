/**
 * BundlerServiceFactory
 *
 * DESIGN PATTERNS:
 * - Factory pattern for creating bundler service instances
 * - Registry pattern for bundler implementations
 * - Follows StoriesIndexService factory approach
 *
 * CODING STANDARDS:
 * - Use type-safe factory functions
 * - Provide sensible defaults (ViteReactBundlerService)
 * - Allow user-provided implementations
 * - Document public APIs with JSDoc
 *
 * AVOID:
 * - Hard-coding bundler implementations
 * - Breaking changes to factory interface
 */

import { requireStyleSystemHost, type StyleSystemHost } from '../host';
import { log } from '../../utils/log';
import { TemplatesManagerService } from '../../utils/TemplatesManagerService';
import { getBundlerConfig, StyleSystemConfigLoader } from '../../config';
import type { BaseBundlerService } from './BaseBundlerService';
import { ChildBundlerService } from './ChildBundlerService';
import type { ChildBundlerKey } from './childProtocol';
import type { BundlerChildLauncher } from './childLauncher';

/** Valid file extensions for custom service modules */
const VALID_SERVICE_EXTENSIONS = ['.ts', '.js', '.mjs', '.cjs'] as const;

/**
 * Factory function type for creating bundler service instances.
 * Users can provide custom implementations by defining their own factory.
 */
export type BundlerServiceFactory = () => BaseBundlerService;

/** Standalone callers share a child; explicit owners get independently disposable children. */
function makeBuiltinBundlerFactory() {
  const defaultBundlers = new Map<ChildBundlerKey, BaseBundlerService>();
  return function createBuiltinBundler(
    key: ChildBundlerKey,
    workspaceRoot?: string,
    launch?: BundlerChildLauncher,
  ): BaseBundlerService {
    if (workspaceRoot || launch) return new ChildBundlerService(key, workspaceRoot, launch);
    let bundler = defaultBundlers.get(key);
    if (!bundler) {
      bundler = new ChildBundlerService(key);
      defaultBundlers.set(key, bundler);
    }
    return bundler;
  };
}
const createBuiltinBundler = makeBuiltinBundlerFactory();

export function createDefaultBundlerService(workspaceRoot?: string, launch?: BundlerChildLauncher): BaseBundlerService {
  return createBuiltinBundler('vite-react', workspaceRoot, launch);
}
const createNativeBundlerService = (): BaseBundlerService => createBuiltinBundler('vite-react-native');

/**
 * Registry of available bundler service factories.
 * Allows registration of custom bundler implementations by key.
 *
 * @example
 * ```typescript
 * // Register a custom bundler
 * bundlerRegistry.set('webpack-react', () => new WebpackReactBundlerService());
 *
 * // Get a bundler by key
 * const factory = bundlerRegistry.get('webpack-react');
 * const bundler = factory?.() ?? createDefaultBundlerService();
 * ```
 */
export const bundlerRegistry = new Map<string, BundlerServiceFactory>();

// Register bundler implementations
bundlerRegistry.set('vite-react', createDefaultBundlerService);
bundlerRegistry.set('vite-react-native', createNativeBundlerService);

/**
 * Get a bundler service by its identifier.
 * Returns the default ViteReactBundlerService if the key is not found.
 *
 * @param key - The bundler identifier (e.g., 'vite-react', 'webpack-react')
 * @returns A bundler service instance
 *
 * @example
 * ```typescript
 * // Get the default bundler
 * const bundler = getBundlerService('vite-react');
 *
 * // Falls back to default if not found
 * const bundler = getBundlerService('unknown'); // Returns ViteReactBundlerService
 * ```
 */
export function getBundlerService(
  key: string,
  workspaceRoot?: string,
  launch?: BundlerChildLauncher,
): BaseBundlerService {
  const factory = bundlerRegistry.get(key);
  if (factory === createDefaultBundlerService) return createDefaultBundlerService(workspaceRoot, launch);
  if (factory === createNativeBundlerService) return createBuiltinBundler('vite-react-native', workspaceRoot, launch);
  return factory ? factory() : createDefaultBundlerService(workspaceRoot, launch);
}

/**
 * Register a custom bundler service factory.
 *
 * @param key - The bundler identifier
 * @param factory - Factory function that creates the bundler service
 *
 * @example
 * ```typescript
 * import { registerBundlerService } from './BundlerServiceFactory';
 *
 * // Register a custom Webpack + Vue bundler
 * registerBundlerService('webpack-vue', () => new WebpackVueBundlerService());
 * ```
 */
export function registerBundlerService(key: string, factory: BundlerServiceFactory): void {
  bundlerRegistry.set(key, factory);
}

/** Cached bundler service instance loaded from config */
let cachedDefaultBundlerService: BaseBundlerService | null = null;

/**
 * Get bundler service based on the workspace style-system.config.yaml.
 *
 * If a custom service is configured under bundler.customService,
 * it will be dynamically loaded. Otherwise, returns the default ViteReactBundlerService.
 *
 * The custom service module must:
 * - Export a class that extends BaseBundlerService as default export, OR
 * - Export an instance of BaseBundlerService as default export, OR
 * - Export a getInstance() function that returns a BaseBundlerService
 *
 * @returns Promise resolving to a bundler service instance
 *
 * @example
 * ```typescript
 * // In style-system.config.yaml at the workspace root:
 * // bundler:
 * //   customService: packages/my-app/src/bundler/CustomBundlerService.ts
 *
 * const bundler = await getBundlerServiceFromConfig();
 * await bundler.startDevServer('apps/my-app');
 * ```
 */
export async function getBundlerServiceFromConfig(options?: {
  workspaceRoot?: string;
  configLoader?: StyleSystemConfigLoader;
  defaultFactory?: BundlerServiceFactory;
  host?: StyleSystemHost;
}): Promise<BaseBundlerService> {
  if (options) return loadBundlerServiceFromConfig(options);
  cachedDefaultBundlerService ??= await loadBundlerServiceFromConfig();
  return cachedDefaultBundlerService;
}

async function loadBundlerServiceFromConfig(options?: {
  workspaceRoot?: string;
  configLoader?: StyleSystemConfigLoader;
  defaultFactory?: BundlerServiceFactory;
  host?: StyleSystemHost;
}): Promise<BaseBundlerService> {
  let cachedBundlerService: BaseBundlerService | null = null;
  const fallback = options?.defaultFactory ?? (() => createDefaultBundlerService(options?.workspaceRoot));
  const config =
    options?.workspaceRoot !== undefined || options?.configLoader !== undefined
      ? (
          await (
            options.configLoader ?? new StyleSystemConfigLoader(options.workspaceRoot, undefined, options.host)
          ).loadRoot()
        ).bundler
      : await getBundlerConfig();

  if (!config?.customService) {
    // No custom service configured, use this owner's default.
    cachedBundlerService = fallback();
    return cachedBundlerService;
  }

  const host = requireStyleSystemHost(options?.host ?? options?.configLoader?.host, 'BundlerServiceFactory');
  const { path } = host;
  const monorepoRoot = options?.workspaceRoot ?? (await TemplatesManagerService.getWorkspaceRoot(undefined, host));
  const customServicePath = path.resolve(monorepoRoot, config.customService);

  // Security: Validate path stays within workspace root (prevent path traversal)
  const normalizedWorkspaceRoot = path.resolve(monorepoRoot);
  if (!customServicePath.startsWith(normalizedWorkspaceRoot + path.sep)) {
    log.error(
      `[BundlerServiceFactory] Security error: customService path "${config.customService}" ` +
        `resolves outside workspace root`,
    );
    cachedBundlerService = fallback();
    return cachedBundlerService;
  }

  // Validate file extension is a valid source file
  const ext = path.extname(customServicePath).toLowerCase();
  if (!VALID_SERVICE_EXTENSIONS.includes(ext as (typeof VALID_SERVICE_EXTENSIONS)[number])) {
    log.error(
      `[BundlerServiceFactory] Invalid file extension "${ext}" for customService. ` +
        `Expected one of: ${VALID_SERVICE_EXTENSIONS.join(', ')}`,
    );
    cachedBundlerService = fallback();
    return cachedBundlerService;
  }

  try {
    log.debug(`[BundlerServiceFactory] Loading custom bundler service from: ${customServicePath}`);

    // Dynamic import of the custom service module
    const module = await import(customServicePath);

    // Try different export patterns
    if (module.default) {
      // Check if default export is a class (has prototype with constructor)
      if (typeof module.default === 'function' && module.default.prototype) {
        // Check for getInstance static method (singleton pattern)
        if (typeof module.default.getInstance === 'function') {
          cachedBundlerService = module.default.getInstance();
        } else {
          // Instantiate the class
          cachedBundlerService = new module.default();
        }
      } else if (typeof module.default === 'object') {
        // Default export is already an instance
        cachedBundlerService = module.default;
      }
    } else if (typeof module.getInstance === 'function') {
      // Named export getInstance function
      cachedBundlerService = module.getInstance();
    }

    if (!cachedBundlerService) {
      throw new Error(
        'Custom bundler service module must export a class extending BaseBundlerService as default, ' +
          'an instance as default, or a getInstance() function',
      );
    }

    // Validate it's a BaseBundlerService (duck typing check for all required methods)
    const requiredMethods = [
      'getBundlerId',
      'getFrameworkId',
      'startDevServer',
      'serveComponent',
      'prerenderComponent',
      'isServerRunning',
      'getServerUrl',
      'getServerPort',
      'getCurrentAppPath',
      'cleanup',
    ] as const;

    const missingMethods = requiredMethods.filter(
      (method) => typeof (cachedBundlerService as unknown as Record<string, unknown>)[method] !== 'function',
    );

    if (missingMethods.length > 0) {
      throw new Error(
        `Custom bundler service must implement BaseBundlerService interface. ` +
          `Missing methods: ${missingMethods.join(', ')}`,
      );
    }

    log.debug(`[BundlerServiceFactory] Custom bundler service loaded successfully`);
    return cachedBundlerService;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log.error(`[BundlerServiceFactory] Failed to load custom bundler service: ${message}`);
    log.debug('[BundlerServiceFactory] Falling back to default ViteReactBundlerService');

    cachedBundlerService = fallback();
    return cachedBundlerService;
  }
}

/**
 * Reset the cached bundler service.
 * Useful for testing or when config changes.
 */
export function resetBundlerServiceCache(): void {
  cachedDefaultBundlerService = null;
}
