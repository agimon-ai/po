/**
 * OxlintPatternGenerator
 *
 * Generates oxlint `tailwindcss/no-restricted-classes` configuration
 * from extracted CSS design tokens. Produces a regex pattern that blocks
 * default Tailwind color utilities and a message listing available
 * custom theme tokens.
 *
 * DESIGN PATTERNS:
 * - Pure functions with no side effects
 * - Single responsibility per function
 * - Functional programming approach
 *
 * CODING STANDARDS:
 * - Export individual functions, not classes
 * - Use descriptive function names with verbs
 * - Add JSDoc comments for complex logic
 * - Keep functions small and focused
 *
 * AVOID:
 * - Side effects (mutating external state)
 * - Stateful logic (use services for state)
 * - External dependencies (keep utilities pure)
 */

import type { CSSClassesResult } from '../services/CssClasses/types';

/**
 * A single pattern entry within the oxlint no-restricted-classes rule
 */
export interface OxlintRestrictedClassPattern {
  pattern: string;
  message: string;
}

/**
 * The full patterns config for the oxlint no-restricted-classes rule
 */
export interface OxlintRestrictedClassesConfig {
  patterns: OxlintRestrictedClassPattern[];
}

/**
 * The 24 default Tailwind CSS color families that should be restricted
 * when a custom theme is in use.
 */
const DEFAULT_TAILWIND_COLOR_FAMILIES = [
  'slate',
  'gray',
  'zinc',
  'neutral',
  'stone',
  'red',
  'orange',
  'amber',
  'yellow',
  'lime',
  'green',
  'emerald',
  'teal',
  'cyan',
  'sky',
  'blue',
  'indigo',
  'violet',
  'purple',
  'fuchsia',
  'pink',
  'rose',
] as const;

/**
 * Tailwind utility prefixes that accept color values
 */
const COLOR_UTILITY_PREFIXES = ['text', 'bg', 'border', 'ring', 'fill', 'stroke', 'from', 'via', 'to'] as const;

/**
 * Standard Tailwind color shade values
 */
const COLOR_SHADES = ['50', '100', '200', '300', '400', '500', '600', '700', '800', '900', '950'] as const;

/**
 * Utility prefixes used when extracting color token names from CSS class names.
 * These are stripped to derive the base token name (e.g., `bg-primary` -> `primary`).
 */
const STRIPPABLE_PREFIXES = ['bg-', 'text-', 'border-', 'ring-', 'fill-', 'stroke-', 'from-', 'via-', 'to-'];

/**
 * Extract unique custom color token base names from a CSSClassesResult.
 *
 * Strips known utility prefixes (bg-, text-, border-, ring-, etc.) from
 * the color class names to derive the semantic token name (e.g., `primary`,
 * `muted-foreground`, `accent`).
 *
 * @param cssResult - The extracted CSS classes result from TailwindCSSClassesService
 * @returns Alphabetically sorted array of unique custom token base names
 *
 * @example
 * ```typescript
 * const result = await service.extractClasses('colors', themePath);
 * const tokens = extractCustomTokenNames(result);
 * // ['accent', 'background', 'destructive', 'muted', 'primary', ...]
 * ```
 */
export function extractCustomTokenNames(cssResult: CSSClassesResult): string[] {
  const colors = cssResult.classes.colors;
  if (!colors || colors.length === 0) {
    return [];
  }

  const tokenNames = new Set<string>();

  for (const entry of colors) {
    const className = entry.class;
    let baseName = className;

    for (const prefix of STRIPPABLE_PREFIXES) {
      if (className.startsWith(prefix)) {
        baseName = className.slice(prefix.length);
        break;
      }
    }

    if (baseName.length > 0) {
      tokenNames.add(baseName);
    }
  }

  return [...tokenNames].sort();
}

/**
 * Generate an oxlint `tailwindcss/no-restricted-classes` config from
 * extracted CSS design tokens.
 *
 * Produces a regex pattern matching default Tailwind color utilities
 * (e.g., `bg-red-500`, `dark:text-zinc-100`) and a human-readable
 * message listing available custom theme tokens.
 *
 * @param cssResult - The extracted CSS classes result from TailwindCSSClassesService
 * @returns Config object suitable for the oxlint rule's `patterns` array
 *
 * @example
 * ```typescript
 * const result = await service.extractClasses('colors', themePath);
 * const config = generateRestrictedClassesConfig(result);
 * // {
 * //   patterns: [{
 * //     pattern: "([a-zA-Z0-9:/_-]*:)?(text|bg|...)-(slate|gray|...)-(50|100|...)(/[0-9]{1,3})?$",
 * //     message: "Default Tailwind color is disabled. Use custom theme colors instead (e.g., primary, accent, muted)."
 * //   }]
 * // }
 * ```
 */
export function generateRestrictedClassesConfig(cssResult: CSSClassesResult): OxlintRestrictedClassesConfig {
  const prefixes = COLOR_UTILITY_PREFIXES.join('|');
  const families = DEFAULT_TAILWIND_COLOR_FAMILIES.join('|');
  const shades = COLOR_SHADES.join('|');

  const pattern = `([a-zA-Z0-9:/_-]*:)?(${prefixes})-(${families})-(${shades})(/[0-9]{1,3})?$`;

  const customTokens = extractCustomTokenNames(cssResult);

  const message =
    customTokens.length > 0
      ? `Default Tailwind color is disabled. Use custom theme colors instead (e.g., ${customTokens.join(', ')}).`
      : 'Default Tailwind color is disabled. Use custom theme colors instead.';

  return {
    patterns: [
      {
        pattern,
        message,
      },
    ],
  };
}
