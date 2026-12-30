import { PoHeadlessHost } from '@agimon-ai/po-core/headless';
import { defineRoot } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  PO_AUDIT_RESOURCE_CONTRACT,
  PO_AUDIT_TRAIL_CONTRACT,
  PO_AUDIT_STORE_CONTRACT,
  PO_HUMAN_IDENTITY_CONTRACT,
} from '@agimon-ai/po-core/serverPlugin';
import { PO_VOICE_AUTO_MODE_ID } from '@agimon-ai/po-core/voiceTools';
import { Effect, FiberSet } from 'effect';

import { auditActor } from '../../../../services/auditActor';
import { createAuditTrail } from '../../../../services/auditSession';
import { mountAuditNamespace } from '../../../../services/auditTrailNamespace';

export default defineRoot(
  Effect.gen(function* () {
    const agent = yield* PoHeadlessHost;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const { context } = yield* PO_SERVER_HOST_CONTRACT;
    const { sessionId } = context;
    if (!sessionId) return yield* Effect.die(new Error('Audit history requires a session'));
    const logInSession = yield* FiberSet.makeRuntime();
    const runInSession = yield* FiberSet.makeRuntimePromise();
    const { registry, trail } = createAuditTrail({
      retryDelay: (ms) => runInSession(Effect.sleep(ms)),
      sessionId,
      store: () => scope.resolve(PO_AUDIT_STORE_CONTRACT),
      warn: (operation, cause) => {
        // Store messages and stacks can contain private resource paths or SQL parameters.
        const reason = cause instanceof Error ? cause.name : typeof cause;
        logInSession(Effect.logWarning('Audit history coverage is degraded.', { operation, reason }));
      },
      actor: (input) =>
        auditActor(
          input,
          () => {
            const child = agent.context.currentChildRun?.();
            const actorSessionId = child?.runId ?? sessionId;
            const self = context.sessionCommunication
              ?.readPeerGraph?.()
              .peers.find((peer) => peer.sessionId === actorSessionId);
            return {
              kind: 'assistant',
              sessionId: actorSessionId,
              parentSessionId: child?.parentSessionId ?? context.sessionContext?.parentSessionId,
              ...(child && { runId: child.runId, agent: child.agent }),
              profileRef: self?.profile?.id,
              trusted: self?.trustedAssistant,
            };
          },
          () => scope.resolve(PO_HUMAN_IDENTITY_CONTRACT),
        ),
    });
    yield* Effect.acquireRelease(
      Effect.promise(() => scope.provide(PO_AUDIT_RESOURCE_CONTRACT, registry)),
      (release) => Effect.promise(release),
    );
    yield* Effect.acquireRelease(
      Effect.promise(() => scope.provide(PO_AUDIT_TRAIL_CONTRACT, trail)),
      (release) => Effect.promise(release),
    );
    const stop = yield* Effect.promise(async () =>
      mountAuditNamespace(scope, trail, {
        sessionId,
        context,
        voiceActive: () => agent.context.selection.state?.mode?.includes(PO_VOICE_AUTO_MODE_ID) === true,
      }),
    );
    yield* Effect.addFinalizer(() => Effect.sync(stop));
    return trail;
  }),
  {
    id: '@agimon-ai/po-audit-trail/session',
    exclusive: false,
    inject: [PoHeadlessHost, PO_SERVER_SCOPE_CONTRACT, PO_SERVER_HOST_CONTRACT],
  },
);
