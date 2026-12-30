import { defineChannel } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { createSubagentCatalogChannel } from './_lib/subagent-catalog';

export default defineChannel(Effect.sync(createSubagentCatalogChannel));
