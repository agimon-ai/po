import { useT } from '@agimon-ai/po-core/web';
import {
  AlertIcon,
  Badge,
  Button,
  SettingsCard,
  SettingsNote,
  SettingsRow,
  SettingsRowDescription,
  SettingsRowText,
  SettingsRowTitle,
  Spinner,
} from '@agimon-ai/po-web-components';

import type { ServerEnvironmentAuth } from '../../lib/pluginEnvironmentAuth';

export interface PluginEnvironmentAuthCardProps {
  serverName: string;
  pluginName: string;
  workspaceName?: string;
  environments: readonly ServerEnvironmentAuth[];
  checkingEnvironmentId?: string;
  refreshing?: boolean;
  error?: string;
  lastReadLabel?: string;
  signingInEnvironmentId?: string;
  signInUrl?: string;
  signInBusy?: boolean;
  disabled?: boolean;
  onCheck?: (environmentId: string) => void;
  onSignIn?: (environmentId: string) => void;
  onCancelSignIn?: () => void;
  onAddKey?: (environmentId: string) => void;
  onRetry?: () => void;
}

function connectionTone(state: ServerEnvironmentAuth['connection']['state']) {
  switch (state) {
    case 'connected':
      return 'green' as const;
    case 'needs-sign-in':
    case 'needs-key':
      return 'yellow' as const;
    case 'failed':
      return 'red' as const;
    case 'not-checked':
      return 'neutral' as const;
  }
}

function savedAuthTone(state: ServerEnvironmentAuth['savedAuth']['state']) {
  switch (state) {
    case 'saved-direct':
      return 'green' as const;
    case 'saved-inherited':
      return 'blue' as const;
    case 'none':
    case 'unavailable':
      return 'neutral' as const;
  }
}

function accountSummary(account: ServerEnvironmentAuth['account']): string {
  switch (account.kind) {
    case 'verified':
      return account.label;
    case 'unverified':
      return account.label;
    case 'none':
      return 'None';
  }
}

/**
 * Per-environment saved authentication, connection status, and account identity card
 * for one plugin-owned MCP server. Extracted from the approved PhoneDark mockup.
 */
export function PluginEnvironmentAuthCard({
  serverName,
  pluginName,
  workspaceName,
  environments,
  checkingEnvironmentId,
  refreshing = false,
  error,
  lastReadLabel,
  signingInEnvironmentId,
  signInUrl,
  signInBusy = false,
  disabled = false,
  onCheck,
  onSignIn,
  onCancelSignIn,
  onAddKey,
  onRetry,
}: PluginEnvironmentAuthCardProps) {
  const t = useT();
  const statusLabel = refreshing
    ? t('webDashboard.plugins.envAuth.refreshing', 'Refreshing saved authentication')
    : (lastReadLabel ?? t('webDashboard.plugins.envAuth.refreshedAutomatically', 'Refreshed automatically'));
  const connectionLabel = (state: ServerEnvironmentAuth['connection']['state']): string => {
    switch (state) {
      case 'connected':
        return t('webDashboard.plugins.external.status.connected', 'Connected');
      case 'needs-sign-in':
        return t('webDashboard.plugins.external.signInNeeded', 'Sign-in needed');
      case 'needs-key':
        return t('webDashboard.plugins.external.keyNeeded', 'Key needed');
      case 'failed':
        return t('webDashboard.plugins.external.status.failed', "Didn't connect");
      case 'not-checked':
        return t('webDashboard.plugins.external.status.notChecked', 'Not checked');
    }
  };
  const anyActionInFlight = Boolean(checkingEnvironmentId) || signInBusy;

  return (
    <section
      className="flex flex-col gap-4"
      aria-label={t('webDashboard.plugins.envAuth.sectionLabel', '{server} authentication by environment', {
        server: serverName,
      })}
    >
      <header className="flex flex-col gap-1">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-lg font-semibold text-po-hi">{serverName}</h2>
          <span className="inline-flex items-center gap-1.5 text-sm text-po-dim">
            {refreshing ? (
              <Spinner
                label={t('webDashboard.plugins.envAuth.refreshingSpinner', 'Refreshing')}
                className="h-3.5 w-3.5"
              />
            ) : null}
            {statusLabel}
          </span>
        </div>
        <p className="text-sm text-po-text">
          {t('webDashboard.plugins.envAuth.pluginOwner', 'Plugin owner:')}{' '}
          <span className="font-medium text-po-hi">{pluginName}</span>.{' '}
          {workspaceName
            ? t(
                'webDashboard.plugins.envAuth.workspaceScope',
                'Status is read automatically per environment in {workspace}. Checking contacts only {server} in the selected environment.',
                { workspace: workspaceName, server: serverName },
              )
            : t(
                'webDashboard.plugins.envAuth.noWorkspaceScope',
                'Status is read automatically per environment. Checking contacts only {server} in the selected environment.',
                { server: serverName },
              )}
        </p>
      </header>

      {error ? (
        <SettingsNote
          role="alert"
          className="flex flex-wrap items-start justify-between gap-2.5 rounded-md border border-po-edge-red bg-po-tint-red px-4 py-3 text-po-red"
        >
          <span className="flex items-start gap-2.5">
            <AlertIcon aria-hidden className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{error}</span>
          </span>
          {onRetry ? (
            <Button className="min-h-11" disabled={disabled || refreshing || anyActionInFlight} onClick={onRetry}>
              {t('webDashboard.plugins.envAuth.retry', 'Retry')}
            </Button>
          ) : null}
        </SettingsNote>
      ) : null}

      {environments.length === 0 ? (
        <SettingsCard>
          <SettingsRow className="flex-col items-stretch gap-3 sm:flex-row sm:items-center">
            <SettingsRowText>
              <SettingsRowTitle>
                {t('webDashboard.plugins.envAuth.emptyTitle', 'No environments available')}
              </SettingsRowTitle>
              <SettingsRowDescription>
                {t(
                  'webDashboard.plugins.envAuth.emptyDescription',
                  'Environment profiles could not be loaded. Refresh to read saved authentication again.',
                )}
              </SettingsRowDescription>
            </SettingsRowText>
            {onRetry ? (
              <div className="flex flex-wrap items-center gap-2 sm:justify-end">
                <Button className="min-h-11" disabled={disabled || refreshing || anyActionInFlight} onClick={onRetry}>
                  {t('webDashboard.plugins.envAuth.refresh', 'Refresh')}
                </Button>
              </div>
            ) : null}
          </SettingsRow>
        </SettingsCard>
      ) : (
        <SettingsCard>
          <ul
            aria-label={t('webDashboard.plugins.envAuth.environmentsLabel', 'Environments')}
            className="flex flex-col divide-y divide-po-border-soft"
          >
            {environments.map((item) => {
              const isChecking = checkingEnvironmentId === item.environment.id;
              const isSigningIn = signingInEnvironmentId === item.environment.id;
              return (
                <li key={item.environment.id}>
                  <SettingsRow className="flex-col items-stretch gap-3 sm:flex-row sm:items-center">
                    <SettingsRowText className="gap-2 wrap-anywhere">
                      <SettingsRowTitle className="flex flex-wrap items-center gap-2">
                        <span>{item.environment.label}</span>
                      </SettingsRowTitle>

                      <dl className="grid grid-cols-1 gap-1.5 text-sm sm:grid-cols-[auto_1fr] sm:gap-x-3 sm:gap-y-1">
                        <dt className="text-po-dim">
                          {t('webDashboard.plugins.envAuth.savedAuthHeading', 'Saved authentication')}
                        </dt>
                        <dd>
                          <Badge tone={savedAuthTone(item.savedAuth.state)} size="sm">
                            {item.savedAuth.label}
                          </Badge>
                        </dd>

                        <dt className="text-po-dim">
                          {t('webDashboard.plugins.envAuth.connectionHeading', 'Connection')}
                        </dt>
                        <dd className="flex flex-wrap items-center gap-2">
                          <Badge tone={connectionTone(item.connection.state)} size="sm">
                            {connectionLabel(item.connection.state)}
                          </Badge>
                          {item.connection.missingKeys.length > 0 ? (
                            <span className="font-mono text-sm text-po-dim">
                              {item.connection.missingKeys.join(', ')}
                            </span>
                          ) : null}
                        </dd>

                        <dt className="text-po-dim">{t('webDashboard.plugins.envAuth.accountHeading', 'Account')}</dt>
                        <dd className={item.account.kind === 'none' ? 'text-po-dim' : 'text-po-hi'}>
                          {accountSummary(item.account)}
                        </dd>
                      </dl>

                      {item.connection.error ? (
                        <SettingsRowDescription className="text-po-red">{item.connection.error}</SettingsRowDescription>
                      ) : null}

                      {isSigningIn ? (
                        <SettingsRowDescription role="status" className="flex flex-wrap items-center gap-1.5">
                          <Spinner
                            label={t('webDashboard.plugins.external.waiting', 'Waiting')}
                            className="h-3.5 w-3.5"
                          />
                          <span>
                            {t('webDashboard.plugins.signIn.waiting', 'Waiting for {server} sign-in for {target}.', {
                              server: serverName,
                              target: item.environment.label,
                            })}
                          </span>
                        </SettingsRowDescription>
                      ) : null}

                      {isSigningIn && signInUrl ? (
                        <SettingsRowDescription>
                          <a
                            href={signInUrl}
                            target="_blank"
                            rel="noreferrer noopener"
                            className="text-po-blue hover:underline"
                          >
                            {t('webDashboard.plugins.external.openSignIn', 'Open the sign-in page')}
                          </a>{' '}
                          {t('webDashboard.plugins.external.comeBack', "and come back here when you're done.")}
                        </SettingsRowDescription>
                      ) : null}
                    </SettingsRowText>

                    <div className="flex flex-wrap items-center gap-2 sm:justify-end">
                      <Button
                        className="min-h-11"
                        disabled={disabled || !item.canCheck || isChecking || anyActionInFlight || Boolean(error)}
                        onClick={() => onCheck?.(item.environment.id)}
                      >
                        {isChecking ? (
                          <Spinner
                            label={t('webDashboard.plugins.onboarding.pill.checking', 'Checking')}
                            className="h-3.5 w-3.5"
                          />
                        ) : null}
                        {isChecking
                          ? t('webDashboard.plugins.onboarding.pill.checking', 'Checking')
                          : t('webDashboard.plugins.envAuth.check', 'Check')}
                      </Button>
                      {isSigningIn ? (
                        <Button className="min-h-11" disabled={disabled || signInBusy} onClick={onCancelSignIn}>
                          {t('webDashboard.plugins.signIn.cancel', 'Cancel')}
                        </Button>
                      ) : item.ownerVerified && item.connection.state === 'needs-key' ? (
                        <Button
                          className="min-h-11"
                          variant="primary"
                          disabled={disabled || anyActionInFlight || Boolean(error)}
                          onClick={() => onAddKey?.(item.environment.id)}
                        >
                          {t('webDashboard.plugins.external.addKey', 'Add key')}
                        </Button>
                      ) : item.ownerVerified && item.oauthEligible ? (
                        <Button
                          className="min-h-11"
                          variant={item.savedAuth.state === 'none' ? 'primary' : 'outline'}
                          disabled={disabled || anyActionInFlight || Boolean(error)}
                          onClick={() => onSignIn?.(item.environment.id)}
                        >
                          {item.savedAuth.state === 'saved-direct'
                            ? t('webDashboard.plugins.envAuth.replaceSignIn', 'Replace sign-in')
                            : t('webDashboard.contributedSettings.signIn', 'Sign in')}
                        </Button>
                      ) : null}
                    </div>
                  </SettingsRow>
                </li>
              );
            })}
          </ul>
        </SettingsCard>
      )}
    </section>
  );
}
