import { PO_POSITIONS_CONTRACT } from '@agimon-ai/po-core/hubChannel';
import { defineRoute } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { PO_WORKSPACE_REGISTRY_CONTRACT } from '@agimon-ai/po-core/workspaceRegistry';
import { Effect } from 'effect';

import { OBJECTIVE_BOOK_ADMIN_CONTRACT } from '../../../../services/objectiveBook/open';
import { createObjectivesApi } from '../../../../services/objectivesApi';

export default defineRoute(
  Effect.gen(function* () {
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const runLog = Effect.runSyncWith(yield* Effect.context());
    return {
      basePath: 'objectives',
      start(context) {
        if (context.scope !== 'host') throw new Error('Expected an admitted host mount.');
        return createObjectivesApi(
          () => scope.resolve(OBJECTIVE_BOOK_ADMIN_CONTRACT),
          () => scope.resolve(PO_POSITIONS_CONTRACT)?.list(),
          (sessionId, positionTitle) => {
            const sessions = context.sessionService;
            const row =
              sessions?.scopes?.().find((live) => live.sessionId === sessionId) ??
              sessions?.dormant?.().find((asleep) => asleep.sessionId === sessionId);
            // The shared label is "Mira · Director of Sales". The page places the title itself.
            const label = row?.assistantLabel ?? row?.name;
            const suffix = ' · ' + positionTitle;
            return label?.endsWith(suffix) ? label.slice(0, -suffix.length) : label;
          },
          async () => {
            const teams = (await scope.resolve(PO_WORKSPACE_REGISTRY_CONTRACT)?.list()) ?? [];
            return new Map(
              teams.map(({ id, name, root }) => [id, name ?? root.split(/[\\/]/u).findLast(Boolean) ?? id]),
            );
          },
          runLog,
        );
      },
    };
  }),
);
