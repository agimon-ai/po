import { defineChannel } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { createVoiceReceiptChannel } from '../../../../services/voiceMediaHubChannel';

// A fresh channel per mount: each level that registers it owns its own subscriptions.
export default defineChannel(Effect.sync(createVoiceReceiptChannel));
