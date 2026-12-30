import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

export default definePackageResource((resources) => ({
  name: 'help-how-to-goal',
  description: 'Start a /goal, set a budget, pause or resume work, edit the objective and recover a stopped goal.',
  when: PO_HELP_WHEN,
  kind: 'skill' as const,
  relations: [
    { kind: 'references' as const, skill: 'codemode-how-to-goal' },
    { kind: 'references' as const, skill: 'codemode-how-to-goal-admin' },
  ],
  path: resources.path(import.meta.url, 'src/prompts/help-how-to-goal/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/help-how-to-goal/SKILL.md'),
}));
