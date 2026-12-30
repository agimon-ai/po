import { PoHeadlessHost } from '@agimon-ai/po-core/headless';
import { COMPUTER_CONTROL_CONTRACT, LIVE_COMPUTER_USE_CONTRACT } from '@agimon-ai/po-core/liveDesktop';
import { defineRoot, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_MODULE_LOADER_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
} from '@agimon-ai/po-core/serverPlugin';
import { Effect, Path } from 'effect';

import { createComputerUseServer, type ComputerUseServer } from '../../../../services/computerUseServer';
import { publishComputerUseLatentOffers } from '../../../../services/latentOffers';
import { COMPUTER_USE_MCP_TOOLS_CONTRACT, createMcpToolCatalog } from '../../../../services/mcpTools';

const EMPTY: ComputerUseServer = { tools: [], commands: [] };

/** The session's computer-use surfaces; empty without an agent or a Desktop computer-use binding. */
export default defineRoot(
  Effect.gen(function* () {
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    // Injected, so a session without an agent mounts none of these surfaces (the host-level route and channel remain).
    const agent = yield* PoHeadlessHost;
    const stopLatent = publishComputerUseLatentOffers(scope, () => agent.context.selection);
    yield* Effect.addFinalizer(() => Effect.sync(stopLatent));
    if (!host.context.computerUse?.available || !host.context.directEvents) return EMPTY;
    const invocation = yield* PoInvocation;
    const server = createComputerUseServer(
      agent,
      host.context,
      yield* Path.Path,
      scope,
      {
        warn: (message, detail) =>
          host.context.onNotice(
            `po-computer-use: ${message}${detail === undefined ? '' : ` (${detail instanceof Error ? detail.message : typeof detail === 'string' ? detail : JSON.stringify(detail)})`}`,
          ),
      },
      () => {
        void invocation.runExit(Effect.void.pipe(Effect.withSpan('po_computer_use.late_grant_cleanup')));
      },
      invocation,
    );
    yield* Effect.addFinalizer(() => Effect.promise(async () => server.onDispose?.()));
    const live = server.live;
    if (live)
      yield* Effect.acquireRelease(
        Effect.promise(() => scope.provide(LIVE_COMPUTER_USE_CONTRACT, live)),
        (withdraw) => Effect.promise(withdraw),
      );
    const control = server.control;
    if (control)
      yield* Effect.acquireRelease(
        Effect.promise(() => scope.provide(COMPUTER_CONTROL_CONTRACT, control)),
        (withdraw) => Effect.promise(withdraw),
      );
    for (const activity of server.activities ?? []) {
      const registration = agent.registerActivity(activity);
      yield* Effect.addFinalizer(() => Effect.sync(() => registration.dispose()));
    }
    if (server.tools.length > 0) {
      const withdraw = yield* Effect.promise(() =>
        scope.provide(COMPUTER_USE_MCP_TOOLS_CONTRACT, createMcpToolCatalog(server.tools)),
      );
      yield* Effect.addFinalizer(() => Effect.promise(withdraw));
    }
    return server;
  }),
  {
    id: '@agimon-ai/po-computer-use/session',
    exclusive: true,
    publishes: [COMPUTER_CONTROL_CONTRACT, LIVE_COMPUTER_USE_CONTRACT],
    inject: [PoHeadlessHost, PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT],
    optionalHostCapabilities: [PO_MODULE_LOADER_CONTRACT],
  },
);
