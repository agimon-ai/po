import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

export default definePackageResource((resources) => ({
  name: 'help-how-to-lang-zh',
  description: 'Simplified Chinese (zh-CN) for Po: what the pack covers and how to add or fix a translation.',
  when: PO_HELP_WHEN,
  kind: 'skill' as const,
  path: resources.path(import.meta.url, 'src/prompts/help-how-to-lang-zh/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/help-how-to-lang-zh/SKILL.md'),
}));
