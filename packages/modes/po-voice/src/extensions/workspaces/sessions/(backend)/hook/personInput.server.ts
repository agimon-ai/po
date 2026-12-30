import { defineHook, type PoRootIdentity } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { voiceHook } from '../_lib/surfaces';
import root from '../root.server';

export default defineHook<'person_input', never, PoRootIdentity<'@agimon-ai/po-voice/session'>>(
  Effect.map(root.tag, (voice) => ({
    ...voiceHook(voice, 'person_input'),
    name: 'share-typed-words-with-fast',
    description: 'Give Fast computer use what the person types at the same moment as the main agent, while it is on.',
  })),
);
