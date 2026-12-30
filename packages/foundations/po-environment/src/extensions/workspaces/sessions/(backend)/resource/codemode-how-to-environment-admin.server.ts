import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

const PATH = 'src/prompts/codemode-how-to-environment-admin/SKILL.md';

export default definePackageResource((resources) => ({
  name: 'codemode-how-to-environment-admin',
  description: 'Use environmentAdmin in Help to inspect environments and request owner-approved changes.',
  kind: 'skill' as const,
  pinned: true,
  when: PO_HELP_WHEN,
  path: resources.path(import.meta.url, PATH),
  read: () => resources.read(import.meta.url, PATH),
}));
