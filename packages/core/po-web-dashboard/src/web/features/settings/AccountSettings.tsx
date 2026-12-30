import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  SettingsCard,
  SettingsDescription,
  SettingsHeader,
  SettingsPage,
  SettingsRow,
  SettingsRowDescription,
  SettingsRowText,
  SettingsRowTitle,
  SettingsTitle,
} from '@agimon-ai/po-web-components';
import { deviceCategories } from '@agimon-ai/po-web-components/text';
import { useState, type ReactNode } from 'react';

import { selfHostSignOut } from '../../lib/selfHostShell';

/** A scope guide, never a directory populated from another authority. */
export function DeviceAccessGuide({
  issuer,
  children,
}: {
  issuer?: string;
  children?: (key: keyof ReturnType<typeof deviceCategories>) => ReactNode;
}) {
  const t = useT();
  const categories = deviceCategories(issuer, t);
  return (
    <>
      <SettingsHeader>
        <SettingsTitle>{t('webDashboard.settings.account.devices', 'Devices and access')}</SettingsTitle>
      </SettingsHeader>
      {(['account', 'names', 'phones', 'sessions'] as const).map((key) => {
        if (key === 'account' && !issuer) return null;
        const category = categories[key];
        return (
          <SettingsCard key={key}>
            <section className="flex flex-col gap-2 p-5">
              <h2 className="break-words font-medium">{category.title}</h2>
              <SettingsDescription>{category.impact}</SettingsDescription>
              {children?.(key)}
            </section>
          </SettingsCard>
        );
      })}
    </>
  );
}

/**
 * A self-hosted or hosted Po's account page: signing out, which the host's bridge ends by returning to its sign-in
 * page. A hosted Po's members live on its Team pages in the rail.
 */
export function AccountSettings({
  issuer,
  signOut = selfHostSignOut(),
}: {
  issuer?: string;
  /** Ends this browser's sign-in; defaults to the host bridge's. */
  signOut?: () => Promise<unknown>;
}) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const leave = async (): Promise<void> => {
    if (!signOut) return;
    setBusy(true);
    setError(undefined);
    try {
      await signOut();
    } catch {
      setError(
        t(
          'webDashboard.settings.account.signOutFailed',
          'Could not confirm sign-out. Check your connection and try again.',
        ),
      );
      setBusy(false);
    }
  };
  return (
    <SettingsPage data-testid="account-settings">
      <SettingsHeader>
        <SettingsTitle>{t('webDashboard.settings.account.title', 'Account')}</SettingsTitle>
        <SettingsDescription>
          {t('webDashboard.settings.account.description', 'Signing out of this Po in this browser.')}
        </SettingsDescription>
      </SettingsHeader>
      <SettingsCard>
        {signOut === undefined ? null : (
          <SettingsRow>
            <SettingsRowText>
              <SettingsRowTitle>{t('webDashboard.settings.account.signOut', 'Sign out')}</SettingsRowTitle>
              <SettingsRowDescription>
                {error ? (
                  <span role="alert" className="text-po-red">
                    {error}
                  </span>
                ) : (
                  t('webDashboard.settings.account.signOutDetail', 'Ends your sign-in on this browser.')
                )}
              </SettingsRowDescription>
            </SettingsRowText>
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => void leave()}
              data-testid="account-sign-out"
            >
              {t('webDashboard.settings.account.signOut', 'Sign out')}
            </Button>
          </SettingsRow>
        )}
      </SettingsCard>
      <DeviceAccessGuide issuer={issuer} />
    </SettingsPage>
  );
}
