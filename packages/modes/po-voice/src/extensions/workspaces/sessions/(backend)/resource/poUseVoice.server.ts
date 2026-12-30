import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';
import { PO_VOICE_AUTO_MODE_ID } from '@agimon-ai/po-core/voiceTools';

export default definePackageResource((resources) => ({
  name: 'po-use-voice',
  description:
    'Use Voice status, spoken replies, Daily Work, Live, device transfers, narration and recovery without activating capture for discovery.',
  when: {
    state: { mode: PO_VOICE_AUTO_MODE_ID },
    attribution: { kind: 'mode' as const, name: PO_VOICE_AUTO_MODE_ID },
  },
  kind: 'skill' as const,
  // Declared so the skill's links are known while Voice is off and its text is not read.
  relations: [],
  path: resources.path(import.meta.url, 'src/prompts/po-use-voice/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/po-use-voice/SKILL.md'),
}));
