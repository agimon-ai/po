import { NATIVE_THEMES, nativeTheme, type ThemeConfig } from '@agimon-ai/po-theme';
import {
  bindSessionColorScheme,
  isHexTheme,
  allPluginThemes,
  subscribeWebPluginRegistry,
} from '@agimon-ai/po-web-dashboard/core';
import { Store } from '@tanstack/store';
import * as SecureStore from 'expo-secure-store';
import { UnistylesRuntime } from 'react-native-unistyles';

const APPEARANCE_KEY = 'po.appearance';
const PLUGIN_PREFIX = 'theme:';

/**
 * Follow iOS, pin one of the two themes the app ships, or use a theme a plugin on one of the
 * person's computers adds (`theme:<name>`). Kept on this phone only.
 */
export type Appearance = 'system' | 'light' | 'dark' | `theme:${string}`;

const CHOICES: readonly Appearance[] = ['system', 'light', 'dark'];

export const appearanceStore = new Store<Appearance>('system');

/** The plugin themes the phone can draw: it derives its palette from hex colours. */
export function nativePluginThemes(): readonly ThemeConfig[] {
  return allPluginThemes()
    .map((entry) => entry.theme)
    .filter(isHexTheme);
}

/** The scheme a plugin theme replaces in Unistyles, restored before any other choice applies. */
let replaced: 'light' | 'dark' | undefined;
/** What is on screen, so a registry change that leaves the chosen theme alone repaints nothing. */
let appliedKey = '';

function apply(choice: Appearance): void {
  const plugin = choice.startsWith(PLUGIN_PREFIX)
    ? nativePluginThemes().find((theme) => theme.name === choice.slice(PLUGIN_PREFIX.length))
    : undefined;
  const key = plugin ? `${choice}:${JSON.stringify(plugin.tokens)}` : choice;
  if (key === appliedKey) return;
  appliedKey = key;
  if (replaced !== undefined) {
    const scheme = replaced;
    UnistylesRuntime.updateTheme(scheme, () => NATIVE_THEMES[scheme]);
    replaced = undefined;
  }
  if (plugin) {
    UnistylesRuntime.setAdaptiveThemes(false);
    UnistylesRuntime.updateTheme(plugin.scheme, () => nativeTheme(plugin));
    UnistylesRuntime.setTheme(plugin.scheme);
    replaced = plugin.scheme;
    return;
  }
  // A plugin theme whose computer has not connected yet follows iOS until it does; the choice is kept.
  const pinned = choice === 'light' || choice === 'dark' ? choice : undefined;
  UnistylesRuntime.setAdaptiveThemes(pinned === undefined);
  if (pinned !== undefined) UnistylesRuntime.setTheme(pinned);
}

let watching = false;

export function loadAppearance(): void {
  if (!watching) {
    watching = true;
    // Read live: the system choice follows iOS, so messages carry the scheme on screen when they are sent.
    bindSessionColorScheme(() => {
      const name = UnistylesRuntime.themeName;
      return name === 'light' || name === 'dark' ? name : undefined;
    });
    // Computers connect after launch, so a chosen plugin theme applies once its plugin arrives.
    subscribeWebPluginRegistry(() => apply(appearanceStore.state));
  }
  SecureStore.getItemAsync(APPEARANCE_KEY).then(
    (value) => {
      const choice =
        CHOICES.find((entry) => entry === value) ??
        (value?.startsWith(PLUGIN_PREFIX) ? (value as Appearance) : undefined);
      if (choice === undefined) return;
      appearanceStore.setState(() => choice);
      apply(choice);
    },
    // Unreadable means the default, which follows iOS as the app always has.
    () => undefined,
  );
}

export function setAppearance(choice: Appearance): void {
  appearanceStore.setState(() => choice);
  apply(choice);
  SecureStore.setItemAsync(APPEARANCE_KEY, choice).then(
    () => undefined,
    // Applied for this run; an unsaved choice only falls back to following iOS next launch.
    () => undefined,
  );
}
