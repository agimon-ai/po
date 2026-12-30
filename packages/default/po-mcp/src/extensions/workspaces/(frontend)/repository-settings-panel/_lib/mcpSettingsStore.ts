import { t } from '@agimon-ai/po-core/web';
import { Store } from '@tanstack/store';

import type { McpAuthorizationFlow, McpRepositoryCatalog, McpRepositoryServer } from '../../../../../types/webMcp';
import {
  cancelMcpAuthorization,
  discoverMcpCatalog,
  type McpRequest,
  readMcpAuthorization,
  readMcpCatalog,
  startMcpAuthorization,
} from './mcpSettingsApi';

export interface McpSettingsState {
  repositoryId: string | undefined;
  discoveryEnvironment?: string;
  catalog: McpRepositoryCatalog | undefined;
  authorization: McpAuthorizationFlow | undefined;
  busy: 'loading' | 'discovering' | 'authorizing' | 'cancelling' | undefined;
  error: string | undefined;
}

const MAX_POLL_RETRIES = 5;
const BASE_POLL_MS = 1000;
const MAX_POLL_MS = 8000;
const requestSequences = new Map<string, number>();

function nextSequence(repositoryId: string): number {
  const seq = (requestSequences.get(repositoryId) ?? 0) + 1;
  requestSequences.set(repositoryId, seq);
  return seq;
}

function isLatestSequence(repositoryId: string, seq: number): boolean {
  return requestSequences.get(repositoryId) === seq;
}

export const mcpSettings = new Store<McpSettingsState>({
  repositoryId: undefined,
  catalog: undefined,
  authorization: undefined,
  busy: undefined,
  error: undefined,
});

function selectRepository(repositoryId: string): void {
  if (mcpSettings.state.repositoryId === repositoryId) return;
  mcpSettings.setState(() => ({
    repositoryId,
    catalog: undefined,
    authorization: undefined,
    busy: undefined,
    error: undefined,
  }));
}

function applyFor(repositoryId: string, update: (current: McpSettingsState) => McpSettingsState): void {
  if (mcpSettings.state.repositoryId !== repositoryId) return;
  mcpSettings.setState(update);
}

// Return a safe error through the same path as HTTP failures. Transport exceptions may contain credentials.
function hubRequestFailure() {
  return { error: t('mcp.ui.theCockpitHubIsUnreachable', 'The cockpit hub is unreachable.') };
}

function authorizationRefreshFailure() {
  return {
    error: t('mcp.ui.theAuthorizationStatusCouldNotBeRefreshed', 'The authorization status could not be refreshed.'),
  };
}

export async function loadMcpSettings(request: McpRequest, repositoryId: string): Promise<void> {
  selectRepository(repositoryId);
  const seq = nextSequence(repositoryId);
  mcpSettings.setState((current) => ({ ...current, busy: 'loading', error: undefined }));
  const result = await readMcpCatalog(request, repositoryId).catch(hubRequestFailure);
  if (!isLatestSequence(repositoryId, seq)) return;
  applyFor(repositoryId, (current) =>
    'error' in result
      ? { ...current, busy: undefined, error: result.error }
      : { ...current, busy: undefined, catalog: result.value, discoveryEnvironment: undefined, error: undefined },
  );
}

export async function discoverMcpSettings(
  requestWithStepUp: McpRequest,
  repositoryId: string,
  environmentId?: string,
): Promise<void> {
  selectRepository(repositoryId);
  const seq = nextSequence(repositoryId);
  mcpSettings.setState((current) => ({ ...current, busy: 'discovering', error: undefined }));
  const result = await discoverMcpCatalog(requestWithStepUp, repositoryId, environmentId).catch(hubRequestFailure);
  if (!isLatestSequence(repositoryId, seq)) return;
  applyFor(repositoryId, (current) =>
    'error' in result
      ? { ...current, busy: undefined, error: result.error }
      : { ...current, busy: undefined, catalog: result.value, discoveryEnvironment: environmentId, error: undefined },
  );
}

export async function authorizeMcpServer(
  requestWithStepUp: McpRequest,
  repositoryId: string,
  serverName: string,
  environmentId?: string,
  expectedPluginOwner?: McpRepositoryServer['pluginOwner'],
): Promise<void> {
  selectRepository(repositoryId);
  mcpSettings.setState((current) => ({ ...current, busy: 'authorizing', error: undefined }));
  const result = await startMcpAuthorization(
    requestWithStepUp,
    repositoryId,
    serverName,
    environmentId,
    expectedPluginOwner,
  ).catch(hubRequestFailure);
  applyFor(repositoryId, (current) =>
    'error' in result
      ? { ...current, busy: undefined, error: result.error }
      : { ...current, busy: undefined, authorization: result.value, error: undefined },
  );
}

export async function checkMcpAuthorization(
  request: McpRequest,
  repositoryId: string,
  flowId: string,
  onCompleted: () => void,
): Promise<boolean> {
  const result = await readMcpAuthorization(request, repositoryId, flowId).catch(authorizationRefreshFailure);
  if ('error' in result) {
    applyFor(repositoryId, (current) => ({ ...current, error: result.error }));
    return false;
  }
  applyFor(repositoryId, (current) => ({ ...current, authorization: result.value, error: undefined }));
  if (result.value.status === 'completed') onCompleted();
  return true;
}

export function followMcpAuthorization(
  request: McpRequest,
  repositoryId: string,
  flowId: string,
  onCompleted: () => void,
): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  const schedule = (delayMs: number) => {
    if (stopped) return;
    timer = setTimeout(() => void poll(), delayMs);
  };
  const poll = async (): Promise<void> => {
    if (stopped) return;
    const result = await readMcpAuthorization(request, repositoryId, flowId).catch(authorizationRefreshFailure);
    if (stopped) return;
    if ('error' in result) {
      failures += 1;
      if (failures >= MAX_POLL_RETRIES) {
        applyFor(repositoryId, (current) => ({ ...current, error: result.error }));
        return;
      }
      schedule(Math.min(BASE_POLL_MS * 2 ** (failures - 1), MAX_POLL_MS));
      return;
    }
    failures = 0;
    applyFor(repositoryId, (current) => ({ ...current, authorization: result.value, error: undefined }));
    if (result.value.status === 'completed') {
      onCompleted();
      return;
    }
    if (['failed', 'cancelled', 'expired'].includes(result.value.status)) return;
    schedule(BASE_POLL_MS);
  };
  void poll();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}

export async function cancelMcpFlow(
  requestWithStepUp: McpRequest,
  repositoryId: string,
  flowId: string,
): Promise<void> {
  if (mcpSettings.state.repositoryId !== repositoryId) return;
  applyFor(repositoryId, (current) => ({ ...current, busy: 'cancelling', error: undefined }));
  const result = await cancelMcpAuthorization(requestWithStepUp, repositoryId, flowId).catch(hubRequestFailure);
  applyFor(repositoryId, (current) =>
    'error' in result
      ? { ...current, busy: undefined, error: result.error }
      : { ...current, busy: undefined, authorization: result.value, error: undefined },
  );
}
