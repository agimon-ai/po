import { defineMcpTool, type PoMcpPluginContext } from '@agimon-ai/po-core/mcpFacet';

import { bindCodemodeMcpTool } from '../../../../../services/mcpTools';

export default defineMcpTool((context: PoMcpPluginContext) => bindCodemodeMcpTool(context, 'discover'));
