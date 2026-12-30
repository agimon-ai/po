import { defineMcpTool, type PoMcpPluginContext } from '@agimon-ai/po-core/mcpFacet';

import { bindMcpTool } from '../../../../../services/mcpTools';

export default defineMcpTool((context: PoMcpPluginContext) => bindMcpTool(context, 'complete_plan'));
