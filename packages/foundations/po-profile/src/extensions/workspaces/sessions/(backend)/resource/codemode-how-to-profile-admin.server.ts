import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

export default definePackageResource((resources) => ({
  name: 'codemode-how-to-profile-admin',
  description:
    "Read and change this host's profiles and their memory through the profileAdmin namespace. Every write asks the host owner.",
  pinned: true,
  kind: 'skill' as const,
  path: resources.path(import.meta.url, 'src/prompts/codemode-how-to-profile-admin/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/codemode-how-to-profile-admin/SKILL.md'),
}));
