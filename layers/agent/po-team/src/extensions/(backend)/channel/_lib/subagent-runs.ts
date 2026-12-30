import type {
  HomeProjection,
  PoHubChannelSource as HubChannelSource,
  PoHubSessionScope,
  PoHubChannel as WebHubChannel,
} from '@agimon-ai/po-core/hubChannel';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';

import { homeRuns, runPage } from '../../../../services/runHistory';
import { SUBAGENT_RUNS_TYPE, type RunPage } from '../../../../types/webSubagents';

type SubagentRunsPayload = RunPage & { home?: ReturnType<typeof homeRuns> };

function isSubagentRunsPayload(value: unknown): value is SubagentRunsPayload {
  return typeof value === 'object' && value !== null && Array.isArray((value as { runs?: unknown }).runs);
}

/**
 * The built-in subagents data channel consumes current state from the
 * host-owned direct event bus. Its bounded latest replay seeds late subscribers.
 */
export function createSubagentsChannel(): WebHubChannel {
  return {
    frameType: SUBAGENT_RUNS_TYPE,
    start(host) {
      const scopes = new Map<string, PoHubSessionScope>();
      const latest = new Map<string, { page: RunPage; home: ReturnType<typeof homeRuns> }>();
      const subscriptions = new Map<string, () => void>();
      const source: HubChannelSource = {
        homeFor(scope): HomeProjection {
          const payload = latest.get(scope.sessionId);
          if (!payload?.home) return { coverage: 'unavailable', entities: [] };
          return {
            coverage: payload.home.partial ? 'partial' : 'ready',
            entities: payload.home.runs.map((run) => ({
              id: sha256(JSON.stringify([scope.workspaceId ?? scope.cwd, scope.sessionId, run.runId, run.startedAt])),
              kind:
                run.state === 'failed'
                  ? 'failure'
                  : run.state === 'done'
                    ? 'completed'
                    : run.state === 'stopped'
                      ? 'paused'
                      : run.state,
              title: (run.taskRef || run.task || run.agent).slice(0, 160),
              ...((run.error || run.currentTool)?.trim()
                ? { detail: (run.error || run.currentTool)!.slice(0, 320) }
                : {}),
              updatedAt: new Date(run.lastUpdate).toISOString(),
              sessionId: scope.sessionId,
            })),
          };
        },
        payloadFor(scope) {
          return latest.get(scope.sessionId)?.page;
        },
        sessionAdded(scope) {
          subscriptions.get(scope.sessionId)?.();
          scopes.set(scope.sessionId, scope);
          latest.delete(scope.sessionId);
          const unsubscribe = host.directEvents.subscribe(
            SUBAGENT_RUNS_TYPE,
            scope.sessionId,
            (value) => {
              if (scopes.get(scope.sessionId) !== scope || !isSubagentRunsPayload(value)) return;
              // Older session packages still publish the entire fleet on the direct bus.
              const page = runPage(value.runs);
              if (page.next === undefined && value.next !== undefined) page.next = value.next;
              const home = Array.isArray(value.home?.runs)
                ? value.home
                : homeRuns(value.runs, value.next !== undefined);
              latest.set(scope.sessionId, { page, home });
              host.publish(scope.sessionId, page);
            },
            { replayLatest: true },
          );
          subscriptions.set(scope.sessionId, unsubscribe);
        },
        sessionRemoved(sessionId) {
          subscriptions.get(sessionId)?.();
          subscriptions.delete(sessionId);
          scopes.delete(sessionId);
          latest.delete(sessionId);
        },
        close() {
          for (const unsubscribe of subscriptions.values()) unsubscribe();
          subscriptions.clear();
          scopes.clear();
          latest.clear();
        },
      };
      return source;
    },
  };
}
