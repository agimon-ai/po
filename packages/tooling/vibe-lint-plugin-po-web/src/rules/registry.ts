import type { SyncRuleDefinition as RuleDefinition } from '@agimon-ai/po-lint';

import { poComponentsLayerBoundary } from './componentLibrary.js';
import { webFileNaming } from './conventions.js';
import { noCrossFeatureImport } from './features.js';
import { noUntranslatedJsx, noUntranslatedSurfaceCopy } from './i18n.js';
import { poWebLayerBoundary } from './layers.js';
import { preferSharedPrimitive } from './primitives.js';
import { noArbitraryStyleValue, noRawThemeColor } from './theming.js';

export const rules: Record<string, RuleDefinition> = {
  'po-components-layer-boundary': poComponentsLayerBoundary,
  'po-web-layer-boundary': poWebLayerBoundary,
  'no-arbitrary-style-value': noArbitraryStyleValue,
  'no-cross-feature-import': noCrossFeatureImport,
  'no-raw-theme-color': noRawThemeColor,
  'no-untranslated-jsx': noUntranslatedJsx,
  'no-untranslated-surface-copy': noUntranslatedSurfaceCopy,
  'prefer-shared-primitive': preferSharedPrimitive,
  'web-file-naming': webFileNaming,
};
