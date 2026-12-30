import { ACCENT_TOKENS, PALETTE_TOKENS, type ThemeConfig, type ThemeScheme, type ThemeToken } from '../types/theme';
import { builtinTheme } from './builtinThemes';
import { EDGE_MIX_PERCENT, ON_SELECTED_MIX_PERCENT, TINT_MIX_PERCENT } from './derive';

/*
 * The React Native copy of the web theme. Native styles cannot read CSS
 * custom properties or evaluate color-mix(), so this module resolves the same
 * tokens to plain values. The scales below mirror styles/theme.css by hand
 * (CSS cannot import TypeScript); tests/nativeTheme.test.ts fails when the two
 * drift.
 *
 * ponytail: bundle IBM Plex Sans and JetBrains Mono through expo-font when the
 * native visual review starts; until then the named families fall back to the
 * platform fonts below.
 * ponytail: add a native theme picker later; the shell follows the system
 * scheme between `light` and `dark` for now.
 * ponytail: `--tracking-*` (tracked uppercase micro-labels) is not ported;
 * docs/architecture.md#type bans tracked uppercase on new surfaces.
 * ponytail: `shadow-2xl` is not ported; native surfaces (sheets, modals,
 * headers) draw their own platform shadows.
 */

/** The spacing unit, matching `--spacing: 0.25rem` at a 16px root. */
export const NATIVE_SPACING_BASE = 4;

/** Corner radii in px, matching `--radius-*`. */
export const NATIVE_RADII = { xs: 2, sm: 3, md: 5, lg: 10 } as const;

/**
 * Every radius a native style may name: the retunable `--radius-*` steps, plus
 * Tailwind's hardcoded bare `rounded` (4px) and `rounded-full`.
 */
export const NATIVE_BORDER_RADIUS = { ...NATIVE_RADII, DEFAULT: 4, full: 9999 } as const;

/** The type ramp, matching `--text-*` (px) and `--text-*--line-height` (a multiple of the size). */
export const NATIVE_TYPE_RAMP = {
  '2xs': { size: 9, leading: 1.45 },
  xs: { size: 10, leading: 1.45 },
  sm: { size: 12, leading: 1.45 },
  base: { size: 13, leading: 1.5 },
  lg: { size: 15, leading: 1.4 },
  xl: { size: 18, leading: 1.3 },
  '2xl': { size: 22, leading: 1.25 },
  '3xl': { size: 28, leading: 1.2 },
} as const;

/** Title tracking in em, matching `--text-*--letter-spacing`; steps not listed track at 0. */
export const NATIVE_LETTER_SPACING_EM = { xl: -0.01, '2xl': -0.01, '3xl': -0.01 } as const;

/** Tailwind's `leading-relaxed` multiple, which theme.css does not override. */
export const NATIVE_LEADING_RELAXED = 1.625;

/** Font weights as React Native takes them, matching `font-normal`, `font-medium` and `font-semibold`. */
export const NATIVE_FONT_WEIGHT = { regular: '400', medium: '500', semibold: '600' } as const;

/**
 * Durations in ms and the shared easing curve of `--animate-po-*`. `slide`
 * covers both slide directions; `easing` is the `cubic-bezier()` control points
 * for Reanimated's `Easing.bezier`.
 */
export const NATIVE_MOTION = {
  fade: 140,
  pop: 160,
  rise: 160,
  slide: 180,
  easing: [0.16, 1, 0.3, 1],
} as const;

/** A font as native styles name it: one family, plus the platform font to use until it is bundled. */
export interface NativeFontStack {
  family: string;
  ios: string;
  android: string;
}

/** The sans and mono families of `--font-sans` and `--po-font-mono`, with system fallbacks. */
export const NATIVE_FONT_FAMILY: { readonly sans: NativeFontStack; readonly mono: NativeFontStack } = {
  sans: { family: 'IBM Plex Sans', ios: 'System', android: 'sans-serif' },
  mono: { family: 'JetBrains Mono', ios: 'Menlo', android: 'monospace' },
};

/** The foreground `on-selected` mixes toward, as `white` in derive.ts. */
const ON_SELECTED_BASE = '#ffffff';
const HEX_COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;
const PERCENT = 100;
const CHANNEL_MAX = 255;
/** Rounds px values to hundredths so `18 * -0.01` reads -0.18, not a float tail. */
const PX_PRECISION = 100;

export type NativeColorToken = Exclude<ThemeToken, 'font-mono'>;
export type NativeTypeStep = keyof typeof NATIVE_TYPE_RAMP;
export type NativeNamedTheme = 'dark' | 'light';

export interface PoNativeTheme {
  scheme: ThemeScheme;
  colors: Record<NativeColorToken, string>;
  /** `spacing(n)` is n steps of the 4px base, as Tailwind's `p-n`. */
  spacing: (steps: number) => number;
  borderRadius: typeof NATIVE_BORDER_RADIUS;
  fontSize: Record<NativeTypeStep, number>;
  /** Absolute line heights in px, since native styles take no unitless multiple. */
  lineHeight: Record<NativeTypeStep, number>;
  /** `leading-relaxed` line heights in px, for reading text such as markdown bodies. */
  lineHeightRelaxed: Record<NativeTypeStep, number>;
  /** Letter spacing in px per step; titles track slightly tight, the rest at 0. */
  letterSpacing: Record<NativeTypeStep, number>;
  fontWeight: typeof NATIVE_FONT_WEIGHT;
  fontFamily: typeof NATIVE_FONT_FAMILY;
  motion: typeof NATIVE_MOTION;
}

function hexChannels(hex: string): [number, number, number] {
  if (!HEX_COLOR.test(hex)) throw new Error(`Native themes need hex colours; got "${hex}".`);
  const digits =
    hex.length === 4
      ? hex
          .slice(1)
          .split('')
          .map((digit) => digit + digit)
          .join('')
      : hex.slice(1);
  return [0, 2, 4].map((offset) => Number.parseInt(digits.slice(offset, offset + 2), 16)) as [number, number, number];
}

/**
 * `color-mix(in srgb, first percent%, second)` for hex inputs: a straight
 * per-channel blend, rounded to the nearest 8-bit value.
 */
export function mixHex(first: string, percent: number, second: string): string {
  const weight = percent / PERCENT;
  const a = hexChannels(first);
  const b = hexChannels(second);
  return `#${a
    .map((channel, index) => {
      const mixed = Math.round(channel * weight + b[index]! * (1 - weight));
      return Math.min(CHANNEL_MAX, Math.max(0, mixed)).toString(16).padStart(2, '0');
    })
    .join('')}`;
}

/**
 * A hex colour at `percent` opacity as `#rrggbbaa`: the native form of
 * Tailwind's `/40`-style opacity modifiers.
 */
export function withAlpha(hex: string, percent: number): string {
  const alpha = Math.min(CHANNEL_MAX, Math.max(0, Math.round((percent / PERCENT) * CHANNEL_MAX)));
  const channels = [...hexChannels(hex), alpha];
  return `#${channels.map((channel) => channel.toString(16).padStart(2, '0')).join('')}`;
}

function rampValues(pick: (step: NativeTypeStep) => number): Record<NativeTypeStep, number> {
  const values = {} as Record<NativeTypeStep, number>;
  for (const step of Object.keys(NATIVE_TYPE_RAMP) as NativeTypeStep[]) values[step] = pick(step);
  return values;
}

/** Resolves a web theme config to native values; tokens the theme pins win over the derived mix. */
export function nativeTheme(config: ThemeConfig): PoNativeTheme {
  const pinned = config.tokens as Partial<Record<ThemeToken, string>>;
  const colors = {} as Record<NativeColorToken, string>;
  for (const token of PALETTE_TOKENS) colors[token] = config.tokens[token];
  const resolve = (token: NativeColorToken, fallback: () => string): void => {
    colors[token] = pinned[token] ?? fallback();
  };
  for (const accent of ACCENT_TOKENS) {
    resolve(`tint-${accent}`, () => mixHex(colors[accent], TINT_MIX_PERCENT, colors.panel));
  }
  for (const accent of ACCENT_TOKENS) {
    resolve(`edge-${accent}`, () => mixHex(colors[accent], EDGE_MIX_PERCENT, colors.border));
  }
  resolve('on-selected', () => mixHex(colors.selected, ON_SELECTED_MIX_PERCENT, ON_SELECTED_BASE));

  return {
    scheme: config.scheme,
    colors,
    spacing: (steps) => steps * NATIVE_SPACING_BASE,
    borderRadius: NATIVE_BORDER_RADIUS,
    fontSize: rampValues((step) => NATIVE_TYPE_RAMP[step].size),
    lineHeight: rampValues((step) => Math.round(NATIVE_TYPE_RAMP[step].size * NATIVE_TYPE_RAMP[step].leading)),
    lineHeightRelaxed: rampValues((step) => Math.round(NATIVE_TYPE_RAMP[step].size * NATIVE_LEADING_RELAXED)),
    letterSpacing: rampValues((step) => {
      const em = (NATIVE_LETTER_SPACING_EM as Partial<Record<NativeTypeStep, number>>)[step] ?? 0;
      return Math.round(NATIVE_TYPE_RAMP[step].size * em * PX_PRECISION) / PX_PRECISION;
    }),
    fontWeight: NATIVE_FONT_WEIGHT,
    fontFamily: NATIVE_FONT_FAMILY,
    motion: NATIVE_MOTION,
  };
}

function shippedNative(name: string): PoNativeTheme {
  const theme = builtinTheme(name);
  if (theme === undefined) throw new Error(`The shipped theme ${name} is missing.`);
  return nativeTheme(theme);
}

/** The native themes by the names the native shell registers: `dark` and `light`. */
export const NATIVE_THEMES: Readonly<Record<NativeNamedTheme, PoNativeTheme>> = {
  dark: shippedNative('po-nord-dark'),
  light: shippedNative('po-one-light'),
};
