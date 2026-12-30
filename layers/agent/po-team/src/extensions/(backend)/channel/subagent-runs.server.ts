import { defineChannel } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { createSubagentsChannel } from './_lib/subagent-runs';

export default defineChannel(Effect.sync(createSubagentsChannel));
