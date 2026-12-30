import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { FileEditServerRuntime, type FileEditServerRuntimeId } from '../_lib/serverRoot';

// A host without a hub edit presence ledger gets a hook that leaves every result untouched.
export default defineHook<'operation_after', never, FileEditServerRuntimeId>(
  Effect.map(FileEditServerRuntime, (runtime) => ({
    name: 'observe-edit-presence',
    description:
      'For executed tools or supported filesystem writes in this session, observe file presence and add collaboration notes; leave results unchanged without a ledger.',
    event: 'operation_after',
    handle: async (event, execution) => runtime.presence?.operationAfter.handle(event, execution),
  })),
);
