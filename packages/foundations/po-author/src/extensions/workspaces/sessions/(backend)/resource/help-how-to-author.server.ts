import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

const skillFile = 'src/prompts/help-how-to-author/SKILL.md';

export default definePackageResource((resources) => ({
  name: 'help-how-to-author',
  description:
    'Extend Po Author from another package: register a canvas type and its guide through the po/author session service, add its browser tools through the author.canvas-type slot, and fill the existing Author slots. Use when a plugin should open its own file type as a canvas.',
  when: PO_HELP_WHEN,
  kind: 'skill' as const,
  path: resources.path(import.meta.url, skillFile),
  read: () => resources.read(import.meta.url, skillFile),
}));
