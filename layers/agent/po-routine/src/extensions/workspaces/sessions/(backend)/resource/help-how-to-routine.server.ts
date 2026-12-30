import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';
export default definePackageResource((resources) => ({
  name: 'help-how-to-routine',
  description: 'Set up routine checks and diagnose verified KPI progress.',
  when: PO_HELP_WHEN,
  kind: 'skill' as const,
  relations: [
    { kind: 'references' as const, skill: 'codemode-how-to-task' },
    { kind: 'references' as const, skill: 'codemode-how-to-profile-admin' },
  ],
  path: resources.path(import.meta.url, 'src/prompts/help-how-to-routine/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/help-how-to-routine/SKILL.md'),
}));
