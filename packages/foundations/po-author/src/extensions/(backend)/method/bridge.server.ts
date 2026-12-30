import { defineMethod } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_HOST_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { createAuthorBridgeMethod } from '../../../services/authorBridgeMethod';

export default defineMethod(
  Effect.map(PO_SERVER_HOST_CONTRACT, (host) =>
    host.scope === 'session'
      ? { register: () => ({ dispose: () => undefined }) }
      : createAuthorBridgeMethod(host.scope, host),
  ),
);
