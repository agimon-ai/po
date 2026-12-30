import { defineMcpTool, type PoMcpPluginContext } from '@agimon-ai/po-core/mcpFacet';

import { createShowSessionTool } from '../../../../../services/mcpContextTools';

export default defineMcpTool((context: PoMcpPluginContext) => createShowSessionTool(context));
