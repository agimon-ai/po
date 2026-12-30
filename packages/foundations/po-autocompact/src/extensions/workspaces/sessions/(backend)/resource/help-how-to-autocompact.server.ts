import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

export default definePackageResource((resources) => ({
  name: 'help-how-to-autocompact',
  description:
    'Use @agimon-ai/po-autocompact: choose the summary model and thinking level, check fallback, and tune session token thresholds.',
  when: PO_HELP_WHEN,
  kind: 'skill' as const,
  relations: [
    { kind: 'references' as const, skill: 'help-how-to-config' },
    { kind: 'references' as const, skill: 'codemode-how-to-plan-admin' },
  ],
  path: resources.path(import.meta.url, 'src/prompts/help-how-to-autocompact/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/help-how-to-autocompact/SKILL.md'),
}));
