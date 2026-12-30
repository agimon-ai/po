import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

export default definePackageResource((resources) => ({
  name: 'help-how-to-review',
  description: 'Use @agimon-ai/po-review: Human-language operation review rules, guardrails, and pre-check for Po',
  when: PO_HELP_WHEN,
  kind: 'skill' as const,
  path: resources.path(import.meta.url, 'src/prompts/help-how-to-review/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/help-how-to-review/SKILL.md'),
}));
