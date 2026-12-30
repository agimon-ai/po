import { defineHook, type PoRootIdentity } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { voiceHook } from '../_lib/surfaces';
import root from '../root.server';

export default defineHook<'message_update', never, PoRootIdentity<'@agimon-ai/po-voice/session'>>(
  Effect.map(root.tag, (voice) => ({
    ...voiceHook(voice, 'message_update'),
    name: 'forward-voice-message-updates',
    description: 'Forward streaming agent message updates to the live voice bridge.',
  })),
);
