import type { SyncRuleDefinition as RuleDefinition } from '@agimon-ai/po-lint';

import { formatBuiltinGuidance } from './builtinGuidance.js';
import { nodeDiInventory } from './edgePortable.js';

export const noDirectNodeBuiltins: RuleDefinition = {
  preflight: true,
  rule: 'Runtime sources use injected platform services or Web standards instead of Node built-ins',
  rationale: 'Runtime code must work across hosts without direct Node built-in imports.',
  check(filePath, configRoot) {
    const inventory = nodeDiInventory(filePath, configRoot);
    if (!inventory) return null;
    const { builtins: sorted } = inventory;
    if (!sorted.length) return null;
    return `Direct Node built-ins: ${sorted.join(', ')}. Use ${formatBuiltinGuidance(sorted)}.`;
  },
};
