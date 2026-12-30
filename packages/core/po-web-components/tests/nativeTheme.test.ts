import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ACCENT_TOKENS,
  builtinTheme,
  CHIP_TONES,
  DERIVED_TOKENS,
  DOT_TONES,
  mixHex,
  NATIVE_BORDER_RADIUS,
  NATIVE_LETTER_SPACING_EM,
  NATIVE_MOTION,
  NATIVE_RADII,
  NATIVE_SPACING_BASE,
  NATIVE_THEMES,
  NATIVE_TYPE_RAMP,
  nativeTheme,
  PALETTE_TOKENS,
  STATUS_TONES,
  type ThemeConfig,
  withAlpha,
} from '@agimon-ai/po-theme';
import { describe, expect, it } from 'vitest';

import * as tone from '../src/types/tone';

const root = fileURLToPath(new URL('..', import.meta.url));
const css = fs.readFileSync(path.join(root, 'styles', 'theme.css'), 'utf8');
const REM_PX = 16;

/** Every `--name: value;` declaration in theme.css whose name starts with the prefix. */
function cssDeclarations(prefix: string): Map<string, string> {
  const declarations = new Map<string, string>();
  for (const match of css.matchAll(/--([a-z0-9-]+):\s*([^;]+);/g)) {
    if (match[1]!.startsWith(prefix)) declarations.set(match[1]!, match[2]!.trim());
  }
  return declarations;
}

describe('native theme scales mirror theme.css', () => {
  it('matches every type ramp size and line height', () => {
    const text = cssDeclarations('text-');
    const cssSteps = [...text.keys()].filter((name) => !name.includes('--')).map((name) => name.slice('text-'.length));
    expect(cssSteps.sort()).toEqual(Object.keys(NATIVE_TYPE_RAMP).sort());
    for (const [step, { size, leading }] of Object.entries(NATIVE_TYPE_RAMP)) {
      expect(text.get(`text-${step}`), step).toBe(`${String(size)}px`);
      expect(Number(text.get(`text-${step}--line-height`)), step).toBe(leading);
    }
  });

  it('matches every corner radius', () => {
    const radii = cssDeclarations('radius-');
    // Petals are elliptical CSS shapes for the web play control. React Native radii are plain numbers.
    for (const name of radii.keys()) if (name.startsWith('radius-petal-')) radii.delete(name);
    expect([...radii.keys()].map((name) => name.slice('radius-'.length)).sort()).toEqual(
      Object.keys(NATIVE_RADII).sort(),
    );
    for (const [step, px] of Object.entries(NATIVE_RADII)) {
      expect(radii.get(`radius-${step}`), step).toBe(`${String(px)}px`);
    }
  });

  it('matches the spacing base', () => {
    const spacing = cssDeclarations('spacing').get('spacing');
    expect(spacing).toMatch(/^[\d.]+rem$/);
    expect(Number.parseFloat(spacing!) * REM_PX).toBe(NATIVE_SPACING_BASE);
  });

  it('matches every title letter spacing', () => {
    const tracked = [...cssDeclarations('text-').entries()].filter(([name]) => name.endsWith('--letter-spacing'));
    expect(tracked.map(([name]) => name.slice('text-'.length, -'--letter-spacing'.length)).sort()).toEqual(
      Object.keys(NATIVE_LETTER_SPACING_EM).sort(),
    );
    for (const [name, value] of tracked) {
      const step = name.slice('text-'.length, -'--letter-spacing'.length) as keyof typeof NATIVE_LETTER_SPACING_EM;
      expect(value, step).toBe(`${String(NATIVE_LETTER_SPACING_EM[step])}em`);
    }
  });

  it('matches every animation duration and the shared easing curve', () => {
    const animations = cssDeclarations('animate-po-');
    const durations: Record<string, number> = {
      fade: NATIVE_MOTION.fade,
      pop: NATIVE_MOTION.pop,
      rise: NATIVE_MOTION.rise,
      'slide-right': NATIVE_MOTION.slide,
      'slide-left': NATIVE_MOTION.slide,
      'slide-up': NATIVE_MOTION.slide,
    };
    for (const [name, ms] of Object.entries(durations)) {
      expect(animations.get(`animate-po-${name}`), name).toMatch(new RegExp(`^po-${name} ${String(ms)}ms `));
    }
    const curves = new Set(
      [...animations.values()].flatMap((value) => [...value.matchAll(/cubic-bezier\(([^)]+)\)/g)].map((m) => m[1]!)),
    );
    expect([...curves].map((curve) => curve.split(',').map(Number))).toEqual([[...NATIVE_MOTION.easing]]);
  });
});

describe('withAlpha', () => {
  it('appends the opacity as an 8-bit alpha channel', () => {
    expect(withAlpha('#98be65', 40)).toBe('#98be6566');
    expect(withAlpha('#98be65', 50)).toBe('#98be6580');
    expect(withAlpha('#98be65', 60)).toBe('#98be6599');
    expect(withAlpha('#98be65', 70)).toBe('#98be65b3');
    expect(withAlpha('#FFF', 100)).toBe('#ffffffff');
    expect(withAlpha('#000000', 0)).toBe('#00000000');
  });

  it('rejects colours it cannot read', () => {
    expect(() => withAlpha('rgb(0 0 0)', 50)).toThrow(Error);
  });
});

describe('native tone vocabularies', () => {
  it('re-exports the shared tone arrays unchanged', () => {
    expect(CHIP_TONES).toBe(tone.CHIP_TONES);
    expect(DOT_TONES).toBe(tone.DOT_TONES);
    expect(STATUS_TONES).toBe(tone.STATUS_TONES);
  });
});

describe('mixHex', () => {
  it('blends in sRGB like color-mix', () => {
    expect(mixHex('#ffffff', 50, '#000000')).toBe('#808080');
    expect(mixHex('#ff0000', 100, '#0000ff')).toBe('#ff0000');
    expect(mixHex('#ff0000', 0, '#0000ff')).toBe('#0000ff');
    expect(mixHex('#fff', 16, '#000')).toBe('#292929');
  });

  it('rejects colours it cannot blend', () => {
    expect(() => mixHex('rgb(0 0 0)', 50, '#000000')).toThrow(Error);
  });
});

describe('nativeTheme', () => {
  it('names the themes light and dark from the shipped Po Gumlight and Po Bushnight configs', () => {
    expect(Object.keys(NATIVE_THEMES).sort()).toEqual(['dark', 'light']);
    expect(NATIVE_THEMES.dark.scheme).toBe('dark');
    expect(NATIVE_THEMES.light.scheme).toBe('light');
    expect(NATIVE_THEMES.dark.colors.bg).toBe(builtinTheme('po-nord-dark')!.tokens.bg);
    expect(NATIVE_THEMES.light.colors.bg).toBe(builtinTheme('po-one-light')!.tokens.bg);
  });

  it('resolves every colour token except the font to a hex value', () => {
    const colorTokens = [...PALETTE_TOKENS, ...DERIVED_TOKENS.filter((token) => token !== 'font-mono')].sort();
    for (const theme of Object.values(NATIVE_THEMES)) {
      expect(Object.keys(theme.colors).sort()).toEqual(colorTokens);
      for (const [token, value] of Object.entries(theme.colors)) expect(value, token).toMatch(/^#[0-9a-f]{6}$/i);
    }
  });

  it('keeps pinned tokens and derives the rest with the derive.ts percentages', () => {
    const light = builtinTheme('po-one-light')!;
    const { colors } = NATIVE_THEMES.light;
    expect(colors['on-selected']).toBe(light.tokens['on-selected']);
    expect(colors['tint-blue']).toBe(mixHex(light.tokens.blue, 16, light.tokens.panel));
    expect(colors['edge-blue']).toBe(mixHex(light.tokens.blue, 40, light.tokens.border));
  });

  it('derives on-selected toward white when a theme does not pin it', () => {
    const base = builtinTheme('po-one-light')!;
    const tokens = { ...base.tokens };
    delete tokens['on-selected'];
    const theme: ThemeConfig = { ...base, tokens };
    expect(nativeTheme(theme).colors['on-selected']).toBe(mixHex(base.tokens.selected, 12, '#ffffff'));
    for (const accent of ACCENT_TOKENS) expect(nativeTheme(theme).colors[`tint-${accent}`]).toMatch(/^#/);
  });

  it('exposes spacing, radii, type and font families', () => {
    const theme = NATIVE_THEMES.light;
    expect(theme.spacing(0)).toBe(0);
    expect(theme.spacing(3)).toBe(12);
    expect(theme.borderRadius).toEqual({ xs: 2, sm: 3, md: 5, lg: 10, DEFAULT: 4, full: 9999 });
    expect(theme.borderRadius).toBe(NATIVE_BORDER_RADIUS);
    expect(NATIVE_RADII).toEqual({ xs: 2, sm: 3, md: 5, lg: 10 });
    expect(theme.fontSize.base).toBe(13);
    expect(theme.fontSize['2xs']).toBe(9);
    expect(theme.fontSize['3xl']).toBe(28);
    expect(theme.lineHeight.base).toBe(20);
    expect(theme.lineHeight['3xl']).toBe(34);
    expect(theme.lineHeightRelaxed.base).toBe(21);
    expect(theme.lineHeightRelaxed.sm).toBe(20);
    expect(theme.letterSpacing.xl).toBe(-0.18);
    expect(theme.letterSpacing['2xl']).toBe(-0.22);
    expect(theme.letterSpacing['3xl']).toBe(-0.28);
    expect(theme.letterSpacing.base).toBe(0);
    expect(theme.fontWeight).toEqual({ regular: '400', medium: '500', semibold: '600' });
    expect(theme.motion).toEqual({ fade: 140, pop: 160, rise: 160, slide: 180, easing: [0.16, 1, 0.3, 1] });
    expect(theme.fontFamily.sans.family).toBe('IBM Plex Sans');
    expect(theme.fontFamily.mono.family).toBe('JetBrains Mono');
    expect(theme.fontFamily.mono.ios).toBeTruthy();
    expect(theme.fontFamily.mono.android).toBeTruthy();
  });
});
