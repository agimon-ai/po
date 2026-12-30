import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

export default definePackageResource((resources) => ({
  name: 'help-how-to-mcp',
  description:
    'Inspect domain-scoped MCP servers, authenticate, reload configuration, and troubleshoot tool availability.',
  when: PO_HELP_WHEN,
  pinned: true,
  kind: 'skill' as const,
  path: resources.path(import.meta.url, 'src/prompts/help-how-to-mcp/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/help-how-to-mcp/SKILL.md'),
}));
