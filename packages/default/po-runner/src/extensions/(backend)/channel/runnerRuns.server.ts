import { defineChannel } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { createRunnersChannel } from '../../../services/runnersChannel';

export default defineChannel(Effect.sync(createRunnersChannel));
