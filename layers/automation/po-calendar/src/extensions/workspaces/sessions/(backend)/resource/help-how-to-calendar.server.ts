import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
// @scaffold-generated
import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

export default definePackageResource((resources) => ({
  name: 'help-how-to-calendar',
  description: 'Schedule durable prompts with Calendar and manage saved events',
  when: PO_HELP_WHEN,
  kind: 'skill' as const,
  path: resources.path(import.meta.url, 'src/prompts/help-how-to-calendar/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/help-how-to-calendar/SKILL.md'),
}));
