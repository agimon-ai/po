/**
 * Style system configuration types.
 *
 * Two shapes matter here:
 * - `DesignSystemFields` is the RAW shape as written in a `style-system.config.yaml`.
 *   Every field is optional, because any single file may only carry a fragment.
 * - `DesignSystemConfig` is the RESOLVED shape handed to consumers after the
 *   defaults -> preset chain -> project merge. `type` is guaranteed present.
 */

export const MAX_STYLE_SYSTEM_VIEWPORT_DIMENSION = 7680;

export const SUPPORTED_COLOR_SCHEMES = ['light', 'dark', 'automatic'] as const;

export type ColorSchemePreference = (typeof SUPPORTED_COLOR_SCHEMES)[number];

/** Default tags for identifying shared/design system components */
export const DEFAULT_SHARED_COMPONENT_TAGS = ['style-system'];

/** Config file name, used at both workspace root and project level */
export const STYLE_SYSTEM_CONFIG_FILE = 'style-system.config.yaml';

/** Bundler id that marks a project as rendering through React Native */
export const NATIVE_BUNDLER_ID = 'vite-react-native';

export interface StyleSystemViewport {
  /** Browser viewport width in pixels */
  width: number;
  /** Browser viewport height in pixels */
  height: number;
}

/**
 * Fields that may appear in any layer: root `defaults`, a preset, or a project config.
 */
export interface DesignSystemFields {
  role?: 'host' | 'library';
  nativeStoryHost?: string;
  subsystem?: {
    id?: string;
    label?: string;
    principleDocuments?: readonly string[];
    review?: {
      rubric?: readonly { id: string; rule: string; severity?: 'error' | 'warn' }[];
      rubricMode?: 'extend' | 'replace';
      schemes?: readonly ('light' | 'dark')[];
      viewports?: readonly StyleSystemViewport[];
    };
  };
  /** Type of design system (tailwind or shadcn) */
  type?: 'tailwind' | 'shadcn';

  /** Bundler service identifier (e.g., 'vite-react', 'vite-react-native') */
  bundler?: string;

  /** Brand theme key for native rendering (e.g., 'gruu', 'boomlink', 'receiptnote') */
  brand?: string;

  /** Path to native app Unistyles runtime configuration */
  unistylesConfig?: string;

  /** Supported color scheme. Fixed light/dark apps override render requests. */
  colorScheme?: ColorSchemePreference;

  /** Default browser viewport for component screenshots. */
  viewport?: StyleSystemViewport;

  /** Path to tailwind config file */
  tailwindConfig?: string;

  /** Legacy path to a theme provider component with a default export */
  themeProvider?: string;

  /** Path to root component for wrapping rendered components */
  rootComponent?: string;

  /** CSS file paths to include */
  cssFiles?: string[];

  /** Component library path (for shadcn) */
  componentLibrary?: string;

  /** Path to theme CSS file for Tailwind class extraction */
  themePath?: string;

  /**
   * Tags that identify shared/design system components.
   * Workspace-wide tags live at the root config; see `getSharedComponentTags`.
   */
  sharedComponentTags?: string[];
}

/**
 * Resolved design system configuration.
 *
 * Same shape as `DesignSystemFields` except `type` is required, which is enforced
 * once by `finalizeDesignSystemConfig` rather than by any file schema.
 */
export interface DesignSystemConfig extends DesignSystemFields {
  type: 'tailwind' | 'shadcn';
}

/** Resolution result carrying the provenance callers need. */
export interface ResolvedDesignSystemConfig {
  effectiveRole: 'host' | 'library' | 'unresolved';
  /** Merged and validated configuration. */
  config: DesignSystemConfig;
  /** True when the project declares its own `style-system.config.yaml`. */
  hasProjectConfig: boolean;
  /** Absolute path to the project config, when one exists. */
  projectConfigPath?: string;
  /** Preset names applied, root-most first. */
  appliedPresets: string[];
}

/** Configuration for getCssClasses tool custom service override */
export interface GetCssClassesConfig {
  /** Path to custom service module (relative to workspace root) */
  customService?: string;
}

/** Configuration for bundler service override */
export interface BundlerConfig {
  /** Path to custom bundler service module (relative to workspace root) */
  customService?: string;
}

/** A named preset: design system fields plus an optional parent chain. */
export interface PresetConfig extends DesignSystemFields {
  extends?: string | string[];
}

/** Workspace root `style-system.config.yaml`, after parsing. */
export interface StyleSystemRootConfig {
  root: true;
  sharedComponentTags?: string[];
  getCssClasses?: GetCssClassesConfig;
  bundler?: BundlerConfig;
  defaults?: DesignSystemFields;
  presets?: Record<string, PresetConfig>;
}

/** Project level `style-system.config.yaml`, after parsing. */
export interface StyleSystemProjectConfig extends DesignSystemFields {
  extends?: string | string[];
}
