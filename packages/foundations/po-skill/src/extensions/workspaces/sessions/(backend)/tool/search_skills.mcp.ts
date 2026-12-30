import { defineMcpTool } from '@agimon-ai/po-core/mcpFacet';

import { createSearchSkillsTool } from '../../../../../services/mcpSkillTools';

export default defineMcpTool(createSearchSkillsTool());
