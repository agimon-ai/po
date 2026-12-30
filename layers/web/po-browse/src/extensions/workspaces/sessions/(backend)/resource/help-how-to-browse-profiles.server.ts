import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

const skillFile = 'src/prompts/help-how-to-browse-profiles/SKILL.md';

export default definePackageResource((resources) => ({
  name: 'help-how-to-browse-profiles',
  description:
    'Review and clean up saved browser profiles with the person. Use when they ask why there are so many profiles, which ones are unused, or to delete stale ones.',
  when: PO_HELP_WHEN,
  kind: 'skill' as const,
  path: resources.path(import.meta.url, skillFile),
  read: () => resources.read(import.meta.url, skillFile),
}));
