import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

export default definePackageResource((resources) => ({
  name: 'help-how-to-home',
  description: 'Use @agimon-ai/po-home: Home tabs and widgets that your assistant fills for Po',
  when: PO_HELP_WHEN,
  kind: 'skill' as const,
  path: resources.path(import.meta.url, 'src/prompts/help-how-to-home/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/help-how-to-home/SKILL.md'),
}));
