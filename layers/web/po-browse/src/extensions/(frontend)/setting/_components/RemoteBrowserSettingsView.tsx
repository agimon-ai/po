import { t } from '@agimon-ai/po-core/web';
import { useT, useLocale } from '@agimon-ai/po-core/web';
import {
  Button,
  Progress,
  SettingsCard,
  SettingsNote,
  SettingsRow,
  SettingsRowDescription,
  SettingsRowText,
  SettingsRowTitle,
  SettingsSection,
  SettingsSectionDescription,
  SettingsSectionHeader,
  SettingsSectionTitle,
} from '@agimon-ai/po-web-components';

import type { RemoteBrowserStatus } from '../../../../types/remoteBrowser';

export interface RemoteBrowserSettingsViewProps {
  status?: RemoteBrowserStatus;
  loading?: boolean;
  error?: string;
  onRetry?: () => void;
  /** The zone reset times are shown in; the person's own when unset. Stories pin it. */
  timeZone?: string;
}

/** `42 min`, `1 h`, `1 h 12 min`. */
function duration(seconds: number): string {
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return t('browse.duration.minutes', '{count} min', { count: minutes });
  const rest = minutes % 60;
  return rest === 0
    ? t('browse.duration.hours', '{count} h', { count: Math.floor(minutes / 60) })
    : t('browse.duration.hoursMinutes', '{hours} h {minutes} min', { hours: Math.floor(minutes / 60), minutes: rest });
}

function clock(iso: string, locale: string, timeZone?: string): string {
  return new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit', timeZone }).format(new Date(iso));
}

/**
 * The Browser page on a host that runs the browser for the account: today's use against the limits, and how
 * sign-ins last. There is no engine to pick and no saved profile there. The host draws the heading.
 */
export function RemoteBrowserSettingsView({
  status,
  loading,
  error,
  onRetry,
  timeZone,
}: RemoteBrowserSettingsViewProps) {
  const t = useT();
  const locale = useLocale();
  const used = status ? Math.min(status.usedSeconds, status.limitSeconds) : 0;
  const usedUp = status !== undefined && status.usedSeconds >= status.limitSeconds;
  const reset = status ? clock(status.resetsAt, locale, timeZone) : '';
  const idle = status ? Math.round(status.idleSeconds / 60) : 0;
  return (
    <div data-testid="remote-browser-settings" className="flex min-w-0 flex-col gap-10">
      <SettingsSection>
        <SettingsSectionHeader>
          <SettingsSectionTitle>{t('browse.ui.today', 'Today')}</SettingsSectionTitle>
          <SettingsSectionDescription>
            {t(
              'browse.ui.poCloudRunsTheBrowserForYouEverySessionOnThisAccountSharesOneDailyAllowance',
              'Po Cloud runs the browser for you. Every session on this account shares one daily allowance.',
            )}
          </SettingsSectionDescription>
        </SettingsSectionHeader>
        {error ? (
          <div className="flex flex-wrap items-center gap-2">
            <p role="alert" className="text-sm text-po-red">
              {error}
            </p>
            <Button size="sm" variant="ghost" onClick={onRetry}>
              {t('browse.ui.tryAgain', 'Try again')}
            </Button>
          </div>
        ) : null}
        {status && !status.enabled ? (
          <SettingsNote>
            {t(
              'browse.ui.theBrowserIsTurnedOffOnThisHostSoPoDoesWebTasksWithoutOne',
              'The browser is turned off on this host, so Po does web tasks without one.',
            )}
          </SettingsNote>
        ) : null}
        <SettingsCard aria-busy={loading || undefined}>
          <SettingsRow data-testid="remote-browser-time" className="items-start">
            <SettingsRowText className="gap-2">
              <SettingsRowTitle>{t('browse.ui.browserTime', 'Browser time')}</SettingsRowTitle>
              <SettingsRowDescription>
                {status
                  ? t('browse.usage.resetsAt', 'Resets at {time} ({utc} UTC).', {
                      time: reset,
                      utc: status.resetsAt.slice(11, 16),
                    })
                  : t('browse.ui.resetsEveryDay', 'Resets every day.')}
              </SettingsRowDescription>
              <Progress
                aria-label={t('browse.ui.browserTimeUsedToday', 'Browser time used today')}
                value={status && status.limitSeconds > 0 ? (used / status.limitSeconds) * 100 : 0}
              />
            </SettingsRowText>
            <span className="shrink-0 text-base font-semibold tabular-nums text-po-hi">
              {status
                ? t('browse.usage.usedOf', '{used} of {limit}', {
                    used: duration(used),
                    limit: duration(status.limitSeconds),
                  })
                : '…'}
            </span>
          </SettingsRow>
          <SettingsRow data-testid="remote-browser-open" className="items-start">
            <SettingsRowText className="gap-1">
              <SettingsRowTitle>{t('browse.ui.openNow', 'Open now')}</SettingsRowTitle>
              <SettingsRowDescription>
                {status
                  ? idle === 1
                    ? t(
                        'browse.usage.idleMinutesOne',
                        'Each session opens its own browser. It closes {count} minute after Po last uses it, and that time counts too.',
                        { count: idle },
                      )
                    : t(
                        'browse.usage.idleMinutes',
                        'Each session opens its own browser. It closes {count} minutes after Po last uses it, and that time counts too.',
                        { count: idle },
                      )
                  : t('browse.ui.eachSessionOpensItsOwnBrowser', 'Each session opens its own browser.')}
              </SettingsRowDescription>
            </SettingsRowText>
            <span className="shrink-0 text-base font-semibold tabular-nums text-po-hi">
              {status
                ? t('browse.usage.openOf', '{count} of {limit}', { count: status.open, limit: status.openLimit })
                : '…'}
            </span>
          </SettingsRow>
        </SettingsCard>
        {usedUp ? (
          <p role="status" data-testid="remote-browser-used-up" className="text-sm text-po-text">
            {t(
              'browse.ui.todaySBrowserTimeIsUsedUpPoCanBrowseAgainAt',
              "Today's browser time is used up. Po can browse again at",
            )}{' '}
            {reset}.
          </p>
        ) : null}
        {loading && !error ? (
          <p role="status" className="text-sm text-po-dim">
            {t('browse.ui.loadingBrowserUseProgress', 'Loading browser use…')}
          </p>
        ) : null}
      </SettingsSection>
      <SettingsSection>
        <SettingsSectionHeader>
          <SettingsSectionTitle>{t('browse.ui.signIns', 'Sign-ins')}</SettingsSectionTitle>
          <SettingsSectionDescription>
            {t(
              'browse.ui.aSessionSBrowserKeepsItsTabsAndSignInsWhileItIsOpenOnceItClosesTheyAreGoneAndYouSignInAgainTheNextTimeASiteNeedsIt',
              "A session's browser keeps its tabs and sign-ins while it is open. Once it closes they are gone, and you sign in again the next time a site needs it.",
            )}
          </SettingsSectionDescription>
        </SettingsSectionHeader>
        <SettingsNote>
          {t(
            'browse.ui.savedBrowserProfilesAreNotAvailableOnPoCloudYet',
            'Saved browser profiles are not available on Po Cloud yet.',
          )}
        </SettingsNote>
      </SettingsSection>
    </div>
  );
}
