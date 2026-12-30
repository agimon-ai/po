import poNordDark from '../../themes/po-nord-dark.json' with { type: 'json' };
import poOneLight from '../../themes/po-one-light.json' with { type: 'json' };
import type { ThemeConfig } from '../types/theme';
import { parseThemeConfig } from './parse';

function shipped(input: unknown, file: string): ThemeConfig {
  const theme = parseThemeConfig(input);
  if (theme === null) throw new Error(`The shipped theme ${file} is malformed.`);
  return theme;
}

/** The theme the cockpit renders with until a preference says otherwise. */
export const DEFAULT_THEME_NAME = 'po-one-light';

/** The themes this package ships, default first. */
export const BUILTIN_THEMES: readonly ThemeConfig[] = [
  shipped(poOneLight, 'po-one-light.json'),
  shipped(poNordDark, 'po-nord-dark.json'),
];

export const DEFAULT_THEME: ThemeConfig = BUILTIN_THEMES[0];

/** A shipped theme by name, or undefined for a name nothing shipped under. */
export function builtinTheme(name: string): ThemeConfig | undefined {
  return BUILTIN_THEMES.find((theme) => theme.name === name);
}
