/**
 * ComponentRendererService
 *
 * DESIGN PATTERNS:
 * - Service pattern for business logic encapsulation
 * - Service composition (uses BundlerService and ThemeService)
 * - Dependency injection for bundler service (allows custom implementations)
 * - HTML template generation with theme provider wrapping
 *
 * CODING STANDARDS:
 * - Use async/await for asynchronous operations
 * - Throw descriptive errors for error cases
 * - Keep methods focused and well-named
 * - Document complex logic with comments
 *
 * AVOID:
 * - Mixing concerns (keep focused on single domain)
 * - Direct tool implementation (services should be tool-agnostic)
 */

import { requireStyleSystemHost, type StyleSystemHost, type StyleSystemPathService } from '../host';
import { createLog, log } from '../../utils/log';
import type { DesignSystemConfig } from '../../config';
import { withRenderSlot } from '../../utils/renderSlots';
import { takeScreenshot, type ScreenshotOptions } from '../../utils/screenshot';
import type { BaseBundlerService } from '../BundlerService';
import { createDefaultBundlerService, getBundlerService } from '../BundlerService';
import type { ComponentInfo } from '../StoriesIndexService';
import { ThemeService } from '../ThemeService';
import type { BundlerFactory, RenderOptions, RenderResult } from './types';

const DEFAULT_RENDER_WIDTH = 1280;
const DEFAULT_RENDER_HEIGHT = 800;
/** Settle time after the readiness check in takeScreenshot (mount, fonts, two frames). */
const SCREENSHOT_WAIT_TIME_MS = 100;
const DEFAULT_CLEANUP_AGE_MS = 3_600_000;
const COMPONENT_FILE_PREFIX = 'component-';
const FILE_URL_PREFIX = 'file://';
const STATIC_BUILD_DIR_PREFIX = 'out-';
const STATIC_BUILD_PARENT_DIRS = ['style-system', '.tmp'] as const;

/** The bundler's single-use static build folder (`<app>/.tmp/style-system/out-<id>`), or undefined for any other path. */
function staticBuildDir(htmlFilePath: string, path: StyleSystemPathService): string | undefined {
  const dir = path.dirname(htmlFilePath);
  const styleSystemDir = path.dirname(dir);
  const isStaticBuild =
    path.basename(dir).startsWith(STATIC_BUILD_DIR_PREFIX) &&
    path.basename(styleSystemDir) === STATIC_BUILD_PARENT_DIRS[0] &&
    path.basename(path.dirname(styleSystemDir)) === STATIC_BUILD_PARENT_DIRS[1];
  return isStaticBuild ? dir : undefined;
}
/**
 * ComponentRendererService handles rendering React components to images.
 *
 * Uses BundlerService for building/serving components and ThemeService
 * for theme configuration. Supports both dev server (fast) and static
 * build (fallback) rendering modes.
 *
 * The bundler service can be customized by providing a bundlerFactory
 * to support different bundlers (Vite, Webpack) and frameworks (React, Vue).
 *
 * @example
 * ```typescript
 * // Using default bundler (Vite + React)
 * const service = new ComponentRendererService(designConfig, 'apps/my-app');
 *
 * // Using custom bundler
 * const service = new ComponentRendererService(
 *   designConfig,
 *   'apps/my-app',
 *   { bundlerFactory: () => new MyCustomBundlerService() }
 * );
 *
 * const result = await service.renderComponent(componentInfo, {
 *   storyName: 'Primary',
 *   darkMode: true,
 *   width: DEFAULT_RENDER_WIDTH,
 *   height: DEFAULT_RENDER_HEIGHT
 * });
 * result.imagePath;
 * ```
 */
export class ComponentRendererService {
  private tmpDir: string | undefined;
  private readonly host: StyleSystemHost | undefined;
  private readonly temporaryDirectoryOption: string | undefined;
  private themeService: ThemeService;
  private appPath: string;
  private bundlerFactory: BundlerFactory;
  private log: typeof log;
  private readonly preserveOutput: boolean;
  private readonly sharedBrowser: ScreenshotOptions['sharedBrowser'];
  private readonly capturePage: ScreenshotOptions['capturePage'];

  private requireHost(): StyleSystemHost {
    return requireStyleSystemHost(this.host, 'ComponentRendererService');
  }

  private requireTmpDir(): string {
    if (this.tmpDir !== undefined) return this.tmpDir;
    const { path, os } = this.requireHost();
    if (this.temporaryDirectoryOption !== undefined && !path.isAbsolute(this.temporaryDirectoryOption)) {
      throw new Error('Renderer temporary directory must be absolute.');
    }
    this.tmpDir = this.temporaryDirectoryOption ?? path.join(os.tmpdir(), 'style-system');
    return this.tmpDir;
  }

  /**
   * Creates a new ComponentRendererService instance
   * @param designSystemConfig - Design system configuration
   * @param appPath - Path to the app directory (relative or absolute)
   * @param options - Optional configuration including custom bundler factory
   */
  constructor(
    designSystemConfig: DesignSystemConfig,
    appPath: string,
    options: {
      bundlerFactory?: BundlerFactory;
      workspaceRoot?: string;
      host?: StyleSystemHost;
      temporaryDirectory?: string;
      sharedBrowser?: ScreenshotOptions['sharedBrowser'];
      capturePage?: ScreenshotOptions['capturePage'];
    } = {},
  ) {
    if (!appPath) {
      throw new Error('appPath is required for ComponentRendererService');
    }
    this.appPath = appPath;
    this.host = options.host;
    this.temporaryDirectoryOption = options.temporaryDirectory;
    // Use OS temp directory for screenshots (e.g., /tmp on Unix, %TEMP% on Windows)
    this.sharedBrowser = options.sharedBrowser;
    this.capturePage = options.capturePage;
    this.preserveOutput = options.temporaryDirectory !== undefined;
    if (options.host) {
      this.tmpDir = options.temporaryDirectory ?? options.host.path.join(options.host.os.tmpdir(), 'style-system');
      if (options.temporaryDirectory !== undefined && !options.host.path.isAbsolute(options.temporaryDirectory)) {
        throw new Error('Renderer temporary directory must be absolute.');
      }
    }
    this.log = log;
    this.themeService = new ThemeService(designSystemConfig, options.workspaceRoot);
    // Use provided bundler factory, or config-specified bundler from registry, or default
    if (options.bundlerFactory) {
      this.bundlerFactory = options.bundlerFactory;
    } else if (designSystemConfig.bundler) {
      this.bundlerFactory = () => getBundlerService(designSystemConfig.bundler!);
    } else {
      this.bundlerFactory = createDefaultBundlerService;
    }
  }

  /**
   * Get the bundler service instance.
   * Uses the factory to create/retrieve the bundler.
   * @returns The bundler service instance
   */
  private getBundlerService(): BaseBundlerService {
    return this.bundlerFactory();
  }

  /**
   * Render a component to an image
   * @param componentInfo - Component metadata from StoriesIndexService
   * @param options - Render options (story name, args, dimensions, etc.)
   * @returns Rendered image path, HTML content, and component info
   * @throws Error if rendering fails
   */
  renderComponent(componentInfo: ComponentInfo, options: RenderOptions = {}): Promise<RenderResult> {
    const slotOptions = options.priority === undefined ? undefined : { priority: options.priority };
    return withRenderSlot(
      () => {
        options.signal?.throwIfAborted();
        return this.renderInSlot(componentInfo, options);
      },
      options.signal,
      slotOptions,
    );
  }

  private async renderInSlot(componentInfo: ComponentInfo, options: RenderOptions): Promise<RenderResult> {
    const {
      storyName = componentInfo.stories[0] || 'Default',
      args = {},
      darkMode = false,
      width = DEFAULT_RENDER_WIDTH,
      height = DEFAULT_RENDER_HEIGHT,
    } = options;

    // Static builds are read once below; their folder must not accumulate in the app
    let builtOutputDir: string | undefined;
    let ownedPreview: BaseBundlerService | undefined;
    let writtenImagePath: string | undefined;
    try {
      const { fs } = this.requireHost();
      const tmpDir = this.requireTmpDir();
      await fs.mkdir(tmpDir, { recursive: true, mode: 0o700 });
      if (this.preserveOutput) {
        const info = await fs.lstat(tmpDir);
        if (!info.isDirectory() || info.isSymbolicLink() || (await fs.realpath(tmpDir)) !== tmpDir) {
          throw new Error('Renderer temporary directory must be a real directory.');
        }
        if (this.log === log) this.log = createLog(tmpDir, this.requireHost());
      }
      this.log.debug(`[ComponentRendererService] Rendering ${componentInfo.title} - ${storyName}`);

      // Get theme configuration
      const designSystemConfig = this.themeService.getConfig();
      this.log.debug(`[ComponentRendererService] Using theme provider: ${designSystemConfig.themeProvider}`);
      this.log.debug(`[ComponentRendererService] Design system type: ${designSystemConfig.type}`);

      // Validate theme provider
      const isValid = await this.themeService.validateThemeProvider();
      if (!isValid) {
        this.log.warn(
          `[ComponentRendererService] Theme provider path may not exist: ${designSystemConfig.themeProvider}`,
        );
      }

      // Get the bundler service instance via factory
      // Note: Factory is expected to return a singleton instance for dev server management
      const bundlerService = this.getBundlerService();

      let componentUrl: string;
      let htmlFilePath: string | undefined;

      // Active standalone calls need a loopback origin too. Never grant file: access.
      if (options.capture && !bundlerService.isServerRunning()) {
        ownedPreview = bundlerService;
        await bundlerService.startDevServer(this.appPath);
      }
      // Check if dev server is running and use it for faster rendering
      if (bundlerService.isServerRunning()) {
        this.log.debug('[ComponentRendererService] Using dev server for fast rendering');

        try {
          const result = await bundlerService.serveComponent({
            componentPath: componentInfo.filePath,
            storyName,
            args,
            themePath: designSystemConfig.themeProvider,
            darkMode,
            appPath: this.appPath,
            cssFiles: designSystemConfig.cssFiles || [],
            rootComponent: designSystemConfig.rootComponent,
            unistylesConfig: designSystemConfig.unistylesConfig,
          });

          componentUrl = result.url;
          htmlFilePath = result.htmlFilePath;
          this.log.debug(`[ComponentRendererService] Component served at: ${componentUrl}`);
        } catch (devServerError) {
          if (options.capture) throw devServerError;
          // Fall back to static build if dev server fails
          this.log.warn(
            `[ComponentRendererService] Dev server failed, falling back to static build: ${devServerError instanceof Error ? devServerError.message : String(devServerError)}`,
          );

          const result = await bundlerService.prerenderComponent({
            componentPath: componentInfo.filePath,
            storyName,
            args,
            themePath: designSystemConfig.themeProvider,
            darkMode,
            appPath: this.appPath,
            cssFiles: designSystemConfig.cssFiles || [],
            rootComponent: designSystemConfig.rootComponent,
            unistylesConfig: designSystemConfig.unistylesConfig,
          });

          componentUrl = `${FILE_URL_PREFIX}${result.htmlFilePath}`;
          htmlFilePath = result.htmlFilePath;
          builtOutputDir = staticBuildDir(htmlFilePath, this.requireHost().path);
          this.log.debug(`[ComponentRendererService] HTML built to: ${htmlFilePath}`);
        }
      } else {
        // No dev server running, use static build
        this.log.debug('[ComponentRendererService] No dev server running, using static build');

        const result = await bundlerService.prerenderComponent({
          componentPath: componentInfo.filePath,
          storyName,
          args,
          themePath: designSystemConfig.themeProvider,
          darkMode,
          appPath: this.appPath,
          cssFiles: designSystemConfig.cssFiles || [],
          rootComponent: designSystemConfig.rootComponent,
          unistylesConfig: designSystemConfig.unistylesConfig,
        });

        componentUrl = `${FILE_URL_PREFIX}${result.htmlFilePath}`;
        htmlFilePath = result.htmlFilePath;
        builtOutputDir = staticBuildDir(htmlFilePath, this.requireHost().path);
        this.log.debug(`[ComponentRendererService] HTML built to: ${htmlFilePath}`);
      }

      // Render to image using browser-screenshot
      options.signal?.throwIfAborted();
      const timestamp = Date.now();
      const imageName = `${COMPONENT_FILE_PREFIX}${componentInfo.title.split('/').pop()}-${timestamp}-${globalThis.crypto.randomUUID()}.png`;
      const imagePath = this.requireHost().path.join(this.requireTmpDir(), imageName);

      const screenshot = await takeScreenshot({
        host: this.requireHost(),
        url: componentUrl,
        capture: options.capture,
        output: imagePath,
        width,
        height,
        // The requested viewport is the frame: a taller page is clipped, not stretched into the image.
        fullPage: false,
        browser: 'chromium',
        waitTime: SCREENSHOT_WAIT_TIME_MS,
        darkMode,
        mobile: false,
        generateThumbnail: false,
        base64: false,
        sharedBrowser: this.sharedBrowser,
        capturePage: this.capturePage,
      });

      writtenImagePath = imagePath;
      this.log.debug(`[ComponentRendererService] Screenshot saved to: ${imagePath}`);

      // Read HTML content for return
      let html = '';
      if (htmlFilePath) {
        html = await this.requireHost().fs.readFile(htmlFilePath, 'utf-8');
      } else {
        this.log.warn('[ComponentRendererService] No HTML file path available, returning empty HTML content');
      }

      return {
        imagePath,
        html,
        componentInfo,
        capture: screenshot.capture,
        width: screenshot.width,
        height: screenshot.height,
      };
    } catch (error) {
      if (writtenImagePath) {
        await this.requireHost()
          .fs.rm(writtenImagePath, { force: true })
          .catch((cleanupError: unknown) => {
            const message = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
            this.log.warn(
              `[ComponentRendererService] Failed to remove failed screenshot ${writtenImagePath}: ${message}`,
            );
          });
      }
      if (options.signal?.aborted && error === options.signal.reason) {
        throw error;
      }
      const errorMessage = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to render component ${componentInfo.title} (${storyName}): ${errorMessage}`);
    } finally {
      await ownedPreview?.cleanup();
      if (builtOutputDir) {
        await this.requireHost()
          .fs.rm(builtOutputDir, { recursive: true, force: true })
          .catch((error: Error) =>
            this.log.warn(`[ComponentRendererService] Failed to remove static build: ${error.message}`),
          );
      }
    }
  }

  /**
   * Default maximum number of screenshot files to keep in temp directory.
   * Prevents disk space issues on long-running servers.
   */
  private static readonly DEFAULT_MAX_TEMP_FILES = 100;

  /**
   * Number of recent files to keep when cleaning up on dispose.
   */
  private static readonly DISPOSE_KEEP_COUNT = 20;

  /**
   * Clean up old rendered files.
   * Removes files older than the specified duration and enforces a max file count.
   * @param olderThanMs - Remove files older than this duration (default: 1 hour)
   * @param keepCount - Maximum number of recent files to keep (default: 100)
   */
  async cleanup(
    olderThanMs: number = DEFAULT_CLEANUP_AGE_MS,
    keepCount: number = ComponentRendererService.DEFAULT_MAX_TEMP_FILES,
  ): Promise<void> {
    const { fs, path } = this.requireHost();
    const tmpDir = this.requireTmpDir();
    try {
      const files = await fs.readdir(tmpDir);
      const now = Date.now();
      const componentFiles: Array<{
        name: string;
        path: string;
        mtime: number;
      }> = [];

      // Collect component files with their modification times in parallel
      const componentFileNames = files.filter((f) => f.startsWith(COMPONENT_FILE_PREFIX));
      const statResults = await Promise.allSettled(
        componentFileNames.map(async (file) => {
          const filePath = path.join(tmpDir, file);
          const stats = await fs.stat(filePath);
          return { name: file, path: filePath, mtime: stats.mtimeMs };
        }),
      );
      for (const result of statResults) {
        if (result.status === 'fulfilled') {
          componentFiles.push(result.value);
        } else {
          this.log.warn('[ComponentRendererService] Failed to inspect component file during cleanup:', result.reason);
        }
      }

      // Delete files older than threshold in parallel
      const oldFiles = componentFiles.filter((f) => now - f.mtime > olderThanMs);
      await Promise.all(
        oldFiles.map((file) =>
          fs
            .rm(file.path, { force: true })
            .catch((err: unknown) =>
              this.log.warn('[ComponentRendererService] Failed to delete file:', file.path, err),
            ),
        ),
      );
      let deletedCount = oldFiles.length;

      // Enforce max file count by removing oldest files
      const remainingFiles = componentFiles.filter((f) => now - f.mtime <= olderThanMs);
      if (remainingFiles.length > keepCount) {
        // Sort by mtime ascending (oldest first)
        remainingFiles.sort((a, b) => a.mtime - b.mtime);
        const toDelete = remainingFiles.slice(0, remainingFiles.length - keepCount);

        // Delete excess files in parallel
        await Promise.all(
          toDelete.map((file) =>
            fs
              .rm(file.path, { force: true })
              .catch((err: unknown) =>
                this.log.warn('[ComponentRendererService] Failed to delete file:', file.path, err),
              ),
          ),
        );
        deletedCount += toDelete.length;
      }

      if (deletedCount > 0) {
        this.log.debug(`[ComponentRendererService] Cleaned up ${deletedCount} temp files`);
      }
    } catch (error) {
      this.log.error('[ComponentRendererService] Cleanup error:', error);
    }
  }

  /**
   * Cleanup bundler server resources and old temp files.
   * Called on service shutdown.
   * Keeps the most recent files for caching purposes.
   */
  async dispose(): Promise<void> {
    try {
      // Clean up old temp files but keep the most recent ones for caching
      if (!this.preserveOutput) await this.cleanup(undefined, ComponentRendererService.DISPOSE_KEEP_COUNT);

      const bundlerService = this.getBundlerService();

      // Only cleanup if it's a static build server (not the shared dev server)
      // The shared dev server should persist across component renders
      if (!bundlerService.isServerRunning()) {
        await bundlerService.cleanup();
      }
    } catch (error) {
      this.log.error('[ComponentRendererService] Dispose error:', error);
    }
  }
}
