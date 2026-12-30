import { useNavigate } from '@tanstack/react-router';
import { useStore } from '@tanstack/react-store';

import type { SettingsRepository } from '../../../types/settings';
import { defaultHostId } from '../../lib/hostIdentity';
import {
  hasSelfHostCloudBridge,
  isSelfHostShell,
  resolveProviderTargetMode,
  teamPageUrl,
} from '../../lib/selfHostShell';
import { shellAccountBootstrapStore } from '../../stores/accountStore';
import { workspaceHostLabelsStore } from '../../stores/workspacesStore';
import { ProviderSettings } from './ProviderSettings';

/**
 * The workspace AI page: the host AI page's Models tab alone, editing this workspace's own model
 * settings over the host's. Providers stay per host, so the page sends someone who still needs one
 * to the host page.
 */
export function WorkspaceAiSettings({
  repository,
  isSignedInWorkerOrigin = false,
}: {
  repository: SettingsRepository | null;
  isSignedInWorkerOrigin?: boolean;
}) {
  const navigate = useNavigate();
  const bootstrap = useStore(shellAccountBootstrapStore);
  const hostLabels = useStore(workspaceHostLabelsStore);
  const targetMode = resolveProviderTargetMode({
    selfHost: isSelfHostShell(),
    hasTeamPage: Boolean(teamPageUrl()),
    accountSettled: bootstrap.settled ?? !hasSelfHostCloudBridge(),
  });
  const workspaceName = repository?.path.split('/').pop() || undefined;
  return (
    <ProviderSettings
      modelsOnly
      isSignedInWorkerOrigin={isSignedInWorkerOrigin}
      targetMode={targetMode}
      targetOrgName={bootstrap.orgName}
      hostLabel={hostLabels[defaultHostId() ?? '']}
      workspaceName={workspaceName}
      workspaceId={repository?.id}
      onOpenProviders={() =>
        void navigate({
          to: '/settings/$section',
          params: { section: 'providers' },
          search: repository ? { workspace: repository.id } : {},
        })
      }
    />
  );
}
