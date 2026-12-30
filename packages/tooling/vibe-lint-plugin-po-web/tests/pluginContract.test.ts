import { describe, expect, it } from 'vitest';

import poWebPlugin, {
  poComponentsLayerBoundary,
  poWebLayerBoundary,
  poWebPlugin as namedPlugin,
  noArbitraryStyleValue,
  noCrossFeatureImport,
  noRawThemeColor,
  noUntranslatedJsx,
  noUntranslatedSurfaceCopy,
  patterns,
  preferSharedPrimitive,
  recommended,
  rules,
  webFileNaming,
} from '../src/index.js';

const EXPECTED_RULE_IDS = [
  'no-arbitrary-style-value',
  'no-cross-feature-import',
  'no-raw-theme-color',
  'no-untranslated-jsx',
  'no-untranslated-surface-copy',
  'po-components-layer-boundary',
  'po-web-layer-boundary',
  'prefer-shared-primitive',
  'web-file-naming',
] as const;

/**
 * JSX translation starts at warning severity until each package is translated. prefer-shared-primitive was promoted
 * from warn once its sweep came back clean: no raw button, input, textarea, or
 * select remains in either preset consumer.
 */
const RULE_SEVERITY: Readonly<Record<(typeof EXPECTED_RULE_IDS)[number], 'error' | 'warn'>> = {
  'po-components-layer-boundary': 'error',
  'po-web-layer-boundary': 'error',
  'no-arbitrary-style-value': 'error',
  'no-cross-feature-import': 'error',
  'no-raw-theme-color': 'error',
  'no-untranslated-jsx': 'warn',
  'no-untranslated-surface-copy': 'warn',
  'prefer-shared-primitive': 'error',
  'web-file-naming': 'error',
};

const EXPECTED_PATTERN_IDS = [
  'po-components-components',
  'po-components-icons',
  'po-components-lib',
  'po-components-styles',
  'po-components-theme',
  'po-components-types',
  'po-web-adapters',
  'po-web-bin',
  'po-web-client-app',
  'po-web-client-components',
  'po-web-client-entry',
  'po-web-client-features',
  'po-web-client-lib',
  'po-web-client-routes',
  'po-web-client-stores',
  'po-web-data-types',
  'po-web-exports',
  'po-web-metadata',
  'po-web-services',
  'po-web-tests',
  'po-web-types',
] as const;

describe('Po web plugin contract', () => {
  it('exposes the resolver default as the named plugin', () => {
    expect(poWebPlugin).toBe(namedPlugin);
    expect(poWebPlugin.name).toBe('po-web');
    expect(poWebPlugin.rules).toBe(rules);
    expect(poWebPlugin.patterns).toBe(patterns);
    expect(poWebPlugin.configs).toEqual({ recommended });
  });

  it('publishes the complete deterministic rule set', () => {
    expect(Object.keys(rules).sort()).toEqual([...EXPECTED_RULE_IDS]);
    expect(Object.values(rules)).toEqual([
      poComponentsLayerBoundary,
      poWebLayerBoundary,
      noArbitraryStyleValue,
      noCrossFeatureImport,
      noRawThemeColor,
      noUntranslatedJsx,
      noUntranslatedSurfaceCopy,
      preferSharedPrimitive,
      webFileNaming,
    ]);
    expect(
      Object.values(rules).every(
        ({ check, preflight, rationale, rule }) =>
          typeof check === 'function' && preflight === true && rationale.length > 0 && rule.length > 0,
      ),
    ).toBe(true);
  });

  it('turns every rule on in the recommended preset', () => {
    expect(recommended.rules).toEqual(
      Object.fromEntries(EXPECTED_RULE_IDS.map((ruleId) => [ruleId, RULE_SEVERITY[ruleId]])),
    );
  });

  it('describes every folder of a web package', () => {
    expect(Object.keys(patterns).sort()).toEqual([...EXPECTED_PATTERN_IDS]);
    expect(patterns['po-web-client-features']?.includes).toEqual(['src/web/features/**']);
    expect(patterns['po-web-metadata']?.includes).toContain('playwright.config.ts');
    expect(patterns['po-components-components']?.includes).toEqual(['src/components/**']);
    expect(patterns['po-components-theme']?.includes).toEqual(['src/theme/**', 'themes/**']);
    expect(Object.values(patterns).every(({ description }) => description.length > 0)).toBe(true);
  });
});
