import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

const skillFile = 'src/prompts/help-how-to-lint/SKILL.md';

export default definePackageResource((resources) => ({
  name: 'help-how-to-lint',
  description:
    'Configure and maintain Po coding-layer reviews, model selection, concurrency, journal recovery, and rule plugins.',
  when: PO_HELP_WHEN,
  kind: 'skill' as const,
  path: resources.path(import.meta.url, skillFile),
  read: () => resources.read(import.meta.url, skillFile),
}));
