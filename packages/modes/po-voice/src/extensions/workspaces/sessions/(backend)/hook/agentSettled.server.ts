import { defineHook, type PoRootIdentity } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { voiceHook } from '../_lib/surfaces';
import root from '../root.server';

export default defineHook<'agent_settled', never, PoRootIdentity<'@agimon-ai/po-voice/session'>>(
  Effect.map(root.tag, (voice) => ({
    ...voiceHook(voice, 'agent_settled'),
    stage: 'settle',
    name: 'drain-voice-agent-response',
    description:
      'For a tracked current-generation run, asynchronously publish live results or narrate fallback text while voice is active, then synchronize or cancel handoff.',
  })),
);
