import type { VibeLintPlugin } from '@agimon-ai/po-lint';

import { patterns } from './configs/patterns.js';
import { recommended } from './configs/recommended.js';
import { rules } from './rules/registry.js';

export const poWebPlugin: VibeLintPlugin = {
  name: 'po-web',
  rules,
  patterns,
  configs: { recommended },
};
