import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

export default definePackageResource((resources) => ({
  name: 'codemode-how-to-intelligence',
  description:
    'Check session objectives, routines, blockers, deadlines and dependencies, and inspect authorized intelligence evidence.',
  pinned: true,
  kind: 'skill' as const,
  relations: [
    { kind: 'references' as const, skill: 'codemode-how-to-objectives', conditional: true },
    { kind: 'references' as const, skill: 'codemode-how-to-profile-objectives' },
    { kind: 'references' as const, skill: 'codemode-how-to-blocker' },
    { kind: 'references' as const, skill: 'codemode-how-to-intelligence-doctor', conditional: true },
  ],
  path: resources.path(import.meta.url, 'src/prompts/codemode-how-to-intelligence/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/codemode-how-to-intelligence/SKILL.md'),
}));
