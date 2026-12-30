import { HostTelemetry } from '@agimon-ai/po-contract';
import { PO_CHILD_SESSION_HOOK_REGISTRY_CONTRACT } from '@agimon-ai/po-core/childSession';
import { PO_CODEMODE_CONTRACT } from '@agimon-ai/po-core/codemode';
import { PoHeadlessHost } from '@agimon-ai/po-core/headless';
import { PO_INTELLIGENCE_AUTHORITY_CONTRACT, PO_INTELLIGENCE_CONTRACT } from '@agimon-ai/po-core/intelligence';
import { PO_LANG_CONTRACT, PO_PERSON_LOCALE_CONTRACT } from '@agimon-ai/po-core/locale';
import { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { PO_WORKFLOW_CONTEXT_CONTRACT } from '@agimon-ai/po-core/workflow';
import { Effect, Option } from 'effect';

import { PACKAGE_NAME } from '../../../../../constants/telemetry';
import { PO_RETAINED_LOG_QUERIES } from '../../../../../schemas/logQueryContract';
import { LOGSINK_TOOL_NAMES } from '../../../../../schemas/logsink';
import { PO_LOG_METRICS_CONTRACT } from '../../../../../schemas/metricsContract';
import { createLogIntelligenceContributor } from '../../../../../services/intelligenceContribution';
import { createLogsinkOperations } from '../../../../../services/logsink';
import { createLogsinkNamespace } from '../../../../../services/logsinkNamespace';
import { collectUsageInventory } from '../../../../../services/logsinkUsage';
import { createMetricsForwarder } from '../../../../../services/metricsForwarder';
import { createServerTelemetry } from '../../../../../services/serverTelemetry';

// po-codemode is optional: resolve its services through Effect DI tags and take only its types.

/** Builds the session's telemetry runtime and Log Sink queries; cleanup runs when the root's scope closes. */
export const createLogServerRoot = Effect.gen(function* () {
  const agent = yield* PoHeadlessHost;
  const invocation = yield* PoInvocation;
  const host = yield* PO_SERVER_HOST_CONTRACT;
  const scope = yield* PO_SERVER_SCOPE_CONTRACT;
  const owner = new AbortController();
  yield* Effect.addFinalizer(() => Effect.sync(() => owner.abort()));
  const ownerSignal = owner.signal;
  // A host that keeps its own metrics binds a store; every other host binds none and keeps the log sink.
  const metrics = yield* createMetricsForwarder({
    resolve: () => scope.resolve(PO_LOG_METRICS_CONTRACT),
    onDiagnostic: (message) => host.context.onNotice(message),
  });
  // Without a borrowed pipeline, let the platform telemetry adapter honor the session's export settings.
  const hostTelemetry = Option.getOrUndefined(yield* Effect.serviceOption(HostTelemetry));
  const runtime = yield* createServerTelemetry(
    {
      resolveWorkflowContext: () => scope.resolve(PO_WORKFLOW_CONTEXT_CONTRACT),
      resolveChildSessionHookRegistry: () => scope.resolve(PO_CHILD_SESSION_HOOK_REGISTRY_CONTRACT),
      metrics,
      ...(hostTelemetry === undefined ? {} : { host: hostTelemetry }),
    },
    (key, fallback, vars) =>
      scope.resolve(PO_LANG_CONTRACT)?.t(scope.resolve(PO_PERSON_LOCALE_CONTRACT)?.read(), key, fallback, vars),
    invocation,
  );
  const sessionId = agent.context.sessionId;
  const logQueries = sessionId
    ? createLogsinkOperations({
        sessionId,
        retained: () => scope.resolve(PO_RETAINED_LOG_QUERIES),
        homeDirectory: host.context.homeDirectory,
        inventory: () => collectUsageInventory(agent, scope.resolve(PO_CODEMODE_CONTRACT)),
        authorize(signal) {
          ownerSignal.throwIfAborted();
          signal?.throwIfAborted();
          agent.assertActive(PACKAGE_NAME);
          if (agent.context.sessionId !== sessionId) throw new Error('Log Sink session changed.');
          return signal ? AbortSignal.any([ownerSignal, signal]) : ownerSignal;
        },
      })
    : undefined;
  if (logQueries) {
    const stop = scope.follow(PO_CODEMODE_CONTRACT, (codemode) => {
      const registration = codemode.register(PACKAGE_NAME, createLogsinkNamespace(logQueries));
      const restriction = agent.registerToolRestriction({ excludedTools: LOGSINK_TOOL_NAMES });
      return () => {
        restriction.dispose();
        registration.dispose();
      };
    });
    yield* Effect.addFinalizer(() => Effect.sync(stop));
    const stopIntelligence = scope.follow(PO_INTELLIGENCE_CONTRACT, (intelligence) => {
      const registration = intelligence.register(
        createLogIntelligenceContributor({
          readSummary: (signal) =>
            logQueries.linkedIssueSummary({ scope: 'session', limit: 8 }, signal).catch(() => undefined),
          getSourceContext: () => {
            if (ownerSignal.aborted || agent.context.sessionId !== sessionId) return undefined;
            const authorityService = scope.resolve(PO_INTELLIGENCE_AUTHORITY_CONTRACT);
            if (!authorityService) return undefined;
            let verified;
            try {
              verified = authorityService.resolve();
            } catch {
              return undefined;
            }
            if (verified.sessionId !== sessionId) return undefined;
            return Object.freeze({
              sessionId: verified.sessionId,
              sessionGeneration: verified.sessionGeneration,
              partitionKey: verified.partitionKey,
              lane: verified.lane,
              ...(verified.workspaceId !== undefined ? { workspaceId: verified.workspaceId } : {}),
              ...(verified.spaceId !== undefined ? { spaceId: verified.spaceId } : {}),
              ...(verified.parentSpaceId !== undefined ? { parentSpaceId: verified.parentSpaceId } : {}),
              ...(verified.seatId !== undefined ? { seatId: verified.seatId } : {}),
            });
          },
          isActive: () => !ownerSignal.aborted && agent.context.sessionId === sessionId,
        }),
      );
      return () => registration.dispose();
    });
    yield* Effect.addFinalizer(() => Effect.sync(stopIntelligence));
  }
  return { ...runtime, logQueries };
});
export type LogServerScope = Effect.Success<typeof createLogServerRoot>;
