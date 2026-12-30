import { t } from '@agimon-ai/po-core/web';
import { pluginApiUrl, sessionApiAddress } from '@agimon-ai/po-core/web';
import { browserTransport } from '@agimon-ai/po-web-security/browser';

import { Refusal } from '../../../../../dataTypes/controlErrors';
import type {
  RunPage,
  SubagentCatalogAgent,
  SubagentCatalogPayload,
  SubagentSteerResult,
} from '../../../../../types/webSubagents';
import { guidanceOutcome, refusal } from './control';
import type { LaunchRequest } from './launchCommand';

/** The team API's address on a session, from the one builder every package API URL shares. */
function teamApiUrl(sessionId: string, path: string): string {
  return pluginApiUrl(sessionApiAddress(sessionId), 'team', path);
}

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
  const response = await browserTransport.fetch(teamApiUrl(sessionId, '/catalog'), {
    signal,
    cache: 'no-store',
  });
  const body: unknown = await response.json();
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
  const response = await browserTransport.fetch(teamApiUrl(sessionId, '/run'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(request),
  });
  const body: unknown = await response.json();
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
    const response = await browserTransport.fetch(teamApiUrl(sessionId, '/steer'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ runId, message, liveOnly: true, expectedRunId: runId }),
    });
    const body: unknown = await response.json();
    if (refusal(response.status, body)) return guidanceOutcome(t, 'failed');
    return guidanceOutcome(t, response.ok && isRecord(body) ? body.state : undefined);
  } catch {
    // A lost or unreadable response cannot prove refusal. Report unconfirmed delivery without replaying the request.
    return guidanceOutcome(t, undefined);
  }
}
export async function steerRun(sessionId: string, runId: string, message: string): Promise<SubagentSteerResult> {
  const response = await browserTransport.fetch(teamApiUrl(sessionId, '/steer'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ runId, message }),
  });
  const body: unknown = await response.json();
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
  const response = await browserTransport.fetch(teamApiUrl(sessionId, '/stop'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ runId }),
  });
  const body: unknown = await response.json();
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
  const response = await browserTransport.fetch(teamApiUrl(sessionId, '/runs') + '?' + new URLSearchParams(query), {
    signal,
    cache: 'no-store',
  });
  const body: unknown = await response.json();
  if (
    !response.ok ||
    !isRecord(body) ||
    !Array.isArray(body.runs) ||
    !body.runs.every((run) => isRecord(run) && typeof run.runId === 'string' && typeof run.task === 'string')
  )
    throw new Error('Invalid Team run response.');
  return { runs: body.runs, ...(typeof body.next === 'number' ? { next: body.next } : {}) };
}
