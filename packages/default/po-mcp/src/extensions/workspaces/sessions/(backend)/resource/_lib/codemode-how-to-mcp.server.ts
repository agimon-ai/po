import { EMPTY_PACKAGE_RESOURCE, type PoPackageResource } from '@agimon-ai/po-core/serverPlugin';

import { mcpCatalogSummary, mcpCatalogText } from '../../../../../../services/mcpNamespace';
import type { McpServerScope } from '../../_lib/serverRoot';

const SKILL = 'src/prompts/codemode-how-to-mcp/SKILL.md';

/** Always active: code mode is always available, so its guidance is not Help-gated. */
export const codemodeHowToMcp = (
  root: Pick<McpServerScope, 'sessionTools'>,
  resources: PoPackageResource = EMPTY_PACKAGE_RESOURCE,
) => ({
  name: 'codemode-how-to-mcp',
  // A getter: the host reads the description on every prompt build, so it names the servers connected right now.
  // Without the names the agent cannot tell a task needs MCP, and never loads this skill.
  get description() {
    const summary = mcpCatalogSummary(root.sessionTools.snapshot());
    return summary === undefined
      ? 'Call tools on the MCP servers the person configured. No MCP server exposes tools in this session yet. Use mcp.servers() if advertised to find on-demand servers.'
      : `Call the person's MCP servers from exec. Connected: ${summary}. Use when a task involves one of these services.`;
  },
  kind: 'skill' as const,
  pinned: true,
  path: resources.path(import.meta.url, SKILL),
  liveSkill: (text: string) => catalog(root, text.split(CATALOG_HEADING)[0]!),
  read: async () => catalog(root, await resources.read(import.meta.url, SKILL)),
});

const CATALOG_HEADING = '\n\n## Servers and tools in this session\n\n';
const catalog = (root: Pick<McpServerScope, 'sessionTools'>, text: string) =>
  text.trimEnd() + CATALOG_HEADING + mcpCatalogText(root.sessionTools.snapshot()) + '\n';
