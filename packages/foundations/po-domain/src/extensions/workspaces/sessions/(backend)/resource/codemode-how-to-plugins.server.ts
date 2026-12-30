// @scaffold-generated
import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

export default definePackageResource((resources) => ({
  name: 'codemode-how-to-plugins',
  description:
    'Search the plugin catalog for skills, MCP servers and hooks the session has not selected, and turn one on for this session with the person approving, through the plugins namespace. Use when a task needs a capability no active plugin offers.',
  // A code-mode guide: listed in the system prompt, outside the searchable catalog.
  pinned: true,
  kind: 'skill' as const,
  path: resources.path(import.meta.url, 'src/prompts/codemode-how-to-plugins/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/codemode-how-to-plugins/SKILL.md'),
}));
