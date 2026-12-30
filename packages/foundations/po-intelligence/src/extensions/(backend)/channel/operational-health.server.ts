import { defineChannel } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { healthChannel } from '../../../services/operationalHealth/home';
export default defineChannel(Effect.map(PO_SERVER_SCOPE_CONTRACT, healthChannel));
