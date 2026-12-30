import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

export default definePackageResource((resources) => ({
  name: 'help-how-to-voice',
  description:
    'Check Voice status and authorized devices without activation. Configure @agimon-ai/po-voice models for Daily Work, Live and local Whisper transcription, and troubleshoot recovery.',
  when: PO_HELP_WHEN,
  kind: 'skill' as const,
  relations: [
    { kind: 'references' as const, skill: 'help-how-to-config' },
    { kind: 'references' as const, skill: 'po-use-voice' },
  ],
  path: resources.path(import.meta.url, 'src/prompts/help-how-to-voice/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/help-how-to-voice/SKILL.md'),
}));
