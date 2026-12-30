import { useT } from '@agimon-ai/po-core/web';
import { Input, Spinner, Switch } from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';

import { remoteAccessStore, updateRemoteSettings } from '../_lib/remoteAccessStore';
import { useUiState } from '../_lib/uiState';
import { DevProxyTargets } from './DevProxyTargets';
import { PairedDeviceList } from './PairedDeviceList';
import { TrustedDeviceList } from './TrustedDeviceList';

const MAX_MINUTES = 1440;
const MAX_HOURS = 720;

/**
 * A whole-number limit that saves only a value in range. While the field is empty or out of range it is marked
 * invalid and nothing is saved, so clearing it to type a new number never writes 0; leaving it restores the saved value.
 */
function LimitInput({
  id,
  value,
  max,
  className,
  save,
}: {
  id: string;
  value: number;
  max: number;
  className: string;
  save: (value: number) => void;
}) {
  const [draft, setDraft] = useUiState<string | undefined>(`remote-limit/${id}`, undefined);
  const shown = draft ?? String(value);
  const inRange = (text: string): boolean => {
    const parsed = Number(text);
    return text.trim() !== '' && Number.isInteger(parsed) && parsed >= 1 && parsed <= max;
  };
  return (
    <Input
      id={id}
      data-testid={id}
      type="number"
      min={1}
      max={max}
      className={className}
      value={shown}
      aria-invalid={!inRange(shown)}
      onChange={(event) => {
        const next = event.target.value;
        setDraft(next);
        if (inRange(next)) save(Number(next));
      }}
      onBlur={() => setDraft(undefined)}
    />
  );
}
/**
 * The bounds on remote access. Settings shows every control; the dialog passes `summary` and shows one calm line
 * instead, so first-time setup is not a form of minute limits the person rarely changes.
 */
export function RemoteAccessOptions({ summary = false }: { summary?: boolean } = {}) {
  const t = useT();
  const state = useStore(remoteAccessStore);
  const settings = state.view?.settings;
  if (settings === undefined) return <Spinner />;

  if (summary)
    return (
      <div className="flex flex-col gap-4">
        <p className="text-sm text-po-dim" data-testid="remote-limits-summary">
          {settings.autoCloseEnabled
            ? t(
                'remote.ui.autoClosesAfterChangeInSettings',
                'Auto-closes after {minutes} min \u00b7 Change in Settings',
                {
                  minutes: settings.autoCloseMinutes,
                },
              )
            : t('remote.ui.staysOnChangeInSettings', 'Stays on until you turn it off \u00b7 Change in Settings')}
        </p>
        <PairedDeviceList route={state.independent ? 'tunnel' : undefined} />
        {state.independent ? <PairedDeviceList route="relay" /> : null}
        <TrustedDeviceList />
        <DevProxyTargets />
      </div>
    );

  return (
    <div className="flex flex-col gap-4">
      <label htmlFor="remote-autoclose-switch" className="flex items-start justify-between gap-4">
        <span className="flex flex-col gap-0.5">
          <span className="text-base font-medium text-po-text">
            {state.independent
              ? t('remote.ui.closeConnectionsAutomatically', 'Close connections automatically')
              : t('remote.ui.closeTheTunnelAutomatically', 'Close the tunnel automatically')}
          </span>
          <span className="text-sm text-po-dim">
            {state.independent
              ? t(
                  'remote.ui.eachConnectionClosesWhenItsOwnTimerEnds',
                  'Each connection closes when its own timer ends.',
                )
              : t(
                  'remote.ui.soATunnelYouForgotAboutDoesNotStayOpenForWeeks',
                  'So a tunnel you forgot about does not stay open for weeks.',
                )}
          </span>
        </span>
        <Switch
          id="remote-autoclose-switch"
          data-testid="remote-autoclose-switch"
          checked={settings.autoCloseEnabled}
          onCheckedChange={(checked) => void updateRemoteSettings({ autoCloseEnabled: checked })}
        />
      </label>
      {settings.autoCloseEnabled ? (
        <label htmlFor="remote-autoclose-minutes" className="flex items-center justify-between gap-4 pl-4">
          <span className="text-base font-medium text-po-text">
            {t('remote.ui.afterThisManyMinutes', 'After this many minutes')}
          </span>
          <LimitInput
            id="remote-autoclose-minutes"
            max={MAX_MINUTES}
            className="w-24"
            value={settings.autoCloseMinutes}
            save={(autoCloseMinutes) => void updateRemoteSettings({ autoCloseMinutes })}
          />
        </label>
      ) : null}

      <label htmlFor="remote-expiry-switch" className="flex items-start justify-between gap-4">
        <span className="flex flex-col gap-0.5">
          <span className="text-base font-medium text-po-text">
            {t('remote.ui.expirePairedSessions', 'Expire paired sessions')}
          </span>
          <span className="text-sm text-po-dim">
            {t(
              'remote.ui.aDeviceThatGoesQuietOrHasSimplyBeenPairedALongTimeHasToPairAgain',
              'A device that goes quiet, or has simply been paired a long time, has to pair again.',
            )}
          </span>
        </span>
        <Switch
          id="remote-expiry-switch"
          data-testid="remote-expiry-switch"
          checked={settings.sessionExpiryEnabled}
          onCheckedChange={(checked) => void updateRemoteSettings({ sessionExpiryEnabled: checked })}
        />
      </label>
      {settings.sessionExpiryEnabled ? (
        <div className="flex items-center justify-between gap-4 pl-4">
          <label htmlFor="remote-idle-minutes" className="flex items-center gap-2 text-base font-medium text-po-text">
            {t('remote.ui.idleMinutes', 'Idle minutes')}
            <LimitInput
              id="remote-idle-minutes"
              max={MAX_MINUTES}
              className="w-20"
              value={settings.idleMinutes}
              save={(idleMinutes) => void updateRemoteSettings({ idleMinutes })}
            />
          </label>
          <label htmlFor="remote-absolute-hours" className="flex items-center gap-2 text-base font-medium text-po-text">
            {t('remote.ui.totalHours', 'Total hours')}
            <LimitInput
              id="remote-absolute-hours"
              max={MAX_HOURS}
              className="w-20"
              value={settings.absoluteHours}
              save={(absoluteHours) => void updateRemoteSettings({ absoluteHours })}
            />
          </label>
        </div>
      ) : null}

      <p className="text-sm text-po-dim">
        {state.independent
          ? t(
              'remote.ui.stoppingAConnectionEndsItsSessionsRevokingATrustedPhoneRemovesItsAccessOnBothConnections',
              'Stopping a connection ends its sessions. Revoking a trusted phone removes its access on both connections.',
            )
          : t('remote.ui.stopSessions', 'Turning off remote access ends active remote sessions.')}
      </p>

      <PairedDeviceList route={state.independent ? 'tunnel' : undefined} />
      {state.independent ? <PairedDeviceList route="relay" /> : null}
      <TrustedDeviceList />
      <DevProxyTargets />
    </div>
  );
}
