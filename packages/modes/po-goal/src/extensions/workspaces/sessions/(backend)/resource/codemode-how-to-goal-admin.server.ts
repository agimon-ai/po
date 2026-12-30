import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

export default definePackageResource((resources) => ({
  name: 'codemode-how-to-goal-admin',
  description: 'Manage saved goal templates in Help mode through goalAdmin',
  when: PO_HELP_WHEN,
  pinned: true,
  kind: 'skill' as const,
  path: resources.path(import.meta.url, 'src/prompts/codemode-how-to-goal-admin/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/codemode-how-to-goal-admin/SKILL.md'),
}));
