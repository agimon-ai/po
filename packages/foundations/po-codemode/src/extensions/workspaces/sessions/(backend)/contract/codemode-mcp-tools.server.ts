import { defineServiceContract } from '@agimon-ai/po-core/pluginAbi';

import { CODEMODE_MCP_TOOLS_CONTRACT } from '../../../../../services/mcpTools';

/** The session root implements it through `services`. */
export default defineServiceContract(CODEMODE_MCP_TOOLS_CONTRACT);
