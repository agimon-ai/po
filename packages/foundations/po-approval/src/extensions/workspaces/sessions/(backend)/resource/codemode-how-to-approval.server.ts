import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

export default definePackageResource((resources) => ({
  name: 'codemode-how-to-approval',
  description:
    'Withdraw your own pending approval request, or attach evidence to it so the person can decide well, through the approval namespace.',
  kind: 'skill' as const,
  pinned: true,
  path: resources.path(import.meta.url, 'src/prompts/codemode-how-to-approval/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/codemode-how-to-approval/SKILL.md'),
}));
