import { defineRoutedContribution } from '@agimon-ai/po-core/pluginAbi';

import { bindMcpSkills } from '../../../../../services/mcpSkills';

export default defineRoutedContribution(bindMcpSkills, { cardinality: 'many' });
