import { defineToolRenderer } from '@agimon-ai/po-core/native';

import { VoiceToolMessage } from './_components/VoiceToolMessage.native';
import type { VOICE_NARRATE_TOOL } from './_lib/voiceToolRender';

/*
 * The phone half of narrate.web.tsx. The name is spelled out because the
 * native renderer check reads only `.native.` files; `satisfies` keeps it to
 * the shared constant.
 */
export default defineToolRenderer({
  tools: ['narrate'] satisfies Array<typeof VOICE_NARRATE_TOOL>,
  timelinePresentation: 'message',
  message: VoiceToolMessage,
});
