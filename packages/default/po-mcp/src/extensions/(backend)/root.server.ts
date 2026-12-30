import { defineRoot } from '@agimon-ai/po-core/pluginAbi';

import { buildMcpHostRoot } from './_lib/hostRoot';

export default defineRoot(buildMcpHostRoot, { id: '@agimon-ai/po-mcp/host', exclusive: true });
