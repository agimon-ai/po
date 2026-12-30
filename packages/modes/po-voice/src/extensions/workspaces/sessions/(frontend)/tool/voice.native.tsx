import { defineToolRenderer } from '@agimon-ai/po-core/native';

import { VoiceToolMessage } from './_components/VoiceToolMessage.native';
import type {
  VOICE_DESCRIBE_TOOL,
  VOICE_STATUS_TOOL,
  VOICE_TRANSFER_TOOL,
  VOICE_USE_TOOL,
} from './_lib/voiceToolRender';

/*
 * The phone half of voice.web.tsx: one card for the voice facade tools. The
 * names are spelled out because the native renderer check reads only
 * `.native.` files; `satisfies` keeps them to the shared constants.
 */
export default defineToolRenderer({
  tools: ['describe_voice_tools', 'use_voice_tools', 'transfer_voice', 'voice_status'] satisfies Array<
    typeof VOICE_DESCRIBE_TOOL | typeof VOICE_USE_TOOL | typeof VOICE_TRANSFER_TOOL | typeof VOICE_STATUS_TOOL
  >,
  message: VoiceToolMessage,
});
