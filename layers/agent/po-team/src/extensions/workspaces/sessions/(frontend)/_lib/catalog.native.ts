import { t } from '@agimon-ai/po-core/native';
import { createApiClient, defineApiRoutes, nativeApiTransport, sessionApiAddress } from '@agimon-ai/po-core/native';

import { Refusal } from '../../../../../dataTypes/controlErrors';
import type {
  RunPage,
  SubagentCatalogAgent,
  SubagentCatalogPayload,
  SubagentSteerResult,
} from '../../../../../types/webSubagents';
import { guidanceOutcome, refusal } from './control';
import type { LaunchRequest } from './launchCommand';

const routes = defineApiRoutes({
  catalog: { method: 'GET', path: '/catalog' },
  runs: { method: 'GET', path: '/runs', query: ['runId', 'offset'] },
  run: { method: 'POST', path: '/run' },
  steer: { method: 'POST', path: '/steer' },
  stop: { method: 'POST', path: '/stop' },
});
const api = createApiClient(routes, {
  scopes: ['session'],
  basePath: 'team',
  transport: nativeApiTransport,
  sessionAddress: sessionApiAddress,
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStrings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isAgent(value: unknown): value is SubagentCatalogAgent {
  return (
    isRecord(value) &&
    typeof value.name === 'string' &&
    typeof value.description === 'string' &&
    typeof value.filePath === 'string' &&
    ['project', 'user', 'plugin'].includes(String(value.source)) &&
    (value.packageName === undefined || typeof value.packageName === 'string') &&
    (value.model === undefined || typeof value.model === 'string') &&
    isStrings(value.fallbackModels) &&
    isStrings(value.tools) &&
    isStrings(value.skills) &&
    isStrings(value.extensions) &&
    (value.defaultContext === 'fresh' || value.defaultContext === 'fork')
  );
}

/** Read the selected session's catalog through the host's authenticated HTTP transport. */
export async function fetchCatalog(sessionId: string, signal: AbortSignal): Promise<SubagentCatalogPayload> {
  const response = await api.session(sessionId).catalog({
    signal,
  });
  const body: unknown = response.data;
  if (!response.ok) {
    throw new Error(
      isRecord(body) && typeof body.error === 'string'
        ? body.error
        : t('team.error.catalogFailed', 'Agent catalog could not be loaded ({status}).', { status: response.status }),
    );
  }
  if (
    !isRecord(body) ||
    typeof body.cwd !== 'string' ||
    !Array.isArray(body.agents) ||
    !body.agents.every(isAgent) ||
    !isStrings(body.models)
  ) {
    throw new Error(t('team.error.invalidCatalog', 'The server returned an invalid agent catalog.'));
  }
  return { cwd: body.cwd, agents: body.agents, models: body.models };
}

/** Launch on the selected session host, without submitting a parent prompt. */
export async function launchAgent(sessionId: string, request: LaunchRequest): Promise<string> {
  const response = await api.session(sessionId).run({
    body: request,
  });
  const body: unknown = response.data;
  if (!response.ok) {
    throw new Error(
      isRecord(body) && typeof body.error === 'string'
        ? body.error
        : t('team.error.launchFailed', 'Agent could not be launched ({status}).', { status: response.status }),
    );
  }
  if (!isRecord(body) || typeof body.runId !== 'string' || body.runId === '')
    throw new Error(t('team.error.invalidRun', 'The server returned an invalid run ID.'));
  return body.runId;
}

function isSteerState(value: unknown): value is SubagentSteerResult['state'] {
  return value === 'delivered' || value === 'failed' || value === 'pending';
}

/** Steer one run on the selected session host, without submitting a parent prompt. */
export async function steerLive(sessionId: string, runId: string, message: string) {
  try {
    const response = await api.session(sessionId).steer({
      body: { runId, message, liveOnly: true, expectedRunId: runId },
    });
    const body: unknown = response.data;
    if (refusal(response.status, body)) return guidanceOutcome(t, 'failed');
    return guidanceOutcome(t, response.ok && isRecord(body) ? body.state : undefined);
  } catch {
    // A lost or unreadable response cannot prove refusal. Report unconfirmed delivery without replaying the request.
    return guidanceOutcome(t, undefined);
  }
}
export async function steerRun(sessionId: string, runId: string, message: string): Promise<SubagentSteerResult> {
  const response = await api.session(sessionId).steer({
    body: { runId, message },
  });
  const body: unknown = response.data;
  if (!response.ok) {
    throw new Error(
      isRecord(body) && typeof body.error === 'string'
        ? body.error
        : t('team.error.guidanceFailed', 'Guidance could not be sent ({status}).', { status: response.status }),
    );
  }
  if (!isRecord(body) || !isSteerState(body.state) || typeof body.message !== 'string')
    throw new Error(t('team.error.invalidSteer', 'The server returned an invalid steer result.'));
  return { state: body.state, message: body.message };
}

/** Ask the selected session host to stop one run; the run's own status reports when it has. */
export async function stopRun(sessionId: string, runId: string): Promise<string> {
  const response = await api.session(sessionId).stop({
    body: { runId },
  });
  const body: unknown = response.data;
  if (refusal(response.status, body))
    throw new Refusal({ message: t('team.ui.control.refused', 'Stop was not submitted.') });
  if (!response.ok || !isRecord(body) || typeof body.requestId !== 'string')
    throw new Error(t('team.ui.control.stopUnknown', 'Stop is unconfirmed. Check the run status.'));
  return body.requestId;
}

export async function readRuns(
  sessionId: string,
  query: { runId: string } | { offset: string },
  signal: AbortSignal,
): Promise<RunPage> {
  const response = await api.session(sessionId).runs({ query, signal });
  const body: unknown = response.data;
  if (
    !response.ok ||
    !isRecord(body) ||
    !Array.isArray(body.runs) ||
    !body.runs.every((run) => isRecord(run) && typeof run.runId === 'string' && typeof run.task === 'string')
  )
    throw new Error('Invalid Team run response.');
  return { runs: body.runs, ...(typeof body.next === 'number' ? { next: body.next } : {}) };
}
