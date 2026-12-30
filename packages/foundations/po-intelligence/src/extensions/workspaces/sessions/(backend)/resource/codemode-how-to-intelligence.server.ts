import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

export default definePackageResource((resources) => ({
  name: 'codemode-how-to-intelligence',
  description:
    'Check session objectives, routines, blockers, deadlines and dependencies, and inspect authorized intelligence evidence.',
  pinned: true,
  kind: 'skill' as const,
  path: resources.path(import.meta.url, 'src/prompts/codemode-how-to-intelligence/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/codemode-how-to-intelligence/SKILL.md'),
}));
