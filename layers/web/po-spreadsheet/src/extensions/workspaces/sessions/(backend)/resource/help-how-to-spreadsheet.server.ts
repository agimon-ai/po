// @scaffold-generated
import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

export default definePackageResource((resources) => ({
  name: 'help-how-to-spreadsheet',
  description:
    'Diagnose and maintain the spreadsheet layer in Help mode: the GridCraft engine package, engine timeouts, save conflicts, consent and protected sheets.',
  // Package maintenance guidance: searchable only while Help mode is active.
  when: PO_HELP_WHEN,
  kind: 'skill' as const,
  path: resources.path(import.meta.url, 'src/prompts/help-how-to-spreadsheet/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/help-how-to-spreadsheet/SKILL.md'),
}));
