import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

export default definePackageResource((resources) => ({
  name: 'help-how-to-wake',
  description:
    'Use @agimon-ai/po-wake: why a trusted assistant session was or was not woken, how plugins supply the standing work that decides it, and how wakeAdmin sets the host-wide planner model, reasoning and profile check-in defaults.',
  when: PO_HELP_WHEN,
  kind: 'skill' as const,
  relations: [
    { kind: 'references' as const, skill: 'codemode-how-to-wake', conditional: true },
    { kind: 'references' as const, skill: 'codemode-how-to-profile-objectives' },
    { kind: 'references' as const, skill: 'codemode-how-to-intelligence' },
    { kind: 'references' as const, skill: 'codemode-how-to-blocker' },
    { kind: 'references' as const, skill: 'codemode-how-to-objective-admin', conditional: true },
    { kind: 'references' as const, skill: 'codemode-how-to-wake-admin' },
    { kind: 'references' as const, skill: 'help-how-to-config' },
    { kind: 'references' as const, skill: 'codemode-how-to-task' },
    { kind: 'references' as const, skill: 'codemode-how-to-calendar' },
    { kind: 'references' as const, skill: 'help-how-to-profile' },
    // Admitted only in person-created assistant sessions.
    { kind: 'references' as const, skill: 'codemode-how-to-objectives', conditional: true },
  ],
  path: resources.path(import.meta.url, 'src/prompts/help-how-to-wake/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/help-how-to-wake/SKILL.md'),
}));
