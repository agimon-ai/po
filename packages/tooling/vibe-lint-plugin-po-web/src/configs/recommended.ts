import type { PluginConfigPreset, Severity } from '@agimon-ai/po-lint';

const rules: Record<string, Severity> = {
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

export const recommended: PluginConfigPreset = { rules };
