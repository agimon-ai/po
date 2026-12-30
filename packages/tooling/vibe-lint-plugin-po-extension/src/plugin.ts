import type { VibeLintPlugin } from '@agimon-ai/po-lint';

import { patterns } from './configs/patterns.js';
import { migration, recommended } from './configs/recommended.js';
import { rules } from './rules/registry.js';

export const poExtensionPlugin: VibeLintPlugin = {
  name: 'po-extension',
  rules,
  patterns,
  configs: { migration, recommended },
};
