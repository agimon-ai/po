import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

const PATH = 'src/prompts/codemode-how-to-environment/SKILL.md';

export default definePackageResource((resources) => ({
  name: 'codemode-how-to-environment',
  description: 'Read the active environment and generation before environment-sensitive work.',
  kind: 'skill' as const,
  pinned: true,
  path: resources.path(import.meta.url, PATH),
  read: () => resources.read(import.meta.url, PATH),
}));
