import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

/** The objectiveAdmin namespace is offered only in Help mode, so its guide is too. */
export default definePackageResource((resources) => ({
  name: 'codemode-how-to-objective-admin',
  description:
    'Set up objectives and the rules for who may change them, and answer decisions that wait for the owner, through the objectiveAdmin namespace in Help mode.',
  when: PO_HELP_WHEN,
  pinned: true,
  kind: 'skill' as const,
  relations: [
    { kind: 'references' as const, skill: 'codemode-how-to-profile-objectives' },
    { kind: 'references' as const, skill: 'codemode-how-to-intelligence' },
    { kind: 'references' as const, skill: 'codemode-how-to-intelligence-doctor', conditional: true },
    { kind: 'references' as const, skill: 'codemode-how-to-session' },
    { kind: 'references' as const, skill: 'help-how-to-profile' },
  ],
  path: resources.path(import.meta.url, 'src/prompts/codemode-how-to-objective-admin/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/codemode-how-to-objective-admin/SKILL.md'),
}));
