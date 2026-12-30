import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

/** The notificationSettings namespace is offered only in Help mode, so its guide is too. */
export default definePackageResource((resources) => ({
  name: 'codemode-how-to-notification-settings',
  description:
    'Turn the idle check on or off through the notificationSettings namespace in Help mode: one model call tells a finished session from one waiting on the person',
  when: PO_HELP_WHEN,
  pinned: true,
  kind: 'skill' as const,
  path: resources.path(import.meta.url, 'src/prompts/codemode-how-to-notification-settings/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/codemode-how-to-notification-settings/SKILL.md'),
}));
