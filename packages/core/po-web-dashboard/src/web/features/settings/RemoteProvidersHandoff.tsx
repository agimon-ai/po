import { useT } from '@agimon-ai/po-core/web';
import {
  Badge,
  Button,
  ConnectorIcon,
  SettingsCard,
  SettingsDescription,
  SettingsHeader,
  SettingsPage,
  SettingsTitle,
} from '@agimon-ai/po-web-components';

export interface RemoteProvidersHandoffProps {
  hostLabel: string;
  onBackToHostSettings?: () => void;
  onOpenLocalProviders?: () => void;
}

/**
 * Shown when a user opens `<remoteHostId>/providers` from another host's browser.
 * Never issues local provider or model requests for the remote host.
 */
export function RemoteProvidersHandoff({
  hostLabel,
  onBackToHostSettings,
  onOpenLocalProviders,
}: RemoteProvidersHandoffProps) {
  const t = useT();
  return (
    <SettingsPage data-testid="remote-providers-refusal">
      <SettingsHeader>
        <div className="flex flex-wrap items-center gap-2">
          <SettingsTitle>{t('webDashboard.settings.providers.title', 'AI')}</SettingsTitle>
          <Badge tone="neutral">
            {t('webDashboard.settings.remoteProvidersHandoff.pairedBadge', 'Paired host: {host}', {
              host: hostLabel,
            })}
          </Badge>
        </div>
        <SettingsDescription>
          {t(
            'webDashboard.settings.remoteProvidersHandoff.subtitle',
            'Provider sign-ins stay on each computer and are never copied between hosts.',
          )}
        </SettingsDescription>
      </SettingsHeader>
      <SettingsCard className="divide-y-0 p-5">
        <div className="flex flex-col gap-4">
          <div className="flex items-start gap-3">
            <ConnectorIcon aria-hidden className="mt-0.5 size-5 shrink-0 text-po-dim" />
            <div className="flex min-w-0 flex-1 flex-col gap-1.5">
              <h2 className="text-lg font-semibold text-po-hi">
                {t('webDashboard.settings.remoteProvidersHandoff.heading', 'Manage providers on {host}', {
                  host: hostLabel,
                })}
              </h2>
              <p className="text-base leading-relaxed text-po-dim">
                {t(
                  'webDashboard.settings.remoteProvidersHandoff.providerBody',
                  'This browser is connected to your local host. Open Po on {host} (or open {host} directly in the Po phone app) to sign in to OpenAI Codex or other model providers for {host}.',
                  { host: hostLabel },
                )}
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {onBackToHostSettings ? (
              <Button variant="outline" className="min-h-11" onClick={onBackToHostSettings}>
                {t('webDashboard.settings.remoteProvidersHandoff.back', 'Back to {host} settings', {
                  host: hostLabel,
                })}
              </Button>
            ) : null}
            {onOpenLocalProviders ? (
              <Button variant="ghost" className="min-h-11" onClick={onOpenLocalProviders}>
                {t('webDashboard.settings.remoteProvidersHandoff.openLocal', "Open this host's Providers")}
              </Button>
            ) : null}
          </div>
        </div>
      </SettingsCard>
    </SettingsPage>
  );
}
