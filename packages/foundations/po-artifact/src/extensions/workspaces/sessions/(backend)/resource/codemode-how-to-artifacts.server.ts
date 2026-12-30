import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

export default definePackageResource((resources) => ({
  name: 'codemode-how-to-artifacts',
  description: 'Move session artifacts into a space (Personal, or one an auth plugin adds) only when asked.',
  kind: 'skill' as const,
  pinned: true,
  path: resources.path(import.meta.url, 'src/prompts/codemode-how-to-artifacts/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/codemode-how-to-artifacts/SKILL.md'),
}));
