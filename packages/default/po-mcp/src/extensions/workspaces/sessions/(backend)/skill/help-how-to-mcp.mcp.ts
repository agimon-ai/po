import { defineMcpSkill, type PoMcpPluginContext } from '@agimon-ai/po-core/mcpFacet';
import { PO_PACKAGE_RESOURCE_SERVICE, type PoPackageResource } from '@agimon-ai/po-core/serverPlugin';

export default defineMcpSkill((context: PoMcpPluginContext) => ({
  name: 'help-how-to-mcp',
  description:
    'Use Po Pi MCP to inspect domain-scoped servers, authenticate, reload configuration, and troubleshoot tool availability.',
  read: () =>
    Promise.resolve(
      context.services
        .get<PoPackageResource>(PO_PACKAGE_RESOURCE_SERVICE)
        ?.read(import.meta.url, 'src/prompts/help-how-to-mcp/SKILL.md') ?? '',
    ),
}));
