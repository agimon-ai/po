/**
 * style-system - Public API
 *
 * DESIGN PATTERNS:
 * - Barrel export pattern for clean public API
 * - Named exports only (no default exports)
 * - Organized by module type (server, types, transports)
 *
 * CODING STANDARDS:
 * - Export only public-facing interfaces and classes
 * - Group related exports with comments
 * - Use explicit named exports (no wildcard exports)
 * - Keep in sync with module structure
 *
 * AVOID:
 * - Default exports (use named exports)
 * - Wildcard exports (be explicit)
 * - Exporting internal implementation details
 * - Mixing CLI and library concerns
 */

// Container
export { createContainer, createStyleSystemModule, STYLE_SYSTEM_TYPES } from './container';
export type { StyleSystemModuleOptions } from './container';

// Host DI contracts
export {
  makeStyleSystemHostLayer,
  requireStyleSystemHost,
  StyleSystemFileSystem,
  StyleSystemOs,
  StyleSystemPath,
} from './services/host';
export type {
  StyleSystemDirEntry,
  StyleSystemFileStats,
  StyleSystemFileSystemService,
  StyleSystemHost,
  StyleSystemHostTag,
  StyleSystemMcpTransportService,
  StyleSystemOsService,
  StyleSystemParsedPath,
  StyleSystemPathService,
  StyleSystemStdioHandle,
  StyleSystemThumbnailResult,
  StyleSystemThumbnailService,
} from './services/host';

// Config
export {
  getAppDesignSystemConfig,
  getSharedComponentTags,
  MAX_STYLE_SYSTEM_VIEWPORT_DIMENSION,
  hasStyleSystemProjectConfig,
  resetStyleSystemConfigCache,
  resolveAppDesignSystemConfig,
  resolveStyleSystemThemePath,
  StyleSystemConfigLoader,
} from './config';
export type { DesignSystemConfig, ResolvedDesignSystemConfig } from './config';

// Server
export { createServer } from './server';

// Services
export { ComponentRendererService } from './services/ComponentRendererService';
export { GetUiComponentService } from './services/GetUiComponentService';
export { StoriesIndexService } from './services/StoriesIndexService';
export {
  StoryPreviewService,
  type StoryPreviewIdentity,
  type StoryPreviewInput,
  type StoryPreviewResult,
  type StoryPreviewServiceOptions,
} from './services/StoryPreviewService';
export { ThemeService } from './services/ThemeService';

// BundlerService
export {
  BaseBundlerService,
  createDefaultBundlerService,
  createBundlerChildLauncher,
  ChildBundlerService,
  type BundlerChildLauncher,
  getBundlerService,
  getBundlerServiceFromConfig,
  ViteReactBundlerService,
  ViteReactNativeBundlerService,
} from './services/BundlerService';

// CSS Classes services
export {
  BaseCSSClassesService,
  CSSClassesServiceFactory,
  DEFAULT_STYLE_SYSTEM_CONFIG,
  TailwindCSSClassesService,
} from './services/CssClasses';
export type { CSSClassCategory, CSSClassesResult, CSSClassValue, StyleSystemConfig } from './services/CssClasses';

// Helpers
export { extractCustomTokenNames, generateRestrictedClassesConfig } from './utils/OxlintPatternGenerator';
export type { OxlintRestrictedClassesConfig, OxlintRestrictedClassPattern } from './utils/OxlintPatternGenerator';

// Tools
export { GetCSSClassesTool } from './tools/GetCSSClassesTool';
export { GetComponentVisualTool } from './tools/GetComponentVisualTool';
export { ListAppComponentsTool } from './tools/ListAppComponentsTool';
export { ListThemesTool } from './tools/ListThemesTool';
export { ListSharedComponentsTool } from './tools/ListSharedComponentsTool';
// Transports
export { StdioTransportHandler } from './transports/stdio';
// Types
export type * from './types';

// Warm hosts (po-style-system) launch the screenshot browser the same way the CLI does.
export { withRenderSlot, type RenderSlotOptions, type RenderSlotPriority } from './utils/renderSlots';
export {
  encodeStoryThumbnail,
  STORY_THUMBNAIL_HEIGHT,
  STORY_THUMBNAIL_WEBP_QUALITY,
  STORY_THUMBNAIL_WIDTH,
  type EncodedStoryThumbnail,
  type EncodeStoryThumbnailOptions,
} from './utils/thumbnail';
export { type BrowserLease, launchBrowserWithFallback, probeInteractionCoverage } from './utils/screenshot';
export { createStoryBrowser } from './utils/storyBrowser';
export {
  createWarmStoryRenderer,
  WARM_RENDERER_TOOLS,
  type WarmRendererResult,
  type WarmRendererToolName,
  type WarmStoryRenderer,
} from './services/WarmStoryRenderer';
export { resolveToolingVersions, STYLE_SYSTEM_VERSION, type ToolingVersions } from './metadata';
export type { InteractionCaptureProvider, InteractionFrame, CaptureMetadata } from './utils/interactionCapture';
export type { InteractionPlan, Interactions, InteractionStep } from './utils/interactionPlan';
