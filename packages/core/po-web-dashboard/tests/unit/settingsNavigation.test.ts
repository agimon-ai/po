import { defineSlot, defineWebPlugin } from '@agimon-ai/po-core/web';
import { afterEach, expect, it, vi } from 'vitest';

import { settingsPanelSlot } from '../../src/web/components/SettingsPanelSlot';
import { resetWebPlugins, webPluginRegistryForHost } from '../../src/web/lib/pluginRegistry';
import { canonicalSettingsSection } from '../../src/web/lib/settingsNavigation';
import {
  applySessionInteractions,
  applySessionsSnapshot,
  markHostAuthOwnerChanged,
  resetSessions,
} from '../../src/web/stores/sessionsStore';
import {
  recordSettingsTransition,
  resetSettingsReturn,
  settingsReturnStore,
} from '../../src/web/stores/settingsReturnStore';
import { applyWorkspacesSnapshot, resetWorkspaces } from '../../src/web/stores/workspacesStore';

const host = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
afterEach(() => {
  resetSessions();
  resetWorkspaces();
  resetWebPlugins();
  resetSettingsReturn();
});

it('replaces the legacy route without making Back stop at the alias', () => {
  expect(canonicalSettingsSection('environment')).toBe('vault');
  expect(canonicalSettingsSection(host + '/environment')).toBe(host + '/vault');
  expect(canonicalSettingsSection('repository-environment')).toBe('repository-environment');
  // Presets is a section of Extensions now.
  expect(canonicalSettingsSection('presets')).toBe('extensions');
  expect(canonicalSettingsSection(host + '/presets')).toBe(host + '/extensions');
  const old = '/settings/' + host + '%2Fenvironment';
  recordSettingsTransition('/session/a/files', '/settings/providers');
  recordSettingsTransition({ pathname: '/settings/providers', search: { workspace: 'ws' } }, old);
  recordSettingsTransition(old, '/settings/' + host + '%2Fvault');
  expect(settingsReturnStore.state).toEqual({
    origin: { kind: 'session', sessionId: 'a', tab: 'files' },
    previousSettingsSection: { section: 'providers', workspaceId: 'ws' },
  });
});

it('only gives the matching host environment fill the Vault transport', () => {
  const slot = 'vault.environment';
  const component = () => null;
  const panel = { id: 'vault', label: 'Vault', detail: '', component };
  const vault = defineWebPlugin({ id: 'vault', slots: [defineSlot({ slot })], settingsPanels: [panel] });
  const registry = webPluginRegistryForHost(host);
  registry.installWebPlugins([
    vault,
    defineWebPlugin({ id: 'environment', fills: [{ slot, id: 'environment', component }] }),
  ]);
  const installed = registry.pluginSettingsPanels()[0]!;
  const render = settingsPanelSlot(installed, host);
  expect(render?.(slot, { environmentId: 'work' })).toMatchObject({
    type: component,
    props: { environmentId: 'work' },
  });
  expect(render?.('other.slot', {})).toBeNull();
  expect(settingsPanelSlot(installed, other)).toBeUndefined();
  const second = webPluginRegistryForHost(other);
  second.installWebPlugins([
    vault,
    defineWebPlugin({ id: 'unrelated', fills: [{ slot, id: 'environment', component }] }),
  ]);
  expect(settingsPanelSlot(second.pluginSettingsPanels()[0]!, other)?.(slot, {})).toBeNull();
});

it('returns null for missing Vault fills even with a live workspace origin', () => {
  const registry = webPluginRegistryForHost(host);
  registry.installWebPlugins([
    defineWebPlugin({
      id: 'vault',
      slots: [defineSlot({ slot: 'vault.environment' }), defineSlot({ slot: 'vault.accounts' })],
      settingsPanels: [{ id: 'vault', label: 'Vault', detail: '', component: () => null }],
    }),
  ]);
  applyWorkspacesSnapshot({ workspaces: [{ id: 'repo', root: '/repo' }] }, host);
  applySessionsSnapshot({ sessions: [{ id: 'start', createdAt: '2025', workspaceId: 'repo' }] }, host);
  const sessionId = host + '/start';
  applySessionInteractions({ [sessionId]: true }, host);
  const request = vi.fn(async () => new Response());
  const render = settingsPanelSlot(registry.pluginSettingsPanels()[0]!, host, {
    workspaceId: host + '/repo',
    sessionId,
    request,
  })!;
  expect(render('vault.environment', { environmentId: 'work' })).toBeNull();
  expect(render('vault.accounts', { environmentId: 'work', environmentLabel: 'Work', query: '' })).toBeNull();
  expect(request).not.toHaveBeenCalled();
});

it('only binds the originating live workspace and exposes fixed MCP operations, never the transports', async () => {
  const slot = 'vault.accounts';
  const component = () => null;
  const registry = webPluginRegistryForHost(host);
  registry.installWebPlugins([
    defineWebPlugin({
      id: 'vault',
      slots: [defineSlot({ slot })],
      settingsPanels: [{ id: 'vault', label: 'Vault', detail: '', component }],
    }),
    defineWebPlugin({ id: 'other', fills: [{ slot, id: 'accounts', component: () => null }] }),
    defineWebPlugin({
      id: 'mcp',
      fills: [
        { slot, id: 'wrong', component: () => null },
        { slot, id: 'accounts', component },
      ],
    }),
  ]);
  const panel = registry.pluginSettingsPanels()[0]!;
  const workspaceId = host + '/repo';
  const sessionId = host + '/start';
  const request = vi.fn(async () => new Response());
  const context = { workspaceId, sessionId, request };
  const selection = {
    environmentId: 'work',
    environmentLabel: 'Work',
    query: 'mail',
    request,
    requestWithStepUp: request,
  };
  const render = settingsPanelSlot(panel, host, context)!;
  for (const owner of [host, other]) {
    applyWorkspacesSnapshot(
      {
        workspaces: [
          { id: 'first', root: '/first' },
          { id: 'repo', name: 'Project', root: '/private' },
        ],
      },
      owner,
    );
    applySessionsSnapshot({ sessions: [{ id: 'start', createdAt: '2025', workspaceId: 'repo' }] }, owner);
  }
  expect(render(slot, selection)).toBeNull();
  applySessionInteractions({ [sessionId]: true }, host);
  expect(settingsPanelSlot(panel, host)?.(slot, selection)).toBeNull();
  for (const wrong of [
    { workspaceId: other + '/repo' },
    { workspaceId: host + '/first' },
    { sessionId: other + '/start' },
    { sessionId: host + '/gone' },
  ]) {
    expect(settingsPanelSlot(panel, host, { ...context, ...wrong })?.(slot, selection)).toBeNull();
  }
  const element = render(slot, selection);
  expect(element?.type).toBe(component);
  const props = element!.props as Record<string, (...args: string[]) => Promise<Response>>;
  expect(props.workspace).toEqual({ id: 'repo', label: 'Project' });
  expect(props).not.toHaveProperty('request');
  expect(props).not.toHaveProperty('requestWithStepUp');
  await props.readCatalog!();
  await props.authorize!('mail');
  await props.readAuthorization!('flow');
  await props.cancelAuthorization!('flow');
  const base = '/api/workspaces/repo/plugins/mcp/repository';
  expect(request.mock.calls).toEqual([
    [base + '?repositoryId=repo&environmentId=work', undefined],
    [
      base + '/authorize',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ repositoryId: 'repo', serverName: 'mail', environmentId: 'work' }),
      }),
    ],
    [base + '/authorize/flow?repositoryId=repo', { method: 'GET' }],
    [base + '/authorize/flow?repositoryId=repo', { method: 'DELETE' }],
  ]);
  await expect(props.cancelAuthorization!('..')).rejects.toThrow();
  applySessionInteractions({}, host);
  expect(render(slot, selection)).toBeNull();
  await expect(props.authorize!('mail')).rejects.toThrow();
  applySessionInteractions({ [sessionId]: true }, host);
  markHostAuthOwnerChanged(host);
  await expect(props.readAuthorization!('flow')).rejects.toThrow('Workspace access lost');
  await expect(props.authorize!('mail')).rejects.toThrow('Workspace access lost');
  await expect(props.cancelAuthorization!('flow')).rejects.toThrow('Workspace access lost');
  await expect(props.readCatalog!()).rejects.toThrow('Workspace access lost');
  const rebound = render(slot, selection)!.props as typeof props;
  applyWorkspacesSnapshot({ workspaces: [] }, host);
  expect(render(slot, selection)).toBeNull();
  await expect(rebound.readCatalog!()).rejects.toThrow();
  expect(request).toHaveBeenCalledTimes(4);
});
