/**
 * Style system configuration.
 *
 * Configuration lives in `style-system.config.yaml` files: one at the workspace
 * root holding shared defaults and named presets, and one per project holding
 * only what is genuinely local.
 *
 * The free functions below are thin delegates over a lazily constructed loader, so
 * existing call sites keep working while cache lifetime becomes controllable.
 */

import {
  type BundlerConfig,
  type DesignSystemConfig,
  DEFAULT_SHARED_COMPONENT_TAGS,
  type GetCssClassesConfig,
  type ResolvedDesignSystemConfig,
} from './types';
import { StyleSystemConfigLoader } from './StyleSystemConfigLoader';

export { StyleSystemConfigLoader } from './StyleSystemConfigLoader';
export { finalizeDesignSystemConfig, flattenPresetChain, mergeDesignSystemFields } from './mergeDesignSystemFields';
export { parseOrThrow, styleSystemProjectConfigSchema, styleSystemRootConfigSchema } from './schema';
export { readExpoColorScheme, resolveStyleSystemThemePath } from './themePath';
export {
  DEFAULT_SHARED_COMPONENT_TAGS,
  MAX_STYLE_SYSTEM_VIEWPORT_DIMENSION,
  NATIVE_BUNDLER_ID,
  STYLE_SYSTEM_CONFIG_FILE,
  SUPPORTED_COLOR_SCHEMES,
} from './types';
export type {
  BundlerConfig,
  ColorSchemePreference,
  DesignSystemConfig,
  DesignSystemFields,
  GetCssClassesConfig,
  PresetConfig,
  ResolvedDesignSystemConfig,
  StyleSystemProjectConfig,
  StyleSystemRootConfig,
  StyleSystemViewport,
} from './types';

let defaultLoader: StyleSystemConfigLoader | null = null;

function getDefaultLoader(): StyleSystemConfigLoader {
  defaultLoader ??= new StyleSystemConfigLoader();
  return defaultLoader;
}

/** Drop all cached config state. Test and long-lived-process seam. */
export function resetStyleSystemConfigCache(): void {
  defaultLoader?.invalidate();
  defaultLoader = null;
}

/** Resolve a project's design system configuration. */
export async function getAppDesignSystemConfig(appPath: string): Promise<DesignSystemConfig> {
  const resolved = await getDefaultLoader().resolveProject(appPath);
  return resolved.config;
}

/** Resolve a project's configuration together with its provenance. */
export async function resolveAppDesignSystemConfig(appPath: string): Promise<ResolvedDesignSystemConfig> {
  return getDefaultLoader().resolveProject(appPath);
}

/** True when the project declares its own style-system.config.yaml. */
export async function hasStyleSystemProjectConfig(appPath: string): Promise<boolean> {
  try {
    const resolved = await getDefaultLoader().resolveProject(appPath);
    return resolved.hasProjectConfig;
  } catch {
    return false;
  }
}

/** Workspace-wide tags that identify shared/design system components. */
export async function getSharedComponentTags(): Promise<string[]> {
  const root = await getDefaultLoader().loadRoot();
  return root.sharedComponentTags ?? DEFAULT_SHARED_COMPONENT_TAGS;
}

/** Workspace-wide getCssClasses service override, when configured. */
export async function getGetCssClassesConfig(): Promise<GetCssClassesConfig | undefined> {
  const root = await getDefaultLoader().loadRoot();
  return root.getCssClasses;
}

/** Workspace-wide bundler service override, when configured. */
export async function getBundlerConfig(): Promise<BundlerConfig | undefined> {
  const root = await getDefaultLoader().loadRoot();
  return root.bundler;
}
