import { useT } from '@agimon-ai/po-core/web';
import {
  AlertIcon,
  Button,
  Dot,
  ShieldIcon,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { useLayoutEffect, useRef, useState } from 'react';

import { openRemoteDialog, remoteAccessStore, turnRemoteAccessOff } from '../../_lib/remoteAccessStore';
import { activeTunnel, transportCopy, tunnelFailureMessage } from '../../_lib/remoteSummary';

/**
 * Remote access at the foot of the cockpit rail: the button that opens the dialog, and the banner that says
 * the tunnel is starting, on, or failed.
 *
 * A template places the rail-status slot once per spot, inside an element whose `data-rail-status` names the
 * template and the spot (`elegant-action`, `advanced-banner`, ...). Each spot draws only its own markup, so a
 * template that puts the button in its header and the banner in its footer keeps both where they were. The
 * spot is read before paint; a spot this fill does not know draws nothing.
 */
export function RemoteRailStatus() {
  const t = useT();
  const marker = useRef<HTMLSpanElement>(null);
  const [spot, setSpot] = useState<string | null>();
  useLayoutEffect(() => {
    setSpot(marker.current?.closest('[data-rail-status]')?.getAttribute('data-rail-status') ?? null);
  }, []);
  // Field by field: the dialog's own state (step, busy, pairing code) must not re-render the rail.
  const view = useStore(remoteAccessStore, (state) => state.view);
  const relayView = useStore(remoteAccessStore, (state) => state.relayView);
  const independent = useStore(remoteAccessStore, (state) => state.independent);
  const onCount = Number(view?.status === 'on') + Number(relayView?.status === 'on');
  const status =
    onCount > 0
      ? 'on'
      : [view, relayView].some((connection) => connection?.status === 'starting')
        ? 'starting'
        : [view, relayView].some((connection) => connection?.status === 'failed')
          ? 'failed'
          : 'off';
  const deviceCount = (view?.devices.length ?? 0) + (relayView?.devices.length ?? 0);
  // One connection names its method, and its address unless that address is a Tailcat dial secret.
  const method = !independent && view !== undefined ? transportCopy(view, t).name : undefined;
  const address =
    !independent && view?.publicUrl !== undefined && activeTunnel(view).kind !== 'tailcat'
      ? new URL(view.publicUrl).host
      : undefined;
  const host = [method, address].filter(Boolean).join(' \u00b7 ') || undefined;
  const live = status === 'on' || status === 'starting';
  const devices = independent
    ? deviceCount === 1
      ? t('remote.ui.oneSession', '{count} session', { count: deviceCount })
      : t('remote.ui.sessions', '{count} sessions', { count: deviceCount })
    : deviceCount === 1
      ? t('remote.ui.oneDevice', '{count} device', { count: deviceCount })
      : t('remote.ui.devices', '{count} devices', { count: deviceCount });
  const failure =
    relayView?.status === 'failed' && view?.status !== 'failed'
      ? t('remote.ui.relayFailed', 'Private relay failed: {error}', {
          error: relayView.error ?? t('remote.ui.theRelayStopped', 'the relay stopped'),
        })
      : t('remote.ui.accessFailed', 'Remote access failed: {error}', {
          error:
            (view === undefined ? undefined : tunnelFailureMessage(view, t)) ??
            t('remote.ui.theTunnelStopped', 'the tunnel stopped'),
        });
  const statusText = {
    on: t('remote.ui.accessOn', 'Remote access is on'),
    starting: t('remote.ui.accessStarting', 'Remote access is starting'),
    failed: t('remote.ui.accessFailedShort', 'Remote access failed'),
    off: t('remote.ui.accessOff', 'Remote access is off'),
  }[status];
  const banner = status === 'off' ? null : status === 'failed' ? 'red' : 'yellow';
  const remoteDetail =
    status === 'on' ? t('remote.ui.onPaired', 'Remote access on, {devices} paired', { devices }) : undefined;

  if (spot === undefined) return <span ref={marker} hidden />;
  return (
    <>
      {banner === null || spot !== 'elegant-banner' ? null : (
        <div
          data-testid="remote-banner"
          className={`flex items-center gap-2 border-t border-po-border-soft px-4 py-2 text-sm ${
            banner === 'red' ? 'bg-po-tint-red text-po-red' : 'bg-po-tint-yellow text-po-yellow'
          }`}
        >
          <Dot tone={banner} />
          <span className="min-w-0 flex-1 truncate">
            {status === 'failed'
              ? failure
              : `${status === 'starting' ? t('remote.ui.bannerStarting', 'Remote access starting') : t('remote.ui.bannerOn', 'Remote access on')}${host === undefined ? '' : ` · ${host}`} · ${devices}`}
          </span>
          <Button variant="ghost" size="xs" data-testid="remote-banner-open" onClick={openRemoteDialog}>
            {t('remote.ui.manage', 'Manage')}
          </Button>
          <Button variant="ghost" size="xs" data-testid="remote-banner-off" onClick={() => void turnRemoteAccessOff()}>
            {onCount > 1 ? t('remote.ui.turnBothOff', 'Turn both off') : t('remote.ui.turnOff', 'Turn off')}
          </Button>
        </div>
      )}
      {banner === null || spot !== 'advanced-banner' ? null : (
        <div
          data-testid="remote-banner"
          className={`flex flex-col gap-1.5 border-t border-po-border-soft px-4 py-2 text-sm ${
            banner === 'red' ? 'bg-po-tint-red text-po-red' : 'bg-po-tint-yellow text-po-yellow'
          }`}
        >
          <output className="flex min-w-0 items-center gap-2">
            <Dot tone={banner} />
            <span className="truncate">
              {status === 'failed'
                ? failure
                : t('remote.ui.bannerPaired', '{status}{host} \u00b7 {devices} paired', {
                    status: statusText,
                    host: host === undefined ? '' : ` · ${host}`,
                    devices,
                  })}
            </span>
          </output>
          <span className="flex items-center justify-end gap-1">
            <Button variant="ghost" size="sm" data-testid="remote-banner-open" onClick={openRemoteDialog}>
              {t('remote.ui.manage', 'Manage')}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              data-testid="remote-banner-off"
              onClick={() => void turnRemoteAccessOff()}
            >
              {onCount > 1 ? t('remote.ui.turnBothOff', 'Turn both off') : t('remote.ui.turnOff', 'Turn off')}
            </Button>
          </span>
        </div>
      )}
      {spot !== 'elegant-action' ? null : (
        <>
          {/* The pill's colour alone does not announce a failure, so a polite live region says it once. */}
          <output aria-live="polite" className="sr-only">
            {status === 'failed' ? statusText : ''}
          </output>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="sm"
                data-testid="remote-access-open"
                aria-label={remoteDetail ?? statusText}
                onClick={openRemoteDialog}
                className={`rounded-lg ${
                  status === 'failed'
                    ? 'bg-po-tint-red text-po-red hover:bg-po-tint-red hover:text-po-red hover:brightness-110'
                    : live
                      ? 'bg-po-tint-yellow text-po-yellow hover:bg-po-tint-yellow hover:text-po-yellow hover:brightness-110'
                      : 'text-po-dim hover:bg-po-panel/70 hover:text-po-hi'
                }`}
              >
                {status === 'failed' ? (
                  <AlertIcon aria-hidden className="size-3.5" data-testid="remote-access-failed-icon" />
                ) : (
                  <ShieldIcon aria-hidden className="size-3.5" />
                )}
                {t('remote.ui.remoteAccess', 'Remote access')}
                {live ? <Dot tone="yellow" pulse={status === 'starting'} data-testid="remote-access-live" /> : null}
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom" sideOffset={8}>
              {status === 'failed'
                ? failure
                : (remoteDetail ?? (status === 'off' ? t('remote.ui.remoteAccess', 'Remote access') : statusText))}
            </TooltipContent>
          </Tooltip>
        </>
      )}
      {spot !== 'advanced-action' ? null : (
        <Button
          variant={status === 'failed' ? 'danger-outline' : 'outline'}
          size="md"
          data-testid="remote-access-open"
          title={remoteDetail ?? t('remote.ui.remoteAccess', 'Remote access')}
          aria-label={remoteDetail ?? statusText}
          onClick={openRemoteDialog}
          className={`gap-1.5 rounded-md ${status === 'failed' ? '' : 'bg-po-panel'}`}
        >
          {live ? (
            <Dot tone="yellow" pulse={status === 'starting'} data-testid="remote-access-live" />
          ) : status === 'failed' ? (
            <AlertIcon className="size-4" />
          ) : (
            <ShieldIcon className="size-4" />
          )}
          {t('remote.ui.remoteAccess', 'Remote access')}
        </Button>
      )}
      {spot !== 'desktop-action' ? null : (
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              aria-label={
                status === 'on'
                  ? t('remote.ui.remoteAccessIsOn', 'Remote access is on')
                  : t('remote.ui.remoteAccess', 'Remote access')
              }
              data-testid="desktop-remote"
              onClick={openRemoteDialog}
              className={`relative grid size-10 shrink-0 place-items-center rounded-xl focus-visible:ring-2 focus-visible:ring-po-green focus-visible:outline-none ${
                status === 'on' ? 'bg-po-panel text-po-hi shadow-sm' : 'text-po-dim hover:bg-po-panel/70'
              }`}
            >
              {/* Live access in caution yellow, as the other templates' live dot; failure in red. */}
              {status === 'failed' ? (
                <AlertIcon aria-hidden className="size-4 text-po-red" />
              ) : (
                <ShieldIcon aria-hidden className={`size-4 ${live ? 'text-po-yellow' : ''}`} />
              )}
            </button>
          </TooltipTrigger>
          <TooltipContent side="top" sideOffset={8}>
            {status === 'on'
              ? t('remote.ui.remoteAccessIsOn', 'Remote access is on')
              : t('remote.ui.remoteAccess', 'Remote access')}
          </TooltipContent>
        </Tooltip>
      )}
    </>
  );
}
