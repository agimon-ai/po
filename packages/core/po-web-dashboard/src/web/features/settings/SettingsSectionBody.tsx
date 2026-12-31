import { useT } from '@agimon-ai/po-core/web';
import { useNavigate } from '@tanstack/react-router';
import { useStore } from '@tanstack/react-store';
import type { ReactNode } from 'react';

import { ContributedSettings } from '../../components/ContributedSettings';
import { SettingsPanelHost } from '../../components/SettingsPanelHost';
import { useDashboardRoute } from '../../lib/dashboardRoute';
import { defaultHostId, splitHostId } from '../../lib/hostIdentity';
import {
  hasSelfHostCloudBridge,
  isSelfHostShell,
  resolveProviderTargetMode,
  teamPageUrl,
} from '../../lib/selfHostShell';
import {
  EXTENSIONS_SETTINGS_SECTION,
  WORKSPACE_AI_SETTINGS_SECTION,
  type SettingsSection,
} from '../../lib/settingsSections';
import { settingsSection } from '../../lib/settingsSections';
import { shellAccountBootstrapStore } from '../../stores/accountStore';
import { workspaceHostLabelsStore, workspacesStore } from '../../stores/workspacesStore';
import { AccountSettings } from './AccountSettings';
import { AppearanceSettings } from './AppearanceSettings';
import { ClientDevices } from './ClientDevices';
import { DeploymentSettings } from './DeploymentSettings';
import { ExtensionsSettings } from './ExtensionsSettings';
import { HostsSettings } from './HostsSettings';
import { ImageSettings } from './ImageSettings';
import { LanguageSettings } from './LanguageSettings';
import { NotificationSettings } from './NotificationSettings';
import { ProviderSettings } from './ProviderSettings';
import { RemoteProvidersHandoff } from './RemoteProvidersHandoff';

/**
 * The body of one general Settings page, shared by every template so a page id
 * means the same page everywhere. A page qualified with this shell's own host id
 * is the same page as its bare id; a paired computer's page edits that computer.
 */
export function SettingsSectionBody({
  current,
  isSignedInWorkerOrigin = false,
  accountSettings,
  accountSettled,
  targetOrgName,
}: {
  current: SettingsSection | undefined;
  isSignedInWorkerOrigin?: boolean;
  accountSettings?: ReactNode;
  accountSettled?: boolean;
  targetOrgName?: string;
}) {
  const t = useT();
  const navigate = useNavigate();
  const { workspaceId } = useDashboardRoute();
  const bootstrap = useStore(shellAccountBootstrapStore);
  const hostLabels = useStore(workspaceHostLabelsStore);
  const workspace = useStore(workspacesStore, (state) =>
    workspaceId === undefined ? undefined : state.byId[workspaceId],
  );
  const workspaceName = workspace?.name || workspace?.root.split('/').pop();
  const localHostLabel = hostLabels[defaultHostId() ?? ''];
  if (current === undefined) return null;
  const remoteHostId = current.hostId !== undefined && current.hostId !== defaultHostId() ? current.hostId : undefined;
  const localId = splitHostId(current.id)?.localId ?? current.id;
  if (remoteHostId !== undefined && localId === 'providers') {
    const hostLabel = hostLabels[remoteHostId] ?? remoteHostId;
    return (
      <RemoteProvidersHandoff
        hostLabel={hostLabel}
        onBackToHostSettings={() =>
          void navigate({ to: '/settings/$section', params: { section: 'hosts' }, search: { workspace: workspaceId } })
        }
        onOpenLocalProviders={() =>
          void navigate({
            to: '/settings/$section',
            params: { section: 'providers' },
            search: { workspace: workspaceId },
          })
        }
      />
    );
  }
  const id = remoteHostId === undefined ? localId : current.id;
  const devicesPanel = id === 'devices' && !isSignedInWorkerOrigin ? settingsSection('remote')?.panel : undefined;
  const providerTargetMode = resolveProviderTargetMode({
    selfHost: isSelfHostShell(),
    hasTeamPage: Boolean(teamPageUrl()),
    accountSettled: accountSettled ?? bootstrap.settled ?? !hasSelfHostCloudBridge(),
  });
  return (
    <>
      {id === 'deployment' ? <DeploymentSettings /> : null}
      {id === 'hosts' ? <HostsSettings /> : null}
      {id === 'language' ? <LanguageSettings /> : null}
      {id === 'account-preferences'
        ? (accountSettings ?? (
            <p>{t('webDashboard.settings.accountReadOnly', 'Account settings are read-only on this host.')}</p>
          ))
        : null}
      {id === 'account' ? <AccountSettings issuer={bootstrap.issuer} /> : null}
      {id === 'providers' ? (
        <ProviderSettings
          isSignedInWorkerOrigin={isSignedInWorkerOrigin}
          targetMode={providerTargetMode}
          targetOrgName={targetOrgName ?? bootstrap.orgName}
          hostLabel={localHostLabel}
          workspaceName={workspaceName}
        />
      ) : null}
      {id === WORKSPACE_AI_SETTINGS_SECTION ? (
        <ProviderSettings
          modelsOnly
          isSignedInWorkerOrigin={isSignedInWorkerOrigin}
          targetMode={providerTargetMode}
          targetOrgName={targetOrgName ?? bootstrap.orgName}
          hostLabel={localHostLabel}
          workspaceName={workspaceName}
          onOpenProviders={() =>
            void navigate({
              to: '/settings/$section',
              params: { section: 'providers' },
              search: { workspace: workspaceId },
            })
          }
        />
      ) : null}
      {devicesPanel ? (
        <SettingsPanelHost panel={devicesPanel} openDevices />
      ) : id === 'devices' ? (
        <ClientDevices isSignedInWorkerOrigin={isSignedInWorkerOrigin} />
      ) : null}
      {id === 'appearance' ? <AppearanceSettings isSignedInWorkerOrigin={isSignedInWorkerOrigin} /> : null}
      {id === 'notifications' ? <NotificationSettings /> : null}
      {id === 'images' ? <ImageSettings isSignedInWorkerOrigin={isSignedInWorkerOrigin} /> : null}
      {id === EXTENSIONS_SETTINGS_SECTION ? (
        <ExtensionsSettings current={current} isSignedInWorkerOrigin={isSignedInWorkerOrigin} />
      ) : null}
      {current.contribution === undefined ? null : (
        <ContributedSettings
          section={current.contribution}
          scope="host"
          hostId={remoteHostId}
          embedded={id === 'notifications'}
        />
      )}
      {current.panel === undefined ? null : (
        <SettingsPanelHost panel={current.panel} isSignedInWorkerOrigin={isSignedInWorkerOrigin} />
      )}
    </>
  );
}
