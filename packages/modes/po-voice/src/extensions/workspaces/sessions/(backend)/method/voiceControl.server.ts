import { defineMethod, type PoRootIdentity } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { only } from '../_lib/surfaces';
import root from '../root.server';

export default defineMethod<never, PoRootIdentity<'@agimon-ai/po-voice/session'>>(
  Effect.map(root.tag, (voice) => only(voice.methods, 'voice control method')),
);
