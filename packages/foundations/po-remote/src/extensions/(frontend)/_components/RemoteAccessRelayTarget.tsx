import { useT } from '@agimon-ai/po-core/web';
import {
  Badge,
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  OptionRow,
  QrCode,
  SectionLabel,
} from '@agimon-ai/po-web-components';

import { DEFAULT_RELAY_ADDRESS } from '../_lib/remoteAccessStore';
import { remoteFailureMessage } from '../_lib/remoteSummary';

export type RelayTargetPhase = 'ready' | 'pending' | 'failed' | 'connected';

export interface RelayTargetProps {
  phase: RelayTargetPhase;
  address: string;
  error?: string;
  busy?: boolean;
  locked?: boolean;
  linked?: boolean;
  accountRelay?: boolean;
  approvalUrl?: string;
  /** The device code Po Cloud's approval page must show. */
  approvalCode?: string;
  qr?: string;
  illustrative?: boolean;
  onAddressChange?: (address: string) => void;
  onTunnel?: () => void;
  onAdvance?: () => void;
  onClose?: () => void;
}

/** Presentation shared by the live dialog and its approved state stories. */
export function RemoteAccessRelayTarget({
  phase,
  address,
  error,
  busy,
  locked,
  linked,
  accountRelay,
  approvalUrl,
  approvalCode,
  qr,
  illustrative,
  onAddressChange,
  onTunnel,
  onAdvance,
  onClose,
}: RelayTargetProps) {
  const t = useT();
  const pending = approvalUrl !== undefined || phase === 'pending';
  const connected = phase === 'connected' && (accountRelay || qr !== undefined);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose?.();
      }}
    >
      <DialogContent
        width="lg"
        data-testid="remote-relay-target"
        onOpenAutoFocus={(event) => {
          // Focus the one primary action, not the server disclosure, matching the other remote dialogs.
          const content = event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
          const primary = content?.querySelector<HTMLElement>('[data-autofocus]') ?? null;
          if (primary === null) return;
          event.preventDefault();
          primary.focus();
        }}
      >
        <DialogHeader className="flex-col items-start">
          <DialogTitle>{t('remote.ui.remoteAccess', 'Remote access')}</DialogTitle>
          <DialogDescription>
            {t(
              'remote.ui.reachThisCockpitFromYourPhoneThroughAPrivateRelay',
              'Reach this cockpit from your phone through a private relay.',
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-5">
          {/* Most people never change the server, so it waits behind a disclosure unless it needs attention. */}
          <details
            data-testid="remote-relay-custom"
            className="flex flex-col gap-1.5"
            open={phase === 'failed' || address !== DEFAULT_RELAY_ADDRESS}
          >
            <summary className="cursor-pointer text-sm text-po-dim">
              {t('remote.ui.useCustomPoCloudServer', 'Use custom Po Cloud server')}
            </summary>
            <div className="mt-1.5 flex flex-col gap-1.5">
              <label htmlFor="remote-relay-address">
                <SectionLabel>{t('remote.ui.poCloudAddress', 'Po Cloud address')}</SectionLabel>
              </label>
              <Input
                id="remote-relay-address"
                data-testid="remote-relay-address"
                type="url"
                value={address}
                readOnly={connected || busy || locked || pending}
                aria-invalid={phase === 'failed' && !linked && !pending}
                aria-describedby="remote-relay-address-help"
                onChange={(event) => onAddressChange?.(event.target.value)}
              />
              <p id="remote-relay-address-help" className="text-sm text-po-dim">
                {t(
                  'remote.ui.hTTPSOnlyChangeItOnlyIfYouRunYourOwnPoCloud',
                  'HTTPS only. Change it only if you run your own Po Cloud.',
                )}
              </p>
            </div>
          </details>

          <div className="flex flex-col gap-1.5">
            <SectionLabel>{t('remote.ui.route', 'Route')}</SectionLabel>
            <OptionRow
              active
              data-testid="remote-relay-route-relay"
              role="button"
              aria-selected={undefined}
              aria-pressed="true"
            >
              <span className="flex flex-1 flex-col">
                <span className="text-base font-medium text-po-text">
                  {t('remote.ui.privateRelay', 'Private relay')}
                </span>
                <span className="text-sm text-po-dim">
                  {accountRelay
                    ? t(
                        'remote.ui.poCloudCanReadTheRequestsItForwardsOverAnEncryptedConnection',
                        'Po Cloud can read the requests it forwards over an encrypted connection.',
                      )
                    : t(
                        'remote.ui.trafficIsEncryptedEndToEndPoCloudOnlyForwardsIt',
                        'Traffic is encrypted end to end. Po Cloud only forwards it.',
                      )}
                </span>
              </span>
              <Badge tone="green">{t('remote.ui.selected', 'Selected')}</Badge>
            </OptionRow>
            <OptionRow
              data-testid="remote-relay-route-tunnel"
              role="button"
              aria-selected={undefined}
              aria-pressed="false"
              disabled={busy || locked}
              onClick={onTunnel}
            >
              <span className="flex flex-1 flex-col">
                <span className="text-base font-medium text-po-text">
                  {t('remote.ui.anotherConnectionMethod', 'Another connection method')}
                </span>
                <span className="text-sm text-po-dim">
                  {t(
                    'remote.ui.tunnelTailscaleTailcatOrLocalNetwork',
                    'Cloudflare tunnel, Tailscale Serve, Tailcat or local network.',
                  )}
                </span>
              </span>
            </OptionRow>
          </div>

          {connected ? (
            <div className="flex flex-col items-center gap-3">
              <Badge tone="green">{t('remote.ui.connected', 'Connected')}</Badge>
              <p className="text-center text-sm text-po-dim">
                {accountRelay
                  ? t(
                      'remote.ui.signInToPoOnYourPhoneWithThisAccountNoQRCodeNeeded',
                      'Sign in to Po on your phone with this account. No QR code needed.',
                    )
                  : illustrative
                    ? t(
                        'remote.ui.scanWithThePhoneCameraIllustrativeCodeNotARealCredential',
                        'Scan with the phone camera. Illustrative code, not a real credential.',
                      )
                    : t(
                        'remote.ui.scanToOpenThePoAppThenApproveThePhoneOnThisComputer',
                        'Scan to open the Po app. Then approve the phone on this computer.',
                      )}
              </p>
              {!accountRelay && qr ? (
                <div className="rounded-lg bg-po-hi p-3 text-po-deep">
                  <QrCode
                    value={qr}
                    size={200}
                    label={
                      illustrative
                        ? t('remote.ui.illustrativePairingCode', 'Illustrative pairing code')
                        : t('remote.ui.scanToPairThisDevice', 'Scan to pair this device')
                    }
                  />
                </div>
              ) : null}
            </div>
          ) : (
            <p data-testid="remote-relay-passkey-step" className="text-sm leading-relaxed text-po-dim">
              {pending
                ? approvalCode
                  ? t(
                      'remote.ui.approveCode',
                      'Approve in Po Cloud and check it shows {code}, then come back here to check approval.',
                      { code: approvalCode },
                    )
                  : t(
                      'remote.ui.approveInPoCloudThenComeBackHereToCheckApproval',
                      'Approve in Po Cloud, then come back here to check approval.',
                    )
                : linked
                  ? accountRelay
                    ? t(
                        'remote.ui.thisComputerIsLinkedTurnOnTheRelayToReachItFromPoOnYourPhone',
                        'This computer is linked. Turn on the relay to reach it from Po on your phone.',
                      )
                    : t(
                        'remote.ui.thisComputerIsLinkedConnectToPoCloudToPairADevice',
                        'This computer is linked. Connect to Po Cloud to pair a device.',
                      )
                  : t(
                      'remote.ui.approveInPoCloudToLinkThisComputerToYourAccountNotTheWholeTeam',
                      'Approve in Po Cloud to link this computer to your account, not the whole team.',
                    )}
              {approvalUrl ? (
                <>
                  {' '}
                  <a className="underline text-po-blue" href={approvalUrl} target="_blank" rel="noopener noreferrer">
                    {t('remote.ui.openPoCloud', 'Open Po Cloud')}
                  </a>
                </>
              ) : null}
            </p>
          )}

          {error !== undefined ? (
            <p role="alert" data-testid="remote-relay-error" className="text-sm text-po-red">
              {remoteFailureMessage(error, t)}
            </p>
          ) : null}
        </DialogBody>
        <DialogFooter className="px-3 pb-3 sm:px-4 sm:pb-4">
          {connected ? (
            <Button variant="primary" data-autofocus onClick={onClose}>
              {t('remote.ui.done', 'Done')}
            </Button>
          ) : (
            <Button variant="primary" data-autofocus data-testid="remote-relay-link" loading={busy} onClick={onAdvance}>
              {pending
                ? t('remote.ui.checkApproval', 'Check approval')
                : phase === 'failed'
                  ? t('remote.ui.tryAgain', 'Try again')
                  : linked
                    ? accountRelay
                      ? t('remote.ui.turnOnRelay', 'Turn on relay')
                      : t('remote.ui.connectAndShowCode', 'Connect and show code')
                    : t('remote.ui.linkToPoCloud', 'Link to Po Cloud')}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
