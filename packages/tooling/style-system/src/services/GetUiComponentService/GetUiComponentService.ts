/**
 * GetUiComponentService
 *
 * DESIGN PATTERNS:
 * - Service pattern for business logic encapsulation
 * - Single responsibility principle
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

import { requireStyleSystemHost, type StyleSystemHost } from '../host';
import { log } from '../../utils/log';
import type { DesignSystemConfig } from '../../config';
import { getAppDesignSystemConfig, MAX_STYLE_SYSTEM_VIEWPORT_DIMENSION, StyleSystemConfigLoader } from '../../config';
import { ComponentRendererService } from '../ComponentRendererService';
import { StoriesIndexService } from '../StoriesIndexService';
import type { GetUiComponentInput, GetUiComponentResult, GetUiComponentServiceConfig } from './types';
import { DEFAULT_GET_UI_COMPONENT_CONFIG } from './types';

import { declaredFixture, resolvePlan } from '../../utils/interactionPlan';
const NATIVE_BUNDLER_ID = 'vite-react-native';
const NATIVE_DEFAULT_VIEWPORT = { width: 393, height: 852 } as const;

/**
 * Factory function type for creating StoriesIndexService instances.
 */
export type StoriesIndexFactory = () => StoriesIndexService;

/**
 * Factory function type for creating ComponentRendererService instances.
 */
export type RendererFactory = (config: DesignSystemConfig, appPath: string) => ComponentRendererService;

/**
 * GetUiComponentService handles rendering UI component previews.
 *
 * Locates components in the stories index, renders them with app-specific
 * design system configuration, and returns screenshot results.
 *
 * @example
 * ```typescript
 * const service = new GetUiComponentService();
 * const result = await service.getComponent({
 *   componentName: 'Button',
 *   appPath: 'apps/my-app',
 * });
 * result.imagePath;
 * ```
 */
export class GetUiComponentService {
  private config: Required<GetUiComponentServiceConfig>;
  private storiesIndexFactory: StoriesIndexFactory;
  private rendererFactory: RendererFactory;

  /**
   * Creates a new GetUiComponentService instance.
   * @param config - Service configuration options
   * @param storiesIndexFactory - Factory for creating StoriesIndexService (for DI/testing)
   * @param rendererFactory - Factory for creating ComponentRendererService (for DI/testing)
   */
  constructor(
    config: GetUiComponentServiceConfig = {},
    storiesIndexFactory: StoriesIndexFactory = () => new StoriesIndexService(),
    rendererFactory: RendererFactory = (c, p) => new ComponentRendererService(c, p),
    private readonly configLoader?: StyleSystemConfigLoader,
    private readonly host?: StyleSystemHost,
  ) {
    this.config = { ...DEFAULT_GET_UI_COMPONENT_CONFIG, ...config };
    this.storiesIndexFactory = storiesIndexFactory;
    this.rendererFactory = rendererFactory;
  }

  /**
   * Get a UI component preview image.
   *
   * @param input - Component input parameters
   * @returns Result with image path and component metadata
   * @throws Error if input validation fails, component not found, or rendering fails
   */
  async getComponent(input: GetUiComponentInput): Promise<GetUiComponentResult> {
    // Validate required inputs
    if (!input.componentName || typeof input.componentName !== 'string') {
      throw new Error('componentName is required and must be a non-empty string');
    }
    if (!input.appPath || typeof input.appPath !== 'string') {
      throw new Error('appPath is required and must be a non-empty string');
    }

    // Validate optional inputs before applying defaults.
    // This guards against incorrect types from untyped callers at runtime.
    if (input.storyName !== undefined && typeof input.storyName !== 'string') {
      throw new Error('storyName must be a string');
    }
    if (input.darkMode !== undefined && typeof input.darkMode !== 'boolean') {
      throw new Error('darkMode must be a boolean');
    }
    this.validateViewportDimension(input.width, 'width');
    this.validateViewportDimension(input.height, 'height');
    if (input.selector !== undefined) {
      if (typeof input.selector !== 'string') {
        throw new Error('selector must be a string');
      }
      // Validate selector to prevent CSS injection attacks
      // Only allow safe CSS selector characters
      if (!/^[a-zA-Z0-9_\-#.[\]=":' ]+$/.test(input.selector)) {
        throw new Error('selector contains invalid characters');
      }
      // Prevent JavaScript execution in selectors
      if (/javascript:|expression\(|url\(/i.test(input.selector)) {
        throw new Error('selector contains potentially malicious content');
      }
    }

    const { componentName, appPath, storyName = this.config.defaultStoryName } = input;

    log.debug(
      `[GetUiComponentService] Starting for component: ${componentName}, appPath: ${appPath}, storyName: ${storyName}`,
    );

    // Initialize stories index using injected factory
    const storiesIndex = this.storiesIndexFactory();

    // Run independent operations in parallel for better performance
    // First element is void from initialize(), second is the config
    let designSystemConfig: DesignSystemConfig;
    try {
      [, designSystemConfig] = await Promise.all([
        storiesIndex.initialize(),
        this.configLoader
          ? this.configLoader.resolveProject(appPath).then((resolved) => resolved.config)
          : getAppDesignSystemConfig(appPath),
      ]);
    } catch (error) {
      throw new Error(
        `Failed to initialize stories index or design system config: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    // Find the component
    const componentInfo =
      input.storyPath !== undefined
        ? storiesIndex.getComponentByFilePath(input.storyPath)
        : ((componentName.includes('/') ? storiesIndex.getComponentByTitle(componentName) : undefined) ??
          storiesIndex.findComponentByName(componentName, appPath));

    if (!componentInfo) {
      throw new Error(
        `Component "${componentName}" not found in stories index. Ensure the component has a .stories.tsx file and has been indexed.`,
      );
    }

    log.debug(`[GetUiComponentService] Found component: ${componentInfo.title}`);

    // Validate story exists and get valid story name
    const names = componentInfo.stories;
    const exports = componentInfo.storyExports ?? names;
    const index =
      input.storyExport === undefined
        ? names.indexOf(this.resolveStoryName(storyName, names, componentInfo.title))
        : exports.indexOf(input.storyExport);
    if (index < 0) throw new Error('Story export not found: ' + input.storyExport);
    const validStoryName = names[index]!;
    const storyExport = exports[index]!;
    log.debug(`[GetUiComponentService] Using theme provider: ${designSystemConfig.themeProvider}`);
    log.debug(`[GetUiComponentService] Design system type: ${designSystemConfig.type}`);

    // Render the component with app-specific config using injected factory
    const fixtureSource =
      input.interactions === 'declared-fixture' ? await this.readStoryFile(componentInfo.filePath) : undefined;
    const plan = resolvePlan(
      input.interactions,
      fixtureSource === undefined
        ? undefined
        : declaredFixture(fixtureSource, storyExport, this.host ?? this.configLoader?.host),
    );
    const renderer = this.rendererFactory(designSystemConfig, appPath);
    const requestedDarkMode = input.darkMode ?? this.config.defaultDarkMode;
    const darkMode =
      designSystemConfig.colorScheme === 'dark' || (designSystemConfig.colorScheme !== 'light' && requestedDarkMode);
    const hasFixedColorScheme = designSystemConfig.colorScheme === 'light' || designSystemConfig.colorScheme === 'dark';
    if (hasFixedColorScheme && input.darkMode !== undefined && input.darkMode !== darkMode) {
      log.warn(
        `[GetUiComponentService] Ignoring requested ${input.darkMode ? 'dark' : 'light'} mode because the app is ${designSystemConfig.colorScheme}-only`,
      );
    }
    const platformViewport =
      designSystemConfig.bundler === NATIVE_BUNDLER_ID
        ? NATIVE_DEFAULT_VIEWPORT
        : { width: this.config.defaultWidth, height: this.config.defaultHeight };
    const width = input.width ?? designSystemConfig.viewport?.width ?? platformViewport.width;
    const height = input.height ?? designSystemConfig.viewport?.height ?? platformViewport.height;

    try {
      const renderResult = await renderer.renderComponent(componentInfo, {
        storyName: storyExport,
        selector: input.selector,
        ...(plan && {
          capture: { ...input.captureHooks, plan, touch: designSystemConfig.bundler === NATIVE_BUNDLER_ID },
        }),
        args: input.args,
        width,
        height,
        darkMode,
      });

      log.debug(`[GetUiComponentService] Component rendered to: ${renderResult.imagePath}`);

      // Read the story file content
      const storyFileContent = fixtureSource ?? (await this.readStoryFile(componentInfo.filePath));

      log.debug('[GetUiComponentService] Completed successfully');

      return {
        ...renderResult.capture,
        imagePath: renderResult.imagePath,
        format: 'png',
        dimensions: `${renderResult.width}x${renderResult.height}px`,
        storyFilePath: componentInfo.filePath,
        storyPath: componentInfo.filePath,
        storyExport,
        renderHostPath: appPath,
        resolvedColorScheme: darkMode ? 'dark' : 'light',
        themePath: designSystemConfig.themePath,
        themeProvider: designSystemConfig.themeProvider,
        unistylesConfig: designSystemConfig.unistylesConfig,
        rootComponent: designSystemConfig.rootComponent,
        cssFiles: designSystemConfig.cssFiles,
        bundler: designSystemConfig.bundler,
        storyFileContent,
        componentTitle: componentInfo.title,
        availableStories: componentInfo.stories,
        renderedStory: validStoryName,
        colorScheme: darkMode ? 'dark' : 'light',
        viewport: { width, height },
      };
    } finally {
      // Ensure Vite server is always cleaned up
      await renderer.dispose();
    }
  }

  private validateViewportDimension(value: number | undefined, name: 'width' | 'height'): void {
    if (value === undefined) return;
    if (!Number.isInteger(value) || value <= 0 || value > MAX_STYLE_SYSTEM_VIEWPORT_DIMENSION) {
      throw new Error(`${name} must be a positive integer no greater than ${MAX_STYLE_SYSTEM_VIEWPORT_DIMENSION}`);
    }
  }

  /**
   * Resolve and validate the story name.
   *
   * A mismatch throws rather than falling back to another story: the caller would
   * otherwise receive a real screenshot of a story it did not ask for, with nothing
   * downstream able to tell.
   *
   * @param requestedStory - The requested story name
   * @param availableStories - List of available stories for the component
   * @param componentTitle - Story title of the component being resolved
   * @returns The requested story name
   * @throws When the requested story is not one of the component's indexed stories
   */
  private resolveStoryName(requestedStory: string, availableStories: string[], componentTitle: string): string {
    if (availableStories.filter((name) => name === requestedStory).length === 1) {
      return requestedStory;
    }

    // The export name ('BrowserMenu') or the display name ('Browser Menu') is the same story; take it only when unique.
    const key = (name: string) => name.replace(/[^a-z0-9]/giu, '').toLowerCase();
    const matches = availableStories.filter((story) => key(story) === key(requestedStory));
    if (matches.length === 1) {
      return matches[0]!;
    }

    if (matches.length > 1) throw new Error('ambiguous-story: ' + requestedStory + ' matches ' + matches.join(', '));
    if (availableStories.length === 0) {
      log.error(`[GetUiComponentService] Component "${componentTitle}" has no indexed stories`);
      throw new Error(
        `Component "${componentTitle}" has no indexed stories, so story "${requestedStory}" cannot be rendered. Ensure its .stories.tsx file exports at least one story and has been indexed.`,
      );
    }

    log.error(
      `[GetUiComponentService] Story "${requestedStory}" not found, available stories: ${availableStories.join(', ')}`,
    );
    throw new Error(
      `Story "${requestedStory}" not found for component "${componentTitle}". Available stories: ${availableStories.join(', ')}.`,
    );
  }

  /**
   * Read the story file content.
   *
   * @param filePath - Path to the story file
   * @returns File content or error message
   */
  private async readStoryFile(filePath: string): Promise<string> {
    try {
      const { fs } = requireStyleSystemHost(this.host ?? this.configLoader?.host, 'GetUiComponentService');
      const content = await fs.readFile(filePath, 'utf-8');
      log.debug(`[GetUiComponentService] Story file read successfully (${content.length} chars)`);
      return content;
    } catch (error) {
      log.warn(
        `[GetUiComponentService] Warning: Could not read story file: ${error instanceof Error ? error.message : String(error)}`,
      );
      return `// Could not read file: ${filePath}\n// Error: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
}
