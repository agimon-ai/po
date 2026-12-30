import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
// @scaffold-generated
import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

export default definePackageResource((resources) => ({
  name: 'help-how-to-approval',
  description:
    'Author Po approval requests: compact summaries, exact content, typed policy, ask versus human, and asynchronous outcomes',
  // Package maintenance guidance: searchable only while Help mode is active.
  when: PO_HELP_WHEN,
  kind: 'skill' as const,
  path: resources.path(import.meta.url, 'src/prompts/help-how-to-approval/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/help-how-to-approval/SKILL.md'),
}));
