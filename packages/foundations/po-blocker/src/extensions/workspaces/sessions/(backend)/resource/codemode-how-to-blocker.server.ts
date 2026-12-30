import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

/** Code-mode guides are pinned: listed in the system prompt, outside the searchable skill catalog. */
export default definePackageResource((resources) => ({
  name: 'codemode-how-to-blocker',
  description: 'Report and manage operational blockers through the blockers namespace.',
  kind: 'skill' as const,
  pinned: true,
  path: resources.path(import.meta.url, 'src/prompts/codemode-how-to-blocker/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/codemode-how-to-blocker/SKILL.md'),
}));
