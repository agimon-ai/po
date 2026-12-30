/**
 * OxlintPatternGenerator Utility Tests
 *
 * TESTING PATTERNS:
 * - Test pure functions with various inputs
 * - Cover edge cases and invalid inputs
 * - Verify return values and types
 * - No mocking needed for pure functions
 *
 * CODING STANDARDS:
 * - Use descriptive test names (should...)
 * - Group related tests with nested describe blocks
 * - Test one function per describe block
 * - Include positive and negative test cases
 */

import { describe, expect, it } from 'vitest';
import type { CSSClassesResult } from '../../src/services/CssClasses/types';
import { extractCustomTokenNames, generateRestrictedClassesConfig } from '../../src/utils/OxlintPatternGenerator';

/**
 * Helper to build a CSSClassesResult with color entries
 */
function buildColorResult(classEntries: Array<{ class: string; value: string }>): CSSClassesResult {
  return {
    category: 'colors',
    classes: {
      colors: classEntries,
    },
    totalClasses: classEntries.length,
  };
}

describe('OxlintPatternGenerator', () => {
  describe('extractCustomTokenNames', () => {
    it('should extract unique token names from color classes', () => {
      const cssResult = buildColorResult([
        { class: 'bg-primary', value: '#3b82f6' },
        { class: 'text-primary', value: '#3b82f6' },
        { class: 'border-primary', value: '#3b82f6' },
        { class: 'ring-primary', value: '#3b82f6' },
        { class: 'bg-accent', value: '#f59e0b' },
        { class: 'text-accent', value: '#f59e0b' },
        { class: 'bg-muted', value: '#6b7280' },
        { class: 'text-muted', value: '#6b7280' },
      ]);

      const tokens = extractCustomTokenNames(cssResult);

      expect(tokens).toEqual(['accent', 'muted', 'primary']);
    });

    it('should handle compound token names like muted-foreground', () => {
      const cssResult = buildColorResult([
        { class: 'bg-muted-foreground', value: '#9ca3af' },
        { class: 'text-muted-foreground', value: '#9ca3af' },
        { class: 'bg-destructive', value: '#ef4444' },
      ]);

      const tokens = extractCustomTokenNames(cssResult);

      expect(tokens).toEqual(['destructive', 'muted-foreground']);
    });

    it('should sort tokens alphabetically', () => {
      const cssResult = buildColorResult([
        { class: 'bg-warning', value: '#f59e0b' },
        { class: 'bg-accent', value: '#8b5cf6' },
        { class: 'bg-primary', value: '#3b82f6' },
      ]);

      const tokens = extractCustomTokenNames(cssResult);

      expect(tokens).toEqual(['accent', 'primary', 'warning']);
    });

    it('should return empty array when colors is undefined', () => {
      const cssResult: CSSClassesResult = {
        category: 'colors',
        classes: {},
        totalClasses: 0,
      };

      const tokens = extractCustomTokenNames(cssResult);

      expect(tokens).toEqual([]);
    });

    it('should return empty array when colors is empty', () => {
      const cssResult = buildColorResult([]);

      const tokens = extractCustomTokenNames(cssResult);

      expect(tokens).toEqual([]);
    });

    it('should strip all known utility prefixes', () => {
      const cssResult = buildColorResult([
        { class: 'bg-success', value: '#10b981' },
        { class: 'text-success', value: '#10b981' },
        { class: 'border-success', value: '#10b981' },
        { class: 'ring-success', value: '#10b981' },
        { class: 'fill-success', value: '#10b981' },
        { class: 'stroke-success', value: '#10b981' },
        { class: 'from-success', value: '#10b981' },
        { class: 'via-success', value: '#10b981' },
        { class: 'to-success', value: '#10b981' },
      ]);

      const tokens = extractCustomTokenNames(cssResult);

      expect(tokens).toEqual(['success']);
    });

    it('should handle sidebar prefixed classes without stripping', () => {
      const cssResult = buildColorResult([
        { class: 'bg-sidebar-background', value: 'hsl(0 0% 98%)' },
        { class: 'text-sidebar-foreground', value: 'hsl(240 5% 10%)' },
      ]);

      const tokens = extractCustomTokenNames(cssResult);

      expect(tokens).toEqual(['sidebar-background', 'sidebar-foreground']);
    });
  });

  describe('generateRestrictedClassesConfig', () => {
    it('should generate a valid regex pattern structure', () => {
      const cssResult = buildColorResult([
        { class: 'bg-primary', value: '#3b82f6' },
        { class: 'text-primary', value: '#3b82f6' },
      ]);

      const config = generateRestrictedClassesConfig(cssResult);

      expect(config.patterns).toHaveLength(1);
      expect(config.patterns[0].pattern).toBeDefined();
      expect(config.patterns[0].message).toBeDefined();
    });

    it('should generate pattern that matches default Tailwind colors', () => {
      const cssResult = buildColorResult([{ class: 'bg-primary', value: '#3b82f6' }]);
      const config = generateRestrictedClassesConfig(cssResult);
      const regex = new RegExp(config.patterns[0].pattern);

      // Should match default Tailwind color utilities
      expect(regex.test('bg-red-500')).toBe(true);
      expect(regex.test('text-zinc-100')).toBe(true);
      expect(regex.test('border-slate-900')).toBe(true);
      expect(regex.test('ring-blue-300')).toBe(true);
      expect(regex.test('fill-green-700')).toBe(true);
      expect(regex.test('stroke-purple-400')).toBe(true);
      expect(regex.test('from-amber-200')).toBe(true);
      expect(regex.test('via-cyan-600')).toBe(true);
      expect(regex.test('to-rose-950')).toBe(true);
    });

    it('should generate pattern that matches Tailwind colors with variant prefixes', () => {
      const cssResult = buildColorResult([{ class: 'bg-primary', value: '#3b82f6' }]);
      const config = generateRestrictedClassesConfig(cssResult);
      const regex = new RegExp(config.patterns[0].pattern);

      // Should match with responsive/state variant prefixes
      expect(regex.test('dark:bg-slate-900')).toBe(true);
      expect(regex.test('hover:text-red-600')).toBe(true);
      expect(regex.test('md:bg-zinc-50')).toBe(true);
      expect(regex.test('focus:ring-blue-500')).toBe(true);
    });

    it('should generate pattern that matches Tailwind colors with opacity', () => {
      const cssResult = buildColorResult([{ class: 'bg-primary', value: '#3b82f6' }]);
      const config = generateRestrictedClassesConfig(cssResult);
      const regex = new RegExp(config.patterns[0].pattern);

      expect(regex.test('bg-red-500/50')).toBe(true);
      expect(regex.test('text-blue-300/75')).toBe(true);
    });

    it('should generate pattern that does NOT match custom theme tokens', () => {
      const cssResult = buildColorResult([
        { class: 'bg-primary', value: '#3b82f6' },
        { class: 'text-muted-foreground', value: '#9ca3af' },
        { class: 'border-accent', value: '#f59e0b' },
      ]);
      const config = generateRestrictedClassesConfig(cssResult);
      const regex = new RegExp(config.patterns[0].pattern);

      // Custom tokens should NOT match
      expect(regex.test('bg-primary')).toBe(false);
      expect(regex.test('text-muted-foreground')).toBe(false);
      expect(regex.test('border-accent')).toBe(false);
      expect(regex.test('text-muted')).toBe(false);
      expect(regex.test('bg-success')).toBe(false);
      expect(regex.test('ring-destructive')).toBe(false);
    });

    it('should include custom token names in the message', () => {
      const cssResult = buildColorResult([
        { class: 'bg-primary', value: '#3b82f6' },
        { class: 'text-primary', value: '#3b82f6' },
        { class: 'bg-accent', value: '#f59e0b' },
        { class: 'text-muted', value: '#6b7280' },
      ]);

      const config = generateRestrictedClassesConfig(cssResult);

      expect(config.patterns[0].message).toContain('primary');
      expect(config.patterns[0].message).toContain('accent');
      expect(config.patterns[0].message).toContain('muted');
      expect(config.patterns[0].message).toContain('Use custom theme colors instead');
    });

    it('should return generic message when no custom tokens found', () => {
      const cssResult = buildColorResult([]);

      const config = generateRestrictedClassesConfig(cssResult);

      expect(config.patterns[0].message).toBe('Default Tailwind color is disabled. Use custom theme colors instead.');
    });

    it('should return generic message when colors key is absent', () => {
      const cssResult: CSSClassesResult = {
        category: 'colors',
        classes: {},
        totalClasses: 0,
      };

      const config = generateRestrictedClassesConfig(cssResult);

      expect(config.patterns[0].message).toBe('Default Tailwind color is disabled. Use custom theme colors instead.');
    });

    it('should include all 24 default Tailwind color families in the pattern', () => {
      const cssResult = buildColorResult([]);
      const config = generateRestrictedClassesConfig(cssResult);
      const pattern = config.patterns[0].pattern;

      const expectedFamilies = [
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
      ];

      for (const family of expectedFamilies) {
        expect(pattern).toContain(family);
      }
    });

    it('should include all utility prefixes in the pattern', () => {
      const cssResult = buildColorResult([]);
      const config = generateRestrictedClassesConfig(cssResult);
      const pattern = config.patterns[0].pattern;

      const expectedPrefixes = ['text', 'bg', 'border', 'ring', 'fill', 'stroke', 'from', 'via', 'to'];

      for (const prefix of expectedPrefixes) {
        expect(pattern).toContain(prefix);
      }
    });

    it('should include all shade values in the pattern', () => {
      const cssResult = buildColorResult([]);
      const config = generateRestrictedClassesConfig(cssResult);
      const pattern = config.patterns[0].pattern;

      const expectedShades = ['50', '100', '200', '300', '400', '500', '600', '700', '800', '900', '950'];

      for (const shade of expectedShades) {
        expect(pattern).toContain(shade);
      }
    });
  });
});
