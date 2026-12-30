import { defineMcpTool, type PoMcpPluginContext } from '@agimon-ai/po-core/mcpFacet';

import { createRenameThreadTool } from '../../../../../services/mcpContextTools';

export default defineMcpTool((context: PoMcpPluginContext) => createRenameThreadTool(context));
