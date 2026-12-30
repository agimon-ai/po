import { useT } from '@agimon-ai/po-core/web';
import {
  SettingsDescription,
  SettingsHeader,
  SettingsPage,
  SettingsSection,
  SettingsSectionDescription,
  SettingsSectionHeader,
  SettingsSectionTitle,
  SettingsTitle,
} from '@agimon-ai/po-web-components';
import {
  browserTransport,
  browserTransportForHost,
  fetchWithStepUp,
  fetchWithStepUpForHost,
} from '@agimon-ai/po-web-security/browser';
import { useSearch } from '@tanstack/react-router';
import { useStore } from '@tanstack/react-store';
import { useCallback, useMemo } from 'react';

import { RemoteControlTabs } from '../features/settings/RemoteControlTabs';
import { defaultHostId, splitHostId } from '../lib/hostIdentity';
import type { InstalledSettingsPanel } from '../lib/pluginRegistry';
import { liveSessionOptions } from '../lib/sessionRailModel';
import { settingsContributionCopy } from '../lib/settingsSections';
import { sessionsStore } from '../stores/sessionsStore';
import { settingsReturnStore } from '../stores/settingsReturnStore';
import { useOpenSettings } from '../stores/usePluginSlotProps';
import { workspacesStore } from '../stores/workspacesStore';
import { settingsPanelSlot } from './SettingsPanelSlot';

/**
 * The frame around a settings page a package draws itself.
 *
 * The host keeps the heading here rather than leaving it to the plugin, so a
 * self-drawn page carries the same label and detail the menu showed and the
 * reader does not have to trust each package to repeat them. Everything below
 * the heading belongs to the package.
 *
 * The transport is the host's for the same reason the repository panel's is:
 * only the host knows whether the page is being read over a tunnel, and a
 * plugin calling bare fetch would send plaintext to the relay.
 */

const requestThroughHost = (input: string, init?: RequestInit): Promise<Response> =>
  browserTransport.fetch(input, init);

interface SettingsPanelHostProps {
  panel: InstalledSettingsPanel;
  isSignedInWorkerOrigin?: boolean;
  /** Draw the panel as a section of a host page (Extensions), under a section heading, not a page heading. */
  embedded?: boolean;
  openDevices?: boolean;
}

export function SettingsPanelHost({
  panel,
  isSignedInWorkerOrigin,
  embedded = false,
  openDevices = false,
}: SettingsPanelHostProps) {
  const t = useT();
  const Panel = panel.component;
  const environmentId = useSearch({
    strict: false,
    select: (search) =>
      panel.id === 'vault' && typeof search.environmentId === 'string' ? search.environmentId : undefined,
  });
  const workspaceId = useSearch({ strict: false, select: (search) => search.workspace });
  const origin = useStore(settingsReturnStore, (state) => state.origin);
  const hostId = splitHostId(panel.pluginId)?.hostId ?? defaultHostId();
  const { label, detail } = settingsContributionCopy(panel, 'settingsPanels', t);
  const request = useMemo(
    () => (hostId === undefined ? requestThroughHost : browserTransportForHost(hostId).fetch),
    [hostId],
  );
  const requestWithStepUp = useMemo(
    () => (hostId === undefined ? fetchWithStepUp : fetchWithStepUpForHost(hostId)),
    [hostId],
  );
  const order = useStore(sessionsStore, (state) => state.order);
  const byId = useStore(sessionsStore, (state) => state.byId);
  const activeSessionId = useStore(sessionsStore, (state) => state.activeId);
  const workspaces = useStore(workspacesStore, (state) => state.byId);
  const authEpoch = useStore(sessionsStore, (state) => state.hostAuthOwnerEpochs?.[hostId ?? 'default'] ?? 0);
  const accounts =
    typeof workspaceId === 'string' &&
    !isSignedInWorkerOrigin &&
    (origin?.kind === 'session' || (origin?.kind === 'workspace' && origin.workspaceId === workspaceId))
      ? {
          workspaceId,
          sessionId: origin.kind === 'session' ? origin.sessionId : undefined,
          request: (path: string, init?: RequestInit) => {
            if (settingsReturnStore.state.origin !== origin) throw new Error('Settings origin lost');
            return request(path, init);
          },
        }
      : undefined;
  const hostActiveSessionId =
    activeSessionId !== null && splitHostId(activeSessionId)?.hostId === hostId ? activeSessionId : null;
  // A new function whenever the list changes, so a panel that reads it renders the change.
  const listSessions = useCallback(
    () => liveSessionOptions({ order, byId }, workspaces, null, hostId, Date.now()),
    [order, byId, workspaces, hostId],
  );
  // So a panel can send the reader to another page, such as a sign-in, on the same computer.
  const openSettings = useOpenSettings(splitHostId(panel.pluginId)?.hostId, undefined);
  const body = (
    <Panel
      key={JSON.stringify([hostId, environmentId, panel.id === 'vault' ? authEpoch : undefined])}
      environmentId={environmentId}
      isSignedInWorkerOrigin={isSignedInWorkerOrigin}
      request={request}
      requestWithStepUp={requestWithStepUp}
      listSessions={listSessions}
      activeSessionId={hostActiveSessionId}
      renderSlot={settingsPanelSlot(panel, hostId, accounts)}
      openSettings={openSettings}
    />
  );
  if (embedded)
    return (
      // The old page id stays an anchor, so a link to the panel's former page lands on its section.
      <SettingsSection id={panel.id} data-testid={`settings-panel-${panel.id}`} className="scroll-mt-6">
        <SettingsSectionHeader>
          <SettingsSectionTitle>{label}</SettingsSectionTitle>
          {detail ? <SettingsSectionDescription>{detail}</SettingsSectionDescription> : null}
        </SettingsSectionHeader>
        {body}
      </SettingsSection>
    );
  return (
    <SettingsPage data-testid={`settings-panel-${panel.id}`}>
      <SettingsHeader>
        <SettingsTitle>{label}</SettingsTitle>
        {detail ? <SettingsDescription>{detail}</SettingsDescription> : null}
      </SettingsHeader>
      {panel.id === 'remote' && !isSignedInWorkerOrigin && hostId === defaultHostId() ? (
        <RemoteControlTabs key={openDevices ? 'devices' : 'connection'} openDevices={openDevices} request={request}>
          {body}
        </RemoteControlTabs>
      ) : (
        body
      )}
    </SettingsPage>
  );
}
