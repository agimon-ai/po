import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

const PATH = 'src/prompts/help-how-to-vault/SKILL.md';

export default definePackageResource((resources) => ({
  name: 'help-how-to-vault',
  description: 'Maintain plugin-owned secret storage, diagnose Vault access and handle credential refresh safely.',
  kind: 'skill' as const,
  when: PO_HELP_WHEN,
  path: resources.path(import.meta.url, PATH),
  read: () => resources.read(import.meta.url, PATH),
}));
