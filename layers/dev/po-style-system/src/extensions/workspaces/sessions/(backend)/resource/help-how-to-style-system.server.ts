import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

const skillFile = 'src/prompts/help-how-to-style-system/SKILL.md';

export default definePackageResource((resources) => ({
  name: 'help-how-to-style-system',
  description:
    'Configure, maintain, and troubleshoot Po style-system discovery, code-mode operations, story previews, and saved Activity screenshots.',
  when: PO_HELP_WHEN,
  kind: 'skill' as const,
  path: resources.path(import.meta.url, skillFile),
  read: () => resources.read(import.meta.url, skillFile),
}));
