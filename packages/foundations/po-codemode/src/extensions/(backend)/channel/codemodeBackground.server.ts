import { defineChannel } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { createBackgroundScriptsChannel } from '../../../services/backgroundScriptsChannel';

export default defineChannel(Effect.sync(createBackgroundScriptsChannel));
