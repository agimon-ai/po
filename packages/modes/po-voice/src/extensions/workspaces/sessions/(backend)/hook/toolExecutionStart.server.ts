import { defineHook, type PoRootIdentity } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { voiceHook } from '../_lib/surfaces';
import root from '../root.server';

export default defineHook<'tool_execution_start', never, PoRootIdentity<'@agimon-ai/po-voice/session'>>(
  Effect.map(root.tag, (voice) => ({
    ...voiceHook(voice, 'tool_execution_start'),
    name: 'track-voice-narration-tool',
    description: 'Associate narrate tool calls with tracked native voice runs when call and run IDs are present.',
  })),
);
