import { defineChannel, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { createComputerUseChannel } from '../../../services/webComputerUseChannel';

// One channel per mount: the channel keeps the command receiver of the hub it started on.
export default defineChannel(Effect.map(PoInvocation, (invocation) => createComputerUseChannel(invocation)));
