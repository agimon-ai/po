import { PO_CODEMODE_CONTRACT } from '@agimon-ai/po-core/codemode';
import { PoHeadlessHost } from '@agimon-ai/po-core/headless';
import { defineRoot } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { createHomeTabsNamespace } from '../../../../services/homeTabsNamespace';
import { PO_HOME_TABS_CONTRACT } from '../../../../services/homeTabsService';

/** Offers `homeTabs` to code mode in this session while code mode is bound. */
export default defineRoot(
  Effect.gen(function* () {
    const agent = yield* PoHeadlessHost;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    // Code mode may come and go while the session runs; each binding gets its own registration.
    const stop = scope.follow(PO_CODEMODE_CONTRACT, (codemode) => {
      const closed = new AbortController();
      const namespace = createHomeTabsNamespace({
        sessionId: agent.context.sessionId,
        service: () => scope.resolve(PO_HOME_TABS_CONTRACT),
        assertAvailable: () => {
          closed.signal.throwIfAborted();
          agent.assertActive('@agimon-ai/po-home');
        },
      });
      const registration = codemode.register('@agimon-ai/po-home', namespace);
      return () => {
        closed.abort();
        registration.dispose();
      };
    });
    yield* Effect.addFinalizer(() => Effect.sync(stop));
    return undefined;
  }),
  { id: '@agimon-ai/po-home/session', exclusive: true, inject: [PoHeadlessHost, PO_SERVER_SCOPE_CONTRACT] },
);
