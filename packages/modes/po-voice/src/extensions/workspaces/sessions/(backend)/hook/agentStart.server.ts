import { defineHook, type PoRootIdentity } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { voiceHook } from '../_lib/surfaces';
import root from '../root.server';

export default defineHook<'agent_start', never, PoRootIdentity<'@agimon-ai/po-voice/session'>>(
  Effect.map(root.tag, (voice) => ({
    ...voiceHook(voice, 'agent_start'),
    name: 'track-voice-agent-run',
    description:
      'Notify the live voice bridge of run start and track new run IDs only while voice is active and not closed.',
  })),
);
