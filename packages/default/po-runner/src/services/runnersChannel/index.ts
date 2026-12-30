import type { PoHubChannel, PoHubChannelSource } from '@agimon-ai/po-core/hubChannel';

import { RUNNER_RUNS_TYPE } from '../../constants/webRunners';
import { type RunnerRunView } from '../../types/webRunners';

function runnerPayload(value: unknown): value is { runs: RunnerRunView[] } {
  return typeof value === 'object' && value !== null && Array.isArray((value as { runs?: unknown }).runs);
}

/**
 * The runners data channel consumes lifecycle-owned snapshots from the session
 * server. Durable registry files are read by the owning session only, never by
 * this hub channel.
 */
export function createRunnersChannel(): PoHubChannel {
  return {
    frameType: RUNNER_RUNS_TYPE,
    start(host) {
      const latest = new Map<string, { runs: RunnerRunView[] }>();
      const scriptsActive = new Set<string>();
      const scriptsPresent = new Set<string>();
      const payloadFor = (id: string) => {
        const payload = latest.get(id);
        const active = scriptsActive.has(id);
        const present = scriptsPresent.has(id);
        if (!active && !present) return payload;
        return {
          ...(payload ?? { runs: [] }),
          ...(active ? { scriptsActive: true as const } : {}),
          ...(present ? { scriptsPresent: true as const } : {}),
        };
      };
      const subscriptions = new Map<string, () => void>();
      const source: PoHubChannelSource = {
        payloadFor(scope) {
          return payloadFor(scope.sessionId);
        },
        sessionAdded(scope) {
          subscriptions.get(scope.sessionId)?.();
          latest.delete(scope.sessionId);
          scriptsActive.delete(scope.sessionId);
          scriptsPresent.delete(scope.sessionId);
          const unsubscribeRuns = host.directEvents.subscribe(
            RUNNER_RUNS_TYPE,
            scope.sessionId,
            (payload) => {
              if (!runnerPayload(payload)) return;
              latest.set(scope.sessionId, payload);
              host.publish(scope.sessionId, payloadFor(scope.sessionId));
            },
            { replayLatest: true },
          );
          // Codemode already publishes this session-scoped feed on the hub event bus.
          const unsubscribeScripts = host.directEvents.subscribe(
            'codemode_background',
            scope.sessionId,
            (payload) => {
              const scripts = (payload as { scripts?: unknown } | null)?.scripts;
              if (!Array.isArray(scripts)) return;
              const active = scripts.some((script: { status?: unknown } | null) => script?.status === 'running');
              const present = scripts.length > 0;
              if (active === scriptsActive.has(scope.sessionId) && present === scriptsPresent.has(scope.sessionId))
                return;
              if (active) scriptsActive.add(scope.sessionId);
              else scriptsActive.delete(scope.sessionId);
              if (present) scriptsPresent.add(scope.sessionId);
              else scriptsPresent.delete(scope.sessionId);
              host.publish(scope.sessionId, payloadFor(scope.sessionId) ?? { runs: [] });
            },
            { replayLatest: true },
          );
          subscriptions.set(scope.sessionId, () => {
            unsubscribeRuns();
            unsubscribeScripts();
          });
        },
        sessionRemoved(sessionId) {
          subscriptions.get(sessionId)?.();
          subscriptions.delete(sessionId);
          latest.delete(sessionId);
          scriptsActive.delete(sessionId);
          scriptsPresent.delete(sessionId);
        },
        close() {
          for (const unsubscribe of subscriptions.values()) unsubscribe();
          subscriptions.clear();
          latest.clear();
          scriptsActive.clear();
          scriptsPresent.clear();
        },
      };
      return source;
    },
  };
}
