import { defineChannel } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { blockersChannel } from './_lib/blockers';
export default defineChannel(Effect.map(PO_SERVER_SCOPE_CONTRACT, blockersChannel));
