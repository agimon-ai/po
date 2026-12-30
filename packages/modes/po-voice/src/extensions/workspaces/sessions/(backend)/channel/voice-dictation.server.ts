import { defineChannel } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { createVoiceDictationChannel } from '../../../../../services/voiceMediaHubChannel/dictation';

export default defineChannel(Effect.sync(createVoiceDictationChannel));
