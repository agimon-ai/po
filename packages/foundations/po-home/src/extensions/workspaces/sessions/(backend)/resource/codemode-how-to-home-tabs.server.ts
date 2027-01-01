import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

/** Code-mode guides are pinned: listed in the system prompt, outside the searchable skill catalog. */
export default definePackageResource((resources) => ({
  name: 'codemode-how-to-home-tabs',
  description:
    'Add tabs to Home and keep their widgets up to date through the homeTabs namespace. Use when the person asks to see something on Home, or to add, change or remove a Home tab.',
  kind: 'skill' as const,
  pinned: true,
  path: resources.path(import.meta.url, 'src/prompts/codemode-how-to-home-tabs/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/codemode-how-to-home-tabs/SKILL.md'),
}));
