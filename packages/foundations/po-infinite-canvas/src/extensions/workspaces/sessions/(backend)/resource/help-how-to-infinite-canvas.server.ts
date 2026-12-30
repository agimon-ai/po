import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

export default definePackageResource((resources) => ({
  name: 'help-how-to-infinite-canvas',
  description:
    'Use @agimon-ai/po-infinite-canvas: Infinite canvas boards that connect artifacts, stories, and frames with labeled edges',
  when: PO_HELP_WHEN,
  kind: 'skill' as const,
  path: resources.path(import.meta.url, 'src/prompts/help-how-to-infinite-canvas/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/help-how-to-infinite-canvas/SKILL.md'),
}));
