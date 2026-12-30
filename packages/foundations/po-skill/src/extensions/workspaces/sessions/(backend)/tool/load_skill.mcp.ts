import { defineMcpTool } from '@agimon-ai/po-core/mcpFacet';

import { createLoadSkillTool } from '../../../../../services/mcpSkillTools';

export default defineMcpTool(createLoadSkillTool());
