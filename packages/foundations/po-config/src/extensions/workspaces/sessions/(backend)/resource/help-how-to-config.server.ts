import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

import { CONFIG_HELP_SKILL } from '../../../../../constants/config';

export default definePackageResource((resources) => ({
  ...CONFIG_HELP_SKILL,
  when: PO_HELP_WHEN,
  kind: 'skill' as const,
  path: resources.path(import.meta.url, 'src/prompts/help-how-to-config/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/help-how-to-config/SKILL.md'),
}));
