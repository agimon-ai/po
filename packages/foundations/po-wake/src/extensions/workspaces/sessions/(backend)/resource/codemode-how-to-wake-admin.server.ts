import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

/** The wakeAdmin namespace is offered only in Help mode, so its guide is too. */
export default definePackageResource((resources) => ({
  name: 'codemode-how-to-wake-admin',
  description:
    "Explain why a trusted assistant session wakes when it does and change the selected profile's wake defaults through the wakeAdmin namespace in Help mode.",
  when: PO_HELP_WHEN,
  pinned: true,
  kind: 'skill' as const,
  relations: [
    { kind: 'references' as const, skill: 'codemode-how-to-task' },
    { kind: 'references' as const, skill: 'codemode-how-to-calendar' },
    { kind: 'references' as const, skill: 'help-how-to-profile' },
  ],
  path: resources.path(import.meta.url, 'src/prompts/codemode-how-to-wake-admin/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/codemode-how-to-wake-admin/SKILL.md'),
}));
