import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Spinner,
} from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { useState } from 'react';

import {
  advanceRelaySetup,
  changeRemoteConnection,
  chooseRemoteRoute,
  closeRemoteDialog,
  editRelayAddress,
  newPairingCode,
  pairRemoteConnection,
  refreshRelaySetup,
  refreshRemoteState,
  remoteAccessStore,
  restartTunnel,
  showRemoteOptions,
  turnRemoteAccessOff,
  turnRemoteAccessOn,
} from '../_lib/remoteAccessStore';
import { methodUnavailable, transportLabel, tunnelFailureMessage } from '../_lib/remoteSummary';
import { RelayGrantDialog } from './RelayGrantDialog';
import { RemoteAccessOptions } from './RemoteAccessOptions';
import { RemoteAccessPairing } from './RemoteAccessPairing';
import { RemoteAccessRelayTarget } from './RemoteAccessRelayTarget';
import { RemoteConnectionsDialog } from './RemoteConnectionsDialog';
import { TunnelMethodSwitch } from './TunnelMethodFields';
/**
 * Two panels rather than one.
 *
 * Turning this on puts a shell on this machine within reach of the internet, so
 * the settings that bound it come first and the code to scan comes second, once
 * those are answered.
 */
export function RemoteAccessDialog() {
  const t = useT();
  const state = useStore(remoteAccessStore);
  const [reviewOrigin, setReviewOrigin] = useState<string>();
  const view = state.view;
  const pairing = state.step === 'pairing';
  const starting = state.busy || state.relayChecking === true || view?.status === 'starting';

  // The approval prompt is the only action that matters while a device waits.
  // Two modal roots compete for focus and backdrop ordering when both stay open.
  if (view?.pending?.length || state.relayView?.pending?.length) return null;
  if (reviewOrigin && state.step !== 'closed' && state.relay?.linkedOrigin === reviewOrigin) {
    return (
      <RelayGrantDialog
        close={() => {
          setReviewOrigin(undefined);
          void refreshRelaySetup(true);
        }}
      />
    );
  }

  const { relay, independent, relayView, connectionError } = state;
  const error = state.error ?? state.loadError;
  if (state.step !== 'closed' && independent && relay) {
    if (!pairing || state.route === 'relay') {
      return (
        <RemoteConnectionsDialog
          relayStatus={relayView?.status ?? 'off'}
          tunnelStatus={view?.status ?? 'off'}
          address={relay.address}
          accountRelay
          link={relay.link}
          restoreFailed={relay.restoreFailed}
          approvalUrl={relay.approval?.url}
          approvalCode={relay.approval?.userCode}
          linked={URL.parse(relay.address.trim())?.href === `${relay.linkedOrigin}/`}
          busy={state.busy || !view || !relayView}
          relayError={connectionError?.relay ?? relayView?.error}
          tunnelError={connectionError?.tunnel ?? state.loadError ?? view?.error}
          relayClosedAt={relayView?.closedAtLimit}
          tunnelClosedAt={view?.closedAtLimit}
          onAddressChange={editRelayAddress}
          onRelayAdvance={() => {
            if (
              !relay.approval &&
              !relay.active &&
              relay.linkedOrigin &&
              URL.parse(relay.address.trim())?.href === relay.linkedOrigin + '/'
            ) {
              setReviewOrigin(relay.linkedOrigin);
              return;
            }
            void advanceRelaySetup();
          }}
          onRelayStop={() => void changeRemoteConnection('relay', false)}
          onTunnelAdvance={() =>
            void (view?.status === 'on' ? pairRemoteConnection('tunnel') : changeRemoteConnection('tunnel', true))
          }
          onTunnelStop={() => void changeRemoteConnection('tunnel', false)}
          onTunnelRestart={() => void restartTunnel()}
          onClose={closeRemoteDialog}
        />
      );
    }
    return (
      <Dialog
        open
        onOpenChange={(next) => {
          if (!next) closeRemoteDialog();
        }}
      >
        <DialogContent width="lg">
          <DialogHeader className="flex-col items-start">
            <DialogTitle>{t('remote.ui.pairThroughTunnel', 'Pair through tunnel')}</DialogTitle>
            <DialogDescription>
              {t('remote.ui.scanThisWithTheDeviceYouWantToUse', 'Scan this with the device you want to use.')}
            </DialogDescription>
          </DialogHeader>
          <DialogBody className="flex flex-col gap-4">
            <RemoteAccessPairing route={state.route} />
            {state.route && connectionError?.[state.route] ? (
              <p role="alert" className="text-sm text-po-red">
                {connectionError[state.route]}
              </p>
            ) : null}
          </DialogBody>
          <DialogFooter className="px-3 pb-3 sm:px-4 sm:pb-4">
            <Button variant="ghost" onClick={showRemoteOptions}>
              {t('remote.ui.backToConnections', 'Back to connections')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    );
  }
  if (state.step !== 'closed' && relay && state.route === 'relay' && (view?.status !== 'on' || relay.active)) {
    const connected = relay.active && view?.status === 'on';
    return (
      <RemoteAccessRelayTarget
        phase={connected ? 'connected' : error ? 'failed' : relay.approval ? 'pending' : 'ready'}
        accountRelay
        address={relay.address}
        error={error}
        busy={starting}
        locked={relay.active}
        linked={URL.parse(relay.address.trim())?.href === `${relay.linkedOrigin}/` || relay.active}
        approvalUrl={relay.approval?.url}
        approvalCode={relay.approval?.userCode}
        onAddressChange={editRelayAddress}
        onTunnel={() => chooseRemoteRoute('tunnel')}
        onAdvance={() => void advanceRelaySetup()}
        onClose={closeRemoteDialog}
      />
    );
  }

  return (
    <Dialog open={state.step !== 'closed'} onOpenChange={(next) => (next ? undefined : closeRemoteDialog())}>
      <DialogContent
        width="lg"
        data-testid="remote-access-dialog"
        onOpenAutoFocus={(event) => {
          // Focus the one primary action, not the first field, so a phone keyboard does not open over the dialog.
          const content = event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
          const primary = content?.querySelector<HTMLElement>('[data-autofocus]') ?? null;
          if (primary === null) return;
          event.preventDefault();
          primary.focus();
        }}
      >
        <DialogHeader className="flex-col items-start">
          <DialogTitle>
            {pairing ? t('remote.ui.pairADevice', 'Pair a device') : t('remote.ui.remoteAccess', 'Remote access')}
          </DialogTitle>
          <DialogDescription>
            {pairing
              ? t(
                  'remote.ui.scanThisWithTheDeviceYouWantToUseYouWillBeAskedToApproveItHere',
                  'Scan this with the device you want to use. You will be asked to approve it here.',
                )
              : view === undefined
                ? t('remote.ui.reachThisCockpitFromYourPhone', 'Reach this cockpit from your phone.')
                : t('remote.ui.reachThisCockpitFromYourPhoneThrough', 'Reach this cockpit from your phone. {method}', {
                    method: transportLabel(view, t),
                  })}
          </DialogDescription>
        </DialogHeader>

        <DialogBody className="flex flex-col gap-5">
          {/* Said before the switch, not after: a paired device can do
              everything the person at this keyboard can do. */}
          <p className="text-sm leading-relaxed text-po-dim">
            {t(
              'remote.ui.pairedDevicesHaveTheSameAccessYouHaveHerePairOnlyDevicesYouHold',
              'Paired devices have the same access you have here. Pair only devices you hold.',
            )}
          </p>

          {pairing ? <RemoteAccessPairing /> : <RemoteAccessOptions summary />}

          {pairing || view === undefined || view.status === 'on' || view.status === 'starting' ? null : (
            <TunnelMethodSwitch on={false} busy={starting} onTurnOn={() => void turnRemoteAccessOn()} />
          )}

          {view?.status === 'on' ? (
            <p data-testid="remote-session-mcp-impact" className="text-sm leading-relaxed text-po-dim">
              {t(
                'remote.ui.sessionMcpOriginImpact',
                'Turning off remote access or rotating the public tunnel origin revokes active Session MCP connections on this host.',
              )}
            </p>
          ) : null}

          {error === undefined ? null : (
            <p data-testid="remote-access-error" role="alert" className="text-sm text-po-red">
              {error}
            </p>
          )}
          {error === undefined && view?.status === 'failed' ? (
            <p data-testid="remote-access-failure" role="alert" className="text-sm text-po-red">
              {tunnelFailureMessage(view, t) ?? t('remote.ui.failed', 'Failed')}
            </p>
          ) : null}
          {view !== undefined && methodUnavailable(view) && view.status !== 'on' ? (
            <Button
              variant="ghost"
              className="self-start"
              data-testid="remote-check-again"
              onClick={() => void refreshRemoteState(true)}
            >
              {t('remote.ui.checkAgain', 'Check again')}
            </Button>
          ) : null}
        </DialogBody>

        <DialogFooter className="px-3 pb-3 sm:px-4 sm:pb-4">
          {relay && !pairing && view?.status !== 'on' && view?.status !== 'starting' ? (
            <Button variant="ghost" disabled={starting} onClick={() => chooseRemoteRoute('relay')}>
              {t('remote.ui.usePrivateRelay', 'Use private relay')}
            </Button>
          ) : null}
          {view?.status === 'on' ? (
            <>
              <Button
                variant="danger-outline"
                data-testid="remote-access-off"
                disabled={state.busy}
                onClick={() => void turnRemoteAccessOff()}
              >
                {t('remote.ui.turnOff', 'Turn off')}
              </Button>
              {pairing ? (
                <Button variant="ghost" data-testid="remote-access-back" onClick={showRemoteOptions}>
                  {t('remote.ui.options', 'Options')}
                </Button>
              ) : (
                <Button
                  variant="primary"
                  data-testid="remote-access-pair"
                  data-autofocus
                  disabled={state.busy}
                  onClick={() => void newPairingCode()}
                >
                  {t('remote.ui.pairADevice', 'Pair a device')}
                </Button>
              )}
            </>
          ) : (
            <Button
              variant="primary"
              data-testid="remote-access-on"
              data-autofocus
              disabled={starting}
              onClick={() => void turnRemoteAccessOn()}
            >
              {starting ? <Spinner /> : null}
              {t('remote.ui.turnOnAndShowTheCode', 'Turn on and show the code')}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
