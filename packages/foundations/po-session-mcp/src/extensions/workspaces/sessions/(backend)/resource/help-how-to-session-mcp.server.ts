import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
// @scaffold-generated
import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

export default definePackageResource((resources) => ({
  name: 'help-how-to-session-mcp',
  description:
    'Maintain @agimon-ai/po-session-mcp: the Session MCP server that lets outside MCP clients use the tools of one session.',
  when: PO_HELP_WHEN,
  kind: 'skill' as const,
  path: resources.path(import.meta.url, 'src/prompts/help-how-to-session-mcp/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/help-how-to-session-mcp/SKILL.md'),
}));
