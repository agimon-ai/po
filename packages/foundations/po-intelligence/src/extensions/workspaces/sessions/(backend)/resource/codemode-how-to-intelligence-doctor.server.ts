import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

/** The intelligenceDoctor namespace is offered only in Help mode, so its guide is too. */
export default definePackageResource((resources) => ({
  name: 'codemode-how-to-intelligence-doctor',
  description: 'Inspect authorized operational findings and recommended checks with intelligenceDoctor in Help mode.',
  when: PO_HELP_WHEN,
  pinned: true,
  kind: 'skill' as const,
  relations: [
    { kind: 'references' as const, skill: 'codemode-how-to-intelligence' },
    { kind: 'references' as const, skill: 'codemode-how-to-blocker' },
  ],
  path: resources.path(import.meta.url, 'src/prompts/codemode-how-to-intelligence-doctor/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/codemode-how-to-intelligence-doctor/SKILL.md'),
}));
