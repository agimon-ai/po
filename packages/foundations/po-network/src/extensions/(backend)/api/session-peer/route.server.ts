import { defineRoute } from '@agimon-ai/po-core/pluginAbi';
import { PO_REMOTE_ORIGIN_CONTRACT } from '@agimon-ai/po-core/remoteOrigin';
import { PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { PO_HOST_REQUESTS_CONTRACT } from '@agimon-ai/po-core/sharedModels';
import { PO_ROSTER_PEER_CONTRACT } from '@agimon-ai/po-mesh';
import { Path, Effect } from 'effect';

import { createPeerInboxApi } from '../../../../services/peerInboxApi';
import root from '../../root.server';

export default defineRoute(
  Effect.gen(function* () {
    const { fs, hostProcess, hostCrypto, database, peers, bridge, schedulePoll, run, inboxes, ownInbox } =
      yield* root.tag;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    // Hosts without public routing have nothing to announce and must not keep a polling timer alive.
    const hasOrigin = scope.resolve(PO_REMOTE_ORIGIN_CONTRACT) !== undefined;
    const api = createPeerInboxApi({
      path: yield* Path.Path,
      invocation: { runExit: (work) => run(Effect.exit(work)) },
      fs,
      hostProcess,
      hostCrypto,
      database,
      schedulePoll,
      runAdvertPass: run,
      peers,
      inboxes,
      network: scope.resolve(PO_ROSTER_PEER_CONTRACT),
      // Read at use time: host requests and the public origin may rebind while the route runs.
      hosts: () => scope.resolve(PO_HOST_REQUESTS_CONTRACT),
      groups: () => bridge,
      ...(hasOrigin ? { origin: () => scope.resolve(PO_REMOTE_ORIGIN_CONTRACT)?.current() } : {}),
    });
    return { ...api, start: (context) => ownInbox(api.start(context)) };
  }),
);
