import { readFileSync } from 'node:fs';

import {
  applyTheme,
  BUILTIN_THEMES,
  builtinTheme,
  DEFAULT_THEME,
  DEFAULT_THEME_NAME,
  derivedFallback,
  NATIVE_THEMES,
  nativeTheme,
  PALETTE_TOKENS,
  parseThemeConfig,
  readThemePreference,
  THEME_STORAGE_KEY,
  THEME_TOKENS,
  themeCssText,
  themeCssVariables,
  themeVariable,
  writeThemePreference,
} from '@agimon-ai/po-theme';
import { describe, expect, it } from 'vitest';

function luminance(hex: string): number {
  const channels = [1, 3, 5].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16) / 255);
  const linear = channels.map((channel) => (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4));
  return linear[0]! * 0.2126 + linear[1]! * 0.7152 + linear[2]! * 0.0722;
}

describe('shipped themes', () => {
  it('ships the Po Gumlight light palette under the stable default id', () => {
    expect(DEFAULT_THEME_NAME).toBe('po-one-light');
    expect(DEFAULT_THEME.label).toBe('Po Gumlight (light)');
    expect(DEFAULT_THEME.tokens.bg).toBe('#f3e9dc');
    expect(DEFAULT_THEME.tokens.green).toBe('#455d2d');
    expect(DEFAULT_THEME.tokens.selected).toBe('#4b6432');
    expect(builtinTheme('po-one-light')).toBe(DEFAULT_THEME);
    expect(builtinTheme('po-one-dark')).toBeUndefined();
    expect(builtinTheme('nope')).toBeUndefined();
  });
  it.each(BUILTIN_THEMES)('keeps quiet text readable on the $name surfaces', (theme) => {
    for (const foreground of ['text', 'dim', 'faint'] as const) {
      for (const background of ['bg', 'rail', 'panel', 'deep'] as const) {
        const values = [luminance(theme.tokens[foreground]), luminance(theme.tokens[background])];
        const contrast = (Math.max(...values) + 0.05) / (Math.min(...values) + 0.05);
        expect(contrast, `${foreground} on ${background}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
  it('keeps the no-JavaScript palette in sync with the runtime default', () => {
    const css = readFileSync(new URL('../../styles/theme.css', import.meta.url), 'utf8');
    for (const [token, value] of Object.entries(DEFAULT_THEME.tokens)) {
      expect(css).toContain(`${themeVariable(token as (typeof THEME_TOKENS)[number])}: ${value};`);
    }
    expect(css).toContain('font-family: var(--font-sans);');
    expect(css).toContain('font-family: var(--po-font-mono);');
  });

  it.each(BUILTIN_THEMES)('keeps filled actions, selection, failures and gentle asks readable in $name', (theme) => {
    // The resolved native palette, so derived tokens such as on-selected and tint-red are checked as rendered.
    const { colors } = nativeTheme(theme);
    for (const [foreground, background] of [
      ['rail', 'blue'],
      ['rail', 'red'],
      ['rail', 'green'],
      ['on-selected', 'selected'],
      ['red', 'bg'],
      ['red', 'panel'],
      ['red', 'deep'],
      ['red', 'tint-red'],
      ['magenta', 'bg'],
      ['magenta', 'panel'],
      ['magenta', 'deep'],
      ['magenta', 'tint-magenta'],
    ] as const) {
      const values = [luminance(colors[foreground]), luminance(colors[background])];
      const contrast = (Math.max(...values) + 0.05) / (Math.min(...values) + 0.05);
      expect(contrast, `${foreground} on ${background}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('fills the dark primary action with bush green whose derived label stays readable', () => {
    const { colors } = NATIVE_THEMES.dark;
    const [red, green, blue] = [1, 3, 5].map((offset) =>
      Number.parseInt(colors.selected.slice(offset, offset + 2), 16),
    );
    // Bush green: green leads, then warm red/olive, then blue; never the old Nord blue or cool teal-jade.
    expect(green! > red! && red! > blue!, colors.selected).toBe(true);
    const values = [luminance(colors['on-selected']), luminance(colors.selected)];
    expect((Math.max(...values) + 0.05) / (Math.min(...values) + 0.05)).toBeGreaterThanOrEqual(4.5);
  });

  it('has unique names and a complete palette in every theme', () => {
    const names = BUILTIN_THEMES.map((theme) => theme.name);
    expect(new Set(names).size).toBe(names.length);
    for (const theme of BUILTIN_THEMES) {
      for (const token of PALETTE_TOKENS)
        expect(theme.tokens[token], `${theme.name}.${token}`).toMatch(/^#[0-9a-f]{6}$/);
    }
  });
});

describe('parseThemeConfig', () => {
  const valid = { ...DEFAULT_THEME, tokens: { ...DEFAULT_THEME.tokens } };

  it('accepts a complete config and trims values', () => {
    const parsed = parseThemeConfig({ ...valid, tokens: { ...valid.tokens, bg: ' #101010 ' } });
    expect(parsed?.tokens.bg).toBe('#101010');
  });

  it('rejects a missing palette token, a bad name, and a bad scheme', () => {
    const { bg: _bg, ...withoutBg } = valid.tokens;
    expect(parseThemeConfig({ ...valid, tokens: withoutBg })).toBeNull();
    expect(parseThemeConfig({ ...valid, name: 'Not Kebab' })).toBeNull();
    expect(parseThemeConfig({ ...valid, scheme: 'sepia' })).toBeNull();
    expect(parseThemeConfig(null)).toBeNull();
    expect(parseThemeConfig({ ...valid, tokens: { ...valid.tokens, bg: 'url(x)' } })).toBeNull();
  });

  it('accepts colour functions and rejects an empty derived token', () => {
    expect(
      parseThemeConfig({ ...valid, tokens: { ...valid.tokens, deep: 'color-mix(in srgb, #000 50%, #fff)' } }),
    ).not.toBeNull();
    expect(parseThemeConfig({ ...valid, tokens: { ...valid.tokens, 'tint-blue': '' } })).toBeNull();
  });
});

describe('theme variables', () => {
  it('publishes every token, deriving tints and edges a theme leaves out', () => {
    const light = builtinTheme('po-one-light');
    expect(light).toBeDefined();
    const variables = themeCssVariables(light!);
    for (const token of THEME_TOKENS) expect(variables[themeVariable(token)]).toBeTruthy();
    expect(variables['--po-tint-yellow']).toBe(derivedFallback('tint-yellow'));
    expect(variables['--po-tint-yellow']).toContain('var(--po-yellow)');
    expect(variables['--po-edge-red']).toContain('var(--po-border)');
    expect(variables['--po-font-mono']).toContain('JetBrains Mono');
  });

  it('keeps the pinned label colour of the shipped default theme and derives the rest', () => {
    const variables = themeCssVariables(DEFAULT_THEME);
    expect(variables['--po-on-selected']).toBe('#faf4ec');
    expect(variables['--po-tint-magenta']).toBe(derivedFallback('tint-magenta'));
  });

  it('renders a stylesheet rule and applies to a root', () => {
    const css = themeCssText(DEFAULT_THEME);
    expect(css).toContain(':root {');
    expect(css).toContain('color-scheme: light;');
    expect(css).toContain('--po-bg: #f3e9dc;');

    const set: Record<string, string> = {};
    const attributes: Record<string, string> = {};
    const root = {
      style: { setProperty: (name: string, value: string) => (set[name] = value), colorScheme: '' },
      setAttribute: (name: string, value: string) => (attributes[name] = value),
    };
    applyTheme(builtinTheme('po-one-light')!, root);
    expect(set['--po-bg']).toBe('#f3e9dc');
    expect(root.style.colorScheme).toBe('light');
    expect(attributes['data-theme']).toBe('po-one-light');
  });
});

describe('theme preference', () => {
  it('reads, writes and forgets through a storage, swallowing failures', () => {
    const map = new Map<string, string>();
    const storage = {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => void map.set(key, value),
      removeItem: (key: string) => void map.delete(key),
    };
    expect(readThemePreference(storage)).toBeNull();
    writeThemePreference(storage, 'po-nord-dark');
    expect(map.get(THEME_STORAGE_KEY)).toBe('po-nord-dark');
    expect(readThemePreference(storage)).toBe('po-nord-dark');
    writeThemePreference(storage, null);
    expect(readThemePreference(storage)).toBeNull();
    expect(readThemePreference(undefined)).toBeNull();
    const broken = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('denied');
      },
      removeItem: () => {
        throw new Error('denied');
      },
    };
    expect(readThemePreference(broken)).toBeNull();
    expect(() => writeThemePreference(broken, 'x')).not.toThrow();
  });
});
