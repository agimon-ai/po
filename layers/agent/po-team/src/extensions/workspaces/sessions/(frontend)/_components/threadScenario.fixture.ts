import type { SessionLiveStatus } from '@agimon-ai/po-core/web';

import type { SubagentRun } from '../../../../../types/webSubagents';
const notices: Record<string, string> = {
  SteerDelivered: 'Guidance delivered.',
  SteerLegacyResumed: 'The older server resumed this run.',
  SteerUnconfirmed: 'Delivery is unconfirmed.',
  SteerLostResponse: 'Connection lost. Delivery is unconfirmed.',
  SteerRejected: 'Guidance was not sent.',
};
export function threadScenario(name: string) {
  const now = 1797397354620;
  const state = name === 'Finished' ? 'done' : name === 'FailedOnlyFleet' ? 'failed' : 'running';
  const withheld = name === 'PromptWithheld';
  const run: SubagentRun = {
    runId: 'run-8f21',
    agent: 'po-planner',
    identity: 'ada-planner-1',
    state,
    rawState: state,
    task: withheld ? '' : 'Review session history',
    promptWithheld: withheld,
    cwd: '/repo',
    startedAt: now - 180000,
    lastUpdate: now,
    endedAt: now,
    tail: [],
  };
  const runs =
    name === 'Gone' || name === 'StoppingFeedGap'
      ? []
      : name === 'IdenticalTasks'
        ? [run, { ...run, runId: 'run-8f22' }]
        : [run];
  const status: SessionLiveStatus = {
    authorization:
      name === 'ReadOnlyViewer'
        ? 'read-only'
        : name === 'ReadRevoked'
          ? 'denied'
          : name === 'Offline'
            ? 'cached-authorized'
            : 'interactive',
    connection: name === 'Offline' ? 'offline' : 'connected',
    freshness: 'live',
    authGeneration: 'story',
  };
  const notice = notices[name];
  const held =
    name === 'SteerLostResponse' || name === 'SteerUnconfirmed' ? 'Please check the second file.' : undefined;
  const uncertain = name === 'StopUncertain' ? [run.runId] : [];
  return {
    status,
    run,
    overview: name === 'FailedOnlyFleet' || name === 'IdenticalTasks',
    receipt: notice ? { notice, held } : undefined,
    fleet: { loaded: true, runs, uncertain, stopRequested: name === 'StoppingFeedGap' ? [run.runId] : uncertain },
  };
}
