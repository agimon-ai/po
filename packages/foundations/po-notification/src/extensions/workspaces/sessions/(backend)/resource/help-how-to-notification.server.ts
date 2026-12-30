import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

export default definePackageResource((resources) => ({
  name: 'help-how-to-notification',
  description:
    'Configure the notification idle check model, thinking and delay, verify settings, and troubleshoot a plain finished notice.',
  when: PO_HELP_WHEN,
  relations: [
    { kind: 'references' as const, skill: 'help-how-to-config' },
    { kind: 'references' as const, skill: 'codemode-how-to-notification-settings' },
  ],
  kind: 'skill' as const,
  path: resources.path(import.meta.url, 'src/prompts/help-how-to-notification/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/help-how-to-notification/SKILL.md'),
}));
