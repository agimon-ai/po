// @scaffold-generated
import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

export default definePackageResource((resources) => ({
  name: 'codemode-how-to-extensions',
  description:
    'Find workspace extension layers this session has not loaded, and turn one on for this session with the person approving, through the extensions namespace. Use when a task needs a capability a declared but unselected layer offers.',
  // A code-mode guide: listed in the system prompt, outside the searchable catalog.
  pinned: true,
  kind: 'skill' as const,
  path: resources.path(import.meta.url, 'src/prompts/codemode-how-to-extensions/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/codemode-how-to-extensions/SKILL.md'),
}));
