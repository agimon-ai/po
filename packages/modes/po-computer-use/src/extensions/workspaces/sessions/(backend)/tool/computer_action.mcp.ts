import type { PoHeadlessTool } from '@agimon-ai/po-core/headless';
import { defineRoutedContribution, type PoMcpPluginContext } from '@agimon-ai/po-core/mcpFacet';

import { bindMcpTool } from '../../../../../services/mcpTools';

// Absent when the session publishes no computer-use tool catalog.
export default defineRoutedContribution(
  (context: PoMcpPluginContext): PoHeadlessTool | undefined => bindMcpTool(context, 'computer_action'),
  { cardinality: 'optional' },
);
