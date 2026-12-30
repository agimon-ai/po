import { defineHook, type PoRootIdentity } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { voiceHook } from '../_lib/surfaces';
import root from '../root.server';

export default defineHook<'turn_end', never, PoRootIdentity<'@agimon-ai/po-voice/session'>>(
  Effect.map(root.tag, (voice) => ({
    ...voiceHook(voice, 'turn_end'),
    stage: 'settle',
    name: 'capture-voice-final-response',
    description:
      'Notify the live bridge of turn completion and capture final assistant text for the current voice generation, excluding tool-use turns.',
  })),
);
