import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

export default definePackageResource((resources) => ({
  name: 'help-how-to-model-guidance',
  description:
    'Use @agimon-ai/po-model-guidance: per-model system prompt guidance, layered across host and repository scope',
  when: PO_HELP_WHEN,
  kind: 'skill' as const,
  path: resources.path(import.meta.url, 'src/prompts/help-how-to-model-guidance/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/help-how-to-model-guidance/SKILL.md'),
}));
