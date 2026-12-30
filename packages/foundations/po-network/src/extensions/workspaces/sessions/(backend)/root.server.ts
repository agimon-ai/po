import { APPROVAL_ROOT_SERVICE } from '@agimon-ai/po-approval';
import { PoHeadlessHost } from '@agimon-ai/po-core/headless';
import { PO_POSITIONS_CONTRACT } from '@agimon-ai/po-core/hubChannel';
import { PO_AGENT_RUN_CONTRACT } from '@agimon-ai/po-core/hubChannel';
import { operationalQuery } from '@agimon-ai/po-core/intelligence';
import { defineRoot, defineService, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { createAgentRunService, mountBackgroundWorkService } from '@agimon-ai/po-session';
import { Effect, Exit, Scope } from 'effect';

import hostRoot from '../../../(backend)/root.server';
import {
  createSessionNetworkIntelligenceOptions,
  mountNetworkIntelligence,
} from '../../../../services/intelligenceContribution';
import { networkSource } from '../../../../services/operationalSource';
import { startAgentSurface, startDelivery, type SessionParts } from '../../../../services/sessionSurface';
import { WorkspaceEngine } from '../../../../services/workspaceEngine';

/** Runs end with this generation: a child never outlives the session that waits on it. */
const agentRunService = defineService(
  PO_AGENT_RUN_CONTRACT,
  Effect.gen(function* () {
    const agent = yield* PoHeadlessHost;
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const lifetime = new AbortController();
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => lifetime.abort(new Error('The session that started this agent run closed.'))),
    );
    return createAgentRunService({
      sessionId: host.context.sessionId ?? agent.context.sessionId,
      cwd: host.context.cwd,
      sessions: host.context.sessionService,
      approvals: () => scope.resolve(APPROVAL_ROOT_SERVICE),
      lifetime: lifetime.signal,
      onError: (error) => host.context.onNotice(`Agent run cleanup failed: ${String(error)}`),
    });
  }),
);

export default defineRoot(
  Effect.gen(function* () {
    const agent = yield* PoHeadlessHost;
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const engine = yield* WorkspaceEngine;
    const links = yield* hostRoot.tag;
    scope.answer(
      operationalQuery('po-network'),
      networkSource(() => scope.resolve(PO_POSITIONS_CONTRACT), agent.context.sessionId),
    );
    yield* mountBackgroundWorkService(scope).pipe(Effect.mapError((error): Error => error));
    const parent = yield* Effect.scope;
    const surface = yield* Scope.fork(parent);
    const lifetime = yield* Effect.acquireRelease(
      Effect.sync(() => new AbortController()),
      (controller) => Effect.sync(() => controller.abort(new Error('The session closed.'))),
    ).pipe(Scope.provide(surface));
    const invocation = yield* PoInvocation;
    const parts: SessionParts = { agent, host, scope, signal: lifetime.signal, invocation };
    yield* startAgentSurface(parts).pipe(Scope.provide(surface));
    yield* Effect.acquireRelease(
      Effect.sync(() => mountNetworkIntelligence(parts, createSessionNetworkIntelligenceOptions({ parts }))),
      (stop) => Effect.sync(stop),
    ).pipe(Scope.provide(surface));
    const delivery = yield* Scope.fork(parent);
    const started = yield* Effect.exit(startDelivery(engine, parts, links).pipe(Scope.provide(delivery)));
    if (Exit.isFailure(started)) {
      yield* Scope.close(delivery, started);
      host.context.onNotice(`Session delivery did not start: ${started.cause.toString()}`);
    }
  }),
  {
    exclusive: true,
    id: '@agimon-ai/po-network/session',
    inject: [PoHeadlessHost, WorkspaceEngine],
    services: [agentRunService],
  },
);
