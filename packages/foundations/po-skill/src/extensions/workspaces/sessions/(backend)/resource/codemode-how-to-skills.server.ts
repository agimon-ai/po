// @scaffold-generated
import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

export default definePackageResource((resources) => ({
  name: 'codemode-how-to-skills',
  description:
    'Search and load any skill by name through the skills namespace: the listed ones, the rest of the active catalog, and skills of unselected domains. Use before a task that a skill may cover.',
  // A code-mode guide: listed in the system prompt, outside the searchable catalog.
  pinned: true,
  kind: 'skill' as const,
  path: resources.path(import.meta.url, 'src/prompts/codemode-how-to-skills/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/codemode-how-to-skills/SKILL.md'),
}));
