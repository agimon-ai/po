import { defineHook, type PoRootIdentity } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { voiceHook } from '../_lib/surfaces';
import root from '../root.server';

export default defineHook<'provider_request_observed', never, PoRootIdentity<'@agimon-ai/po-voice/session'>>(
  Effect.map(root.tag, (voice) => ({
    ...voiceHook(voice, 'provider_request_observed'),
    name: 'trace-main-voice-context',
    description:
      'Record the Fast context revision when the complete quoted evidence appears in a final Main provider request. Never log payload text.',
  })),
);
