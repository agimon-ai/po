import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

export default definePackageResource((resources) => ({
  name: 'codemode-how-to-autocompact',
  description:
    'Recover earlier compaction notes and keep specific user or assistant messages in context with autocompact.',
  pinned: true,
  kind: 'skill' as const,
  path: resources.path(import.meta.url, 'src/prompts/codemode-how-to-autocompact/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/codemode-how-to-autocompact/SKILL.md'),
}));
