import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

export default definePackageResource((resources) => ({
  name: 'codemode-how-to-profile-objectives',
  description:
    "Read the selected profile's reporting objectives and ask the host owner to approve a full replacement through the profileObjectives namespace. No Help mode needed.",
  pinned: true,
  kind: 'skill' as const,
  path: resources.path(import.meta.url, 'src/prompts/codemode-how-to-profile-objectives/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/codemode-how-to-profile-objectives/SKILL.md'),
}));
