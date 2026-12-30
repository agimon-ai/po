import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

export default definePackageResource((resources) => ({
  name: 'help-how-to-profile',
  description:
    'Configure Po profile discovery, personas, environment defaults, and precedence in profiles.yaml. Use when creating or changing personal or repository profiles. Do not use for config.yaml runtime settings, presets.yaml, or domains.yaml.',
  when: PO_HELP_WHEN,
  kind: 'skill' as const,
  relations: [
    { kind: 'references' as const, skill: 'codemode-how-to-task' },
    { kind: 'references' as const, skill: 'help-how-to-wake' },
    { kind: 'references' as const, skill: 'codemode-how-to-calendar' },
  ],
  path: resources.path(import.meta.url, 'src/prompts/help-how-to-profile/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/help-how-to-profile/SKILL.md'),
}));
