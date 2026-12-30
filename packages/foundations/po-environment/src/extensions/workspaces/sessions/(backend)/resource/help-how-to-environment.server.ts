import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

const PATH = 'src/prompts/help-how-to-environment/SKILL.md';

export default definePackageResource((resources) => ({
  name: 'help-how-to-environment',
  description: 'Maintain the environment Effect service and code-mode adapter.',
  kind: 'skill' as const,
  when: PO_HELP_WHEN,
  path: resources.path(import.meta.url, PATH),
  read: () => resources.read(import.meta.url, PATH),
}));
