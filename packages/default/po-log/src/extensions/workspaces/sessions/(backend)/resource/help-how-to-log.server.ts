import { PO_HELP_WHEN as HELP_WHEN } from '@agimon-ai/po-core/help';
import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

import { AGENT_DIAGNOSTIC_SKILL } from '../../../../../constants/diagnostics';

export default definePackageResource((resources) => ({
  ...AGENT_DIAGNOSTIC_SKILL,
  when: HELP_WHEN,
  kind: 'skill' as const,
  path: resources.path(import.meta.url, 'src/prompts/help-how-to-log/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/help-how-to-log/SKILL.md'),
}));
