import type { PoHeadlessTool } from '@agimon-ai/po-core/headless';
import { defineMcpTool, type PoMcpPluginContext } from '@agimon-ai/po-core/mcpFacet';

import { createMcpLsTool } from '../_lib/mcpFileTools';

export default defineMcpTool<PoHeadlessTool['parameters'], PoMcpPluginContext>(createMcpLsTool);
