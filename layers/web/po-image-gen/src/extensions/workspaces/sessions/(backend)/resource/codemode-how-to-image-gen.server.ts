import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

export default definePackageResource((resources) => ({
  name: 'codemode-how-to-image-gen',
  description:
    'Generate or edit images with the ChatGPT sign-in through the imagegen namespace. Use when the person asks for an image, an edit of a local or attached image, or a batch of variations.',
  kind: 'skill' as const,
  pinned: true,
  path: resources.path(import.meta.url, 'src/prompts/codemode-how-to-image-gen/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/codemode-how-to-image-gen/SKILL.md'),
}));
