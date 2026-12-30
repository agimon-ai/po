import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

export default definePackageResource((resources) => ({
  name: 'codemode-how-to-review',
  description:
    'Inspect human-language operation review rules before drafting or acting through the review namespace, and enable the coding layer for code lint.',
  pinned: true,
  kind: 'skill' as const,
  path: resources.path(import.meta.url, 'src/prompts/codemode-how-to-review/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/codemode-how-to-review/SKILL.md'),
}));
