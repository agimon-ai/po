import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  SettingsCard,
  SettingsDescription,
  SettingsRow,
  SettingsRowDescription,
  SettingsRowText,
  SettingsRowTitle,
  SettingsNote,
  Skeleton,
} from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { useEffect } from 'react';

import { RemoteAccessOptions } from '../../_components/RemoteAccessOptions';
import { refreshRelaySetup, refreshRemoteState, remoteAccessStore } from '../../_lib/remoteAccessStore';
import { TunnelSettings } from './TunnelSettings';

/**
 * Persistent tunnel configuration, separate from the dialog that starts and pairs a remote session. The host
 * frames the page with its label and detail, so this draws only the body.
 */
export function RemoteControlSettings() {
  const t = useT();
  const state = useStore(remoteAccessStore);
  const error = state.error ?? state.loadError;

  useEffect(() => {
    void refreshRemoteState();
    void refreshRelaySetup();
  }, []);

  return (
    <div data-testid="remote-control-settings" className="flex flex-col gap-8">
      <SettingsDescription>
        {t(
          'remote.ui.youTurnAccessOnAndPairDevicesFromTheRemoteAccessDialogThisPageHoldsWhatStaysTheSameBetweenVisits',
          'You turn access on and pair devices from the remote access dialog; this page holds what stays the same between visits.',
        )}
      </SettingsDescription>

      {state.view === undefined && error ? (
        <SettingsCard>
          <SettingsRow title={error}>
            <SettingsRowText role="alert">
              <SettingsRowTitle>
                {t(
                  'remote.ui.poCouldnAposTReadYourRemoteSettingsJustNow',
                  "Po couldn't read your remote settings just now",
                )}
              </SettingsRowTitle>
              <SettingsRowDescription>
                {t(
                  'remote.ui.nothingHasChangedRemoteAccessIsAsYouLeftIt',
                  'Nothing has changed. Remote access is as you left it.',
                )}
              </SettingsRowDescription>
            </SettingsRowText>
            <Button variant="outline" size="sm" onClick={() => void refreshRemoteState()}>
              {t('remote.ui.tryAgain', 'Try again')}
            </Button>
          </SettingsRow>
        </SettingsCard>
      ) : state.view === undefined ? (
        <SettingsCard role="status" aria-busy className="gap-4 p-5">
          <span className="sr-only">{t('remote.ui.readingRemoteSettings', 'Reading remote settings')}</span>
          <Skeleton className="h-4 w-48" />
          <Skeleton className="h-4 w-72" />
        </SettingsCard>
      ) : (
        <>
          {error ? (
            <SettingsNote role="alert" data-testid="remote-settings-error" className="text-po-red">
              {error}
            </SettingsNote>
          ) : null}
          <TunnelSettings tunnel={state.view.settings.tunnel} locked={state.view.transport === 'lan'} />
          <RemoteAccessOptions />
        </>
      )}
    </div>
  );
}
