import { defineServiceContract } from '@agimon-ai/po-core/pluginAbi';

import { MCP_SKILLS_CONTRACT } from '../../../../../services/mcpSkills';

/** The session root implements it through `services`. */
export default defineServiceContract(MCP_SKILLS_CONTRACT);
