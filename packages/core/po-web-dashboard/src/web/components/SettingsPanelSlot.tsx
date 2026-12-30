import { pluginApiBase } from '@agimon-ai/po-core/web';
import { createElement, type ComponentType } from 'react';

import { qualifyHostId, splitHostId } from '../lib/hostIdentity';
import { webPluginRegistryForHost, type InstalledSettingsPanel } from '../lib/pluginRegistry';
import { isVaultEnvironmentId } from '../lib/settingsNavigation';
import { sessionsStore } from '../stores/sessionsStore';
import { workspacesStore } from '../stores/workspacesStore';

interface AccountsContext {
  workspaceId: string;
  sessionId?: string;
  request(input: string, init?: RequestInit): Promise<Response>;
}

function accountsWorkspace(hostId: string | undefined, { workspaceId, sessionId }: AccountsContext) {
  const owner = splitHostId(workspaceId);
  const id = owner?.localId ?? workspaceId;
  if (owner?.hostId !== hostId || !/^[a-zA-Z0-9_-]+$/u.test(id)) return;
  const workspace = workspacesStore.state.byId[workspaceId];
  if (workspace?.id !== workspaceId || workspace.available === false) return;
  if (sessionId !== undefined) {
    const entry = sessionsStore.state.byId[sessionId];
    if (
      splitHostId(sessionId)?.hostId !== hostId ||
      entry?.canInteract !== true ||
      entry.summary.workspaceId !== workspaceId
    )
      return;
  }
  return { id, label: workspace.name || id };
}

function accountProps(hostId: string | undefined, context: AccountsContext, props: object) {
  const workspace = accountsWorkspace(hostId, context);
  const { environmentId, environmentLabel, query } = props as Record<string, unknown>;
  if (
    !workspace ||
    !isVaultEnvironmentId(environmentId) ||
    typeof environmentLabel !== 'string' ||
    typeof query !== 'string'
  )
    return;
  const authEpoch = () => sessionsStore.state.hostAuthOwnerEpochs?.[hostId ?? 'default'] ?? 0;
  const epoch = authEpoch();
  const repositoryId = workspace.id;
  const base = pluginApiBase({ scope: 'workspace', workspaceId: repositoryId }, 'mcp') + '/repository';
  const request = async (path: string, init?: RequestInit) => {
    if (epoch !== authEpoch() || accountsWorkspace(hostId, context)?.id !== repositoryId)
      throw new Error('Workspace access lost');
    return context.request(base + path, init);
  };
  const flow = async (flowId: string, method: 'GET' | 'DELETE') => {
    if (typeof flowId !== 'string' || !/^[a-zA-Z0-9_-]+$/u.test(flowId)) throw new Error('Invalid authorization flow');
    return request('/authorize/' + flowId + '?repositoryId=' + repositoryId, { method });
  };
  return {
    workspace,
    environmentId,
    environmentLabel,
    query,
    readCatalog: () => request('?' + new URLSearchParams({ repositoryId, environmentId })),
    authorize: (serverName: string, expectedPluginOwner?: { pluginId: string; pluginName: string }) =>
      request('/authorize', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ repositoryId, serverName, environmentId, expectedPluginOwner }),
      }),
    readAuthorization: (flowId: string) => flow(flowId, 'GET'),
    cancelAuthorization: (flowId: string) => flow(flowId, 'DELETE'),
  };
}

/** Neither another host nor an unrelated fill gets the panel's authenticated transport. */
export function settingsPanelSlot(panel: InstalledSettingsPanel, hostId?: string, context?: AccountsContext) {
  const owner = splitHostId(panel.pluginId);
  if (panel.id !== 'vault' || (owner?.localId ?? panel.pluginId) !== 'vault' || (owner && owner.hostId !== hostId))
    return undefined;
  return (slot: string, props: object) => {
    const accounts = slot === 'vault.accounts';
    if (!accounts && slot !== 'vault.environment') return null;
    const plugin = accounts ? 'mcp' : 'environment';
    const expected = hostId === undefined ? plugin : qualifyHostId(hostId, plugin);
    const fill = webPluginRegistryForHost(hostId)
      .hostSlotFills(slot)
      .find(({ pluginId, id }) => pluginId === expected && id === (accounts ? 'accounts' : 'environment'));
    const Component = fill?.component as ComponentType<object> | undefined;
    if (!Component) return null;
    if (!accounts) return createElement(Component, props);
    if (!context || owner?.hostId !== hostId) return null;
    const bound = accountProps(hostId, context, props);
    return bound
      ? createElement(Component, {
          ...bound,
          key: JSON.stringify([context.workspaceId, context.sessionId, bound.environmentId]),
        })
      : null;
  };
}
