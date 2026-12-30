import type { CaptureHooks, CaptureMetadata } from '../../utils/interactionCapture';
import type { Interactions } from '../../utils/interactionPlan';
/**
 * GetUiComponentService Types
 *
 * Type definitions for the GetUiComponentService service.
 */

/**
 * Configuration options for GetUiComponentService.
 *
 * All options are optional. When not provided, values from
 * DEFAULT_GET_UI_COMPONENT_CONFIG are used as fallbacks.
 */
export interface GetUiComponentServiceConfig {
  /** Default story name to render if not specified @default 'Playground' */
  defaultStoryName?: string;
  /** Default dark mode setting for automatic-theme apps @default false */
  defaultDarkMode?: boolean;
  /** Default viewport width @default 1280 */
  defaultWidth?: number;
  /** Default viewport height @default 800 */
  defaultHeight?: number;
}

/**
 * Default configuration values.
 */
export const DEFAULT_GET_UI_COMPONENT_CONFIG: Required<GetUiComponentServiceConfig> = {
  defaultStoryName: 'Playground',
  defaultDarkMode: false,
  defaultWidth: 1280,
  defaultHeight: 800,
};

/**
 * Input parameters for getting a UI component preview.
 *
 * @example
 * ```typescript
 * const input: GetUiComponentInput = {
 *   componentName: 'Button',
 *   appPath: './apps/my-app',
 *   storyName: 'Primary',
 *   darkMode: true,
 * };
 * ```
 */
export interface GetUiComponentInput {
  interactions?: Interactions;
  captureHooks?: CaptureHooks;
  /** The name of the component to capture (e.g., "Button", "Card") */
  componentName: string;
  storyPath?: string;
  storyExport?: string;
  args?: Record<string, unknown>;
  /** App path (relative or absolute) to load design system configuration from */
  appPath: string;
  /** The story name to render (e.g., "Playground", "Default") */
  storyName?: string;
  /** Whether to render the component in dark mode */
  darkMode?: boolean;
  /** Browser viewport width in pixels */
  width?: number;
  /** Browser viewport height in pixels */
  height?: number;
  /** CSS selector to target specific element for screenshot */
  selector?: string;
}

/**
 * Result returned by GetUiComponentService.getComponent().
 */
export interface StoryRenderMetadata extends Partial<CaptureMetadata> {
  toolingVersions?: Record<string, string>;
  storyPath: string;
  storyExport: string;
  componentTitle: string;
  renderHostPath: string;
  resolvedColorScheme: 'light' | 'dark';
  viewport: { width: number; height: number };
  themePath?: string;
  unistylesConfig?: string;
  themeProvider?: string;
  rootComponent?: string;
  cssFiles?: string[];
  bundler?: string;
}
export interface GetUiComponentResult extends StoryRenderMetadata {
  /** Path to the rendered image file */
  imagePath: string;
  /** Image format */
  format: string;
  /** Dimension info */
  dimensions: string;
  /** Path to the story file */
  storyFilePath: string;
  /** Content of the story file */
  storyFileContent: string;
  /** Component title from stories index */
  componentTitle: string;
  /** Available stories for this component */
  availableStories: string[];
  /** The story that was actually rendered */
  renderedStory: string;
  /** Resolved light or dark color scheme used for the screenshot */
  colorScheme: 'light' | 'dark';
  /** Browser viewport used for the screenshot */
  viewport: { width: number; height: number };
}
