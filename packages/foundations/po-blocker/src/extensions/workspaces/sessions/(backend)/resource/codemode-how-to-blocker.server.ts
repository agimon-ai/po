import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

/** Code-mode guides are pinned: listed in the system prompt, outside the searchable skill catalog. */
export default definePackageResource((resources) => ({
  name: 'codemode-how-to-blocker',
  description: 'Report and manage operational blockers through the blockers namespace.',
  kind: 'skill' as const,
  pinned: true,
  relations: [
    { kind: 'references' as const, skill: 'codemode-how-to-intelligence' },
    { kind: 'references' as const, skill: 'codemode-how-to-task' },
  ],
  path: resources.path(import.meta.url, 'src/prompts/codemode-how-to-blocker/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/codemode-how-to-blocker/SKILL.md'),
}));
