import {
  applyTheme,
  BUILTIN_THEMES,
  builtinTheme,
  DEFAULT_THEME,
  parseThemeConfig,
  readThemePreference,
  THEME_STORAGE_KEY,
  type ThemeConfig,
  writeThemePreference,
} from '@agimon-ai/po-theme';
import { Store } from '@tanstack/store';

import { dashboardLogger } from '../lib/dashboardLogger';
import { pluginThemes } from '../lib/pluginRegistry';
import { bindSessionColorScheme } from '../lib/sessionProtocolCommands';

export interface ThemeState {
  /** The name of the theme on the page. */
  name: string;
}

export const themeStore = new Store<ThemeState>({ name: DEFAULT_THEME.name });

/**
 * A copy of the chosen plugin theme, so the first paint can show it before the
 * person's plugins have loaded. It is read back from localStorage, so it is
 * validated like any theme file before it touches the page.
 */
const SNAPSHOT_KEY = `${THEME_STORAGE_KEY}.snapshot`;

/** The themes the appearance page offers: the shipped ones, then those the person's plugins add. */
export function availableThemes(): readonly ThemeConfig[] {
  return [...BUILTIN_THEMES, ...pluginThemes().map((entry) => entry.theme)];
}

function pluginTheme(name: string): ThemeConfig | undefined {
  return pluginThemes().find((entry) => entry.theme.name === name)?.theme;
}

function storage(): Storage | undefined {
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

function readSnapshot(name: string): ThemeConfig | undefined {
  try {
    const raw = storage()?.getItem(SNAPSHOT_KEY);
    const theme = raw ? parseThemeConfig(JSON.parse(raw)) : null;
    return theme?.name === name ? theme : undefined;
  } catch {
    return undefined;
  }
}

/** Remembers a theme by name, plus a validated copy when only a plugin can supply it. */
function remember(theme: ThemeConfig | null): void {
  writeThemePreference(storage(), theme?.name ?? null);
  try {
    if (theme === null || builtinTheme(theme.name)) storage()?.removeItem(SNAPSHOT_KEY);
    else storage()?.setItem(SNAPSHOT_KEY, JSON.stringify(theme));
  } catch (error) {
    // Private mode or a full quota: the theme still applies now, but the next first paint shows the default.
    dashboardLogger.warn('Po could not remember the theme snapshot', { error });
  }
}

function show(theme: ThemeConfig): void {
  applyTheme(theme, document.documentElement);
  themeStore.setState(() => ({ name: theme.name }));
  // Messages carry the scheme on screen, so backend rendering tools draw in the same one.
  bindSessionColorScheme(() => theme.scheme);
}

/**
 * Puts the remembered theme on the page. Called before the first render so
 * the cockpit never flashes the default. A plugin theme comes from its
 * snapshot until the plugins load; a stored name nothing can supply falls back
 * to the default and is forgotten.
 */
export function applyStoredTheme(): void {
  const stored = readThemePreference(storage());
  const theme = (stored === null ? undefined : (builtinTheme(stored) ?? readSnapshot(stored))) ?? DEFAULT_THEME;
  if (stored !== null && theme.name !== stored) remember(null);
  show(theme);
}

/**
 * Settles a remembered plugin theme once the global plugins are installed: the
 * plugin's current colours replace the snapshot, and a theme its plugin no
 * longer ships falls back to the default and is forgotten.
 */
export function reconcileStoredTheme(): void {
  const stored = readThemePreference(storage());
  if (stored === null || builtinTheme(stored)) return;
  const theme = pluginTheme(stored);
  remember(theme ?? null);
  show(theme ?? DEFAULT_THEME);
}

/** Switches the page to a shipped or plugin theme and remembers it. */
export function selectTheme(name: string): void {
  const theme = builtinTheme(name) ?? pluginTheme(name);
  if (theme === undefined) return;
  show(theme);
  remember(theme);
}
