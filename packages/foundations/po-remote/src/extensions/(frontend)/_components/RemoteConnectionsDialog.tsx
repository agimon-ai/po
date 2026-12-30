import { useLocale, useT } from '@agimon-ai/po-core/web';
import {
  Badge,
  Button,
  CopyButton,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  HelpIcon,
  Input,
  SectionLabel,
} from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { useEffect } from 'react';

import type { RemoteAccessStateView } from '../../../types/remoteAccess';
import {
  type RemoteAccessState,
  DEFAULT_RELAY_ADDRESS,
  refreshRemoteState,
  remoteAccessStore,
} from '../_lib/remoteAccessStore';
import {
  methodUnavailable,
  remoteFailureMessage,
  requiredBinary,
  transportCopy,
  transportHelp,
  tunnelFailureMessage,
} from '../_lib/remoteSummary';
import { useUiState } from '../_lib/uiState';
import { TunnelMethodSwitch } from './TunnelMethodFields';

type Status = RemoteAccessStateView['status'];

/** Focus and visibilitychange arrive together when the tab returns; checks closer than this are one return. */
const RECHECK_GAP_MS = 1000;

function ConnectionStatus({ status }: { status: Status }) {
  const t = useT();
  const statusLabel: Record<Status, string> = {
    off: t('remote.ui.off', 'Off'),
    starting: t('remote.ui.starting', 'Starting'),
    on: t('remote.ui.connected', 'Connected'),
    failed: t('remote.ui.failed', 'Failed'),
  };
  return (
    <Badge tone={status === 'on' ? 'green' : status === 'failed' ? 'red' : 'neutral'}>{statusLabel[status]}</Badge>
  );
}

/** A time limit is the owner's own setting doing its job, so it reads as a quiet note, never as a failure. */
function ClosedAtLimit({ at }: { at?: string }) {
  const locale = useLocale();
  const t = useT();
  if (!at) return null;
  const time = new Date(at).toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' });
  return (
    <p className="text-sm text-po-dim">
      {t('remote.ui.closedAt', 'Turned off at its time limit at {time}.', { time })}
    </p>
  );
}

interface RemoteConnectionsProps {
  relayStatus: Status;
  tunnelStatus: Status;
  address: string;
  approvalUrl?: string;
  /** The device code Po Cloud's approval page must show. */
  approvalCode?: string;
  linked?: boolean;
  link?: NonNullable<RemoteAccessState['relay']>['link'];
  restoreFailed?: boolean;
  accountRelay?: boolean;
  busy?: boolean;
  relayError?: string;
  tunnelError?: string;
  /** ISO 8601, when auto-close last turned each connection off. */
  relayClosedAt?: string;
  tunnelClosedAt?: string;
  onAddressChange: (address: string) => void;
  onRelayAdvance?: () => void;
  onRelayStop?: () => void;
  onTunnelAdvance?: () => void;
  onTunnelStop?: () => void;
  /** Turns the tunnel off and on again so a saved method change applies. */
  onTunnelRestart?: () => void;
  onClose?: () => void;
}

export function RemoteConnectionsDialog(props: RemoteConnectionsProps) {
  const t = useT();
  const { address, relayStatus, tunnelStatus, approvalUrl, approvalCode, linked, busy, relayError, tunnelError } =
    props;
  // The tunnel card names the configured method, never a hardcoded "public tunnel".
  const view = useStore(remoteAccessStore, (state) => state.view);
  const method = view === undefined ? undefined : transportCopy(view, t);
  const binary = view === undefined ? undefined : requiredBinary(view);
  const help = view === undefined ? undefined : transportHelp(view, t);
  const [helpOpen, setHelpOpen] = useUiState('connections/help', false);
  const unavailable = view !== undefined && methodUnavailable(view);
  const tunnelReason =
    view?.failure !== undefined && tunnelError === view.error
      ? tunnelFailureMessage(view, t)
      : tunnelError && remoteFailureMessage(tunnelError, t);
  const tunnelLabel = method?.name ?? t('remote.ui.tunnel', 'Tunnel');
  const relayOn = relayStatus === 'on';
  const tunnelOn = tunnelStatus === 'on';
  const relayBusy = busy || relayStatus === 'starting';
  const tunnelBusy = busy || tunnelStatus === 'starting';
  // Coming back from the Po Cloud tab is the moment approval most likely landed; the button stays as a fallback.
  const checkApproval = approvalUrl && !busy ? props.onRelayAdvance : undefined;
  useEffect(() => {
    if (checkApproval === undefined) return;
    // Returning to the tab fires both focus and visibilitychange; one check is enough.
    let last = 0;
    const recheck = () => {
      if (!document.hasFocus() || document.visibilityState !== 'visible' || Date.now() - last < RECHECK_GAP_MS) return;
      last = Date.now();
      checkApproval();
    };
    const poll = window.setInterval(recheck, 5000);
    window.addEventListener('focus', recheck);
    document.addEventListener('visibilitychange', recheck);
    return () => {
      window.clearInterval(poll);
      window.removeEventListener('focus', recheck);
      document.removeEventListener('visibilitychange', recheck);
    };
  }, [checkApproval]);
  if (!approvalUrl && ((linked && props.link) || (relayOn && !linked && !props.link)))
    return (
      <AccessView
        {...props}
        tunnelLabel={tunnelLabel}
        tunnelError={tunnelReason}
        relayError={relayError && remoteFailureMessage(relayError, t)}
        unavailable={unavailable}
      />
    );
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) props.onClose?.();
      }}
    >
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
          <DialogTitle>{t('remote.ui.remoteAccess', 'Remote access')}</DialogTitle>
          <DialogDescription>
            {t('remote.ui.useEitherConnectionOrKeepBothOn', 'Use either connection, or keep both on.')}
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-4">
          <section
            aria-label={t('remote.ui.privateRelay', 'Private relay')}
            className="flex flex-col gap-3 rounded-lg border border-po-border p-3"
          >
            <div className="flex items-center justify-between gap-2">
              <SectionLabel>{t('remote.ui.privateRelay', 'Private relay')}</SectionLabel>
              <ConnectionStatus status={relayStatus} />
            </div>
            <p className="text-sm text-po-dim">
              {props.accountRelay
                ? t(
                    'remote.ui.poCloudCanReadTheRequestsItForwardsOverAnEncryptedConnectionOnlyYourAccountCanUseThisComputerThroughPoCloud',
                    'Po Cloud can read the requests it forwards over an encrypted connection. Only your account can use this computer through Po Cloud.',
                  )
                : t(
                    'remote.ui.trafficIsEncryptedEndToEndPoCloudOnlyForwardsItYouApproveThisComputerInPoCloudForYourAccountNotTheWholeTeam',
                    'Traffic is encrypted end to end. Po Cloud only forwards it. You approve this computer in Po Cloud, for your account, not the whole team.',
                  )}
            </p>
            {relayOn ? (
              <div className="flex flex-col gap-1">
                <p className="text-sm text-po-text">{address}</p>
                {props.accountRelay ? (
                  <p className="text-sm text-po-dim">
                    {t(
                      'remote.ui.signInToPoOnYourPhoneWithThisAccountNoQRCodeNeeded',
                      'Sign in to Po on your phone with this account. No QR code needed.',
                    )}
                  </p>
                ) : null}
              </div>
            ) : (
              <details
                className="group text-sm"
                open={Boolean(relayError) || address.trim() !== DEFAULT_RELAY_ADDRESS}
                data-testid="remote-cloud-custom"
              >
                <summary className="cursor-pointer text-po-dim hover:text-po-hi">
                  {t('remote.ui.useCustomPoCloudServer', 'Use custom Po Cloud server')}
                </summary>
                <div className="mt-2 flex flex-col gap-1.5">
                  <label htmlFor="remote-cloud-address">
                    <SectionLabel>{t('remote.ui.poCloudAddress', 'Po Cloud address')}</SectionLabel>
                  </label>
                  <Input
                    id="remote-cloud-address"
                    type="url"
                    value={address}
                    onChange={(event) => props.onAddressChange(event.target.value)}
                    disabled={relayBusy}
                    aria-describedby="remote-cloud-address-help"
                  />
                  <p id="remote-cloud-address-help" className="text-sm text-po-dim">
                    {t(
                      'remote.ui.hTTPSOnlyChangeThisIfYouRunYourOwnPoCloud',
                      'HTTPS only. Change this if you run your own Po Cloud.',
                    )}
                  </p>
                </div>
              </details>
            )}
            {approvalUrl ? (
              <p className="text-sm text-po-dim">
                <a className="text-po-blue underline" href={approvalUrl} target="_blank" rel="noopener noreferrer">
                  {t('remote.ui.openApprovalInPoCloud', 'Open approval in Po Cloud')}
                </a>
                {approvalCode ? (
                  <>
                    {' '}
                    {t('remote.ui.andCheckItShows', 'and check it shows')}{' '}
                    <strong className="font-mono text-po-text">{approvalCode}</strong>
                    <CopyButton text={approvalCode} className="align-middle" />
                  </>
                ) : null}
                {t('remote.ui.thenReturnHereToCheckIt', ', then return here to check it.')}
              </p>
            ) : null}
            <ClosedAtLimit at={props.relayClosedAt} />
            {relayError ? (
              <p role="alert" className="text-sm text-po-red">
                {remoteFailureMessage(relayError, t)}
              </p>
            ) : null}
            <div className="flex flex-wrap gap-2">
              {!relayOn || !props.accountRelay ? (
                <Button
                  variant={relayOn ? 'outline' : 'primary'}
                  disabled={relayBusy}
                  onClick={props.onRelayAdvance}
                  data-testid="remote-relay-advance"
                  data-autofocus={relayOn ? undefined : true}
                >
                  {relayOn
                    ? t('remote.ui.pairThroughRelay', 'Pair through relay')
                    : approvalUrl
                      ? t('remote.ui.checkApproval', 'Check approval')
                      : linked
                        ? t('remote.ui.turnOnRelay', 'Turn on relay')
                        : t('remote.ui.linkToPoCloud', 'Link to Po Cloud')}
                </Button>
              ) : null}
              {relayOn ? (
                <Button variant="ghost" disabled={busy} onClick={props.onRelayStop}>
                  {t('remote.ui.turnOffRelay', 'Turn off relay')}
                </Button>
              ) : null}
            </div>
          </section>
          <section aria-label={tunnelLabel} className="flex flex-col gap-3 rounded-lg border border-po-border p-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1">
                <SectionLabel>{tunnelLabel}</SectionLabel>
                {help ? (
                  <Button
                    variant="ghost"
                    size="icon-md"
                    aria-label={t('remote.ui.howThisWorks', 'How {method} works', { method: tunnelLabel })}
                    aria-expanded={helpOpen}
                    aria-controls="remote-tunnel-help"
                    data-testid="remote-tunnel-help-toggle"
                    onClick={() => setHelpOpen((open) => !open)}
                  >
                    <HelpIcon aria-hidden className="size-4" />
                  </Button>
                ) : null}
              </div>
              <ConnectionStatus status={tunnelStatus} />
            </div>
            {help && helpOpen ? (
              <div
                id="remote-tunnel-help"
                className="flex flex-col gap-2 rounded-md bg-po-deep p-3 text-sm text-po-text"
                data-testid="remote-tunnel-help"
              >
                <p>{help.text}</p>
                {help.command ? (
                  <p className="flex items-center gap-1">
                    <code className="font-mono">{/* no-untranslated-jsx: ignore - Shell command. */ help.command}</code>
                    <CopyButton text={help.command} />
                  </p>
                ) : null}
              </div>
            ) : null}
            <p className="text-sm text-po-dim" data-testid="remote-tunnel-scope">
              {method?.scope}
              {binary === undefined || unavailable ? null : (
                <>
                  {method ? ' \u00b7 ' : null}
                  {t('remote.ui.requires', 'Requires')}{' '}
                  <code>{/* no-untranslated-jsx: ignore - Executable name. */ binary}</code>{' '}
                  {t('remote.ui.onThisComputer', 'on this computer.')}
                </>
              )}
            </p>
            {unavailable && !tunnelReason ? (
              <p className="text-sm text-po-text" data-testid="remote-tunnel-unavailable">
                {binary === 'tailcat'
                  ? t(
                      'remote.error.tailcatNotInstalled',
                      'Tailcat is not bundled in this install. Choose another connection method.',
                    )
                  : t(
                      'remote.error.cloudflaredNotInstalled',
                      'Install cloudflared (brew install cloudflared), then choose Check again.',
                    )}
              </p>
            ) : null}
            <ClosedAtLimit at={props.tunnelClosedAt} />
            {tunnelReason ? (
              <p role="alert" className="text-sm text-po-red">
                {tunnelReason}
              </p>
            ) : null}
            <div className="flex flex-wrap gap-2">
              <Button
                variant="outline"
                disabled={tunnelBusy || (unavailable && !tunnelOn)}
                onClick={props.onTunnelAdvance}
              >
                {view?.transport === 'lan'
                  ? tunnelOn
                    ? t('remote.ui.pairADevice', 'Pair a device')
                    : t('remote.ui.turnOn', 'Turn on')
                  : tunnelOn
                    ? t('remote.ui.pairAPhone', 'Pair a phone')
                    : t('remote.ui.turnOnTunnel', 'Turn on tunnel')}
              </Button>
              {tunnelOn ? (
                <Button variant="ghost" disabled={busy} onClick={props.onTunnelStop}>
                  {view?.transport === 'lan'
                    ? t('remote.ui.turnOff', 'Turn off')
                    : t('remote.ui.turnOffTunnel', 'Turn off tunnel')}
                </Button>
              ) : null}
              {unavailable && !tunnelOn ? (
                <Button
                  variant="ghost"
                  data-testid="remote-tunnel-check-again"
                  onClick={() => void refreshRemoteState(true)}
                >
                  {t('remote.ui.checkAgain', 'Check again')}
                </Button>
              ) : null}
            </div>
            <TunnelMethodSwitch
              on={tunnelOn}
              cloudOn={relayOn}
              busy={tunnelBusy}
              onTurnOn={props.onTunnelAdvance}
              onRestart={props.onTunnelRestart}
            />
          </section>
          <p className="text-sm text-po-dim">
            {t(
              'remote.ui.pairedDevicesHaveTheSameAccessYouHaveHerePairOnlyDevicesYouHold',
              'Paired devices have the same access you have here. Pair only devices you hold.',
            )}
          </p>
        </DialogBody>
        <DialogFooter className="px-3 pb-3 sm:px-4 sm:pb-4">
          <Button variant="outline" onClick={() => window.location.assign('/settings/remote')}>
            Remote control settings
          </Button>
          <Button variant="ghost" onClick={props.onClose}>
            {t('remote.ui.done', 'Done')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function AccessView(
  props: Omit<RemoteConnectionsProps, 'address' | 'onAddressChange'> & { tunnelLabel: string; unavailable?: boolean },
) {
  const { link: linked, relayStatus, tunnelStatus, busy, restoreFailed, relayError, tunnelError } = props;
  const active = relayStatus === 'on';
  const tunnelOn = tunnelStatus === 'on';
  const restore = restoreFailed && !active;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onClose?.();
      }}
    >
      <DialogContent width="lg" data-testid="remote-access-dialog">
        <DialogHeader className="flex-col items-start">
          <DialogTitle>Remote access</DialogTitle>
          <DialogDescription>Choose how to reach this computer from another device.</DialogDescription>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-4 text-sm">
          <section className="flex flex-col gap-2">
            <h3 className="text-base font-semibold">{linked ? 'Linked to Po Cloud' : 'Private relay'}</h3>
            {linked ? (
              <dl className="grid grid-cols-2 gap-1 break-all">
                <dt>Cloud</dt>
                <dd>{linked.origin}</dd>
                <dt>Team</dt>
                <dd>{linked.org}</dd>
                <dt>Host</dt>
                <dd>{linked.host}</dd>
                <dt>Account ID</dt>
                <dd>{linked.subject}</dd>
              </dl>
            ) : (
              <p>Configured on this computer without an account link.</p>
            )}
            <p className="font-semibold">
              {active
                ? 'Relay active'
                : relayStatus === 'starting'
                  ? 'Relay starting'
                  : relayStatus === 'failed'
                    ? 'Relay failed'
                    : 'Relay off'}
            </p>
            {restore && (
              <p role="alert" className="text-po-red">
                The relay could not reconnect after restart. Your account is still linked. Check your connection and try
                again.
              </p>
            )}
            {linked && <p>Sign in to Po Cloud to use the relay. Phone pairing uses a direct tunnel.</p>}
            <ClosedAtLimit at={props.relayClosedAt} />
            {relayError && (
              <p role="alert" className="text-po-red">
                {relayError}
              </p>
            )}
            <Button
              variant="outline"
              disabled={busy || relayStatus === 'starting'}
              onClick={active ? props.onRelayStop : props.onRelayAdvance}
            >
              {active ? 'Turn off relay' : restore ? 'Retry relay' : 'Turn on relay'}
            </Button>
          </section>
          <section className="flex flex-col gap-2">
            <h3 className="text-base font-semibold">Direct tunnel</h3>
            <p>
              {tunnelOn
                ? 'Connected via ' + props.tunnelLabel
                : tunnelStatus === 'starting'
                  ? 'Starting'
                  : tunnelStatus === 'failed'
                    ? 'Failed'
                    : 'Off'}
            </p>
            <ClosedAtLimit at={props.tunnelClosedAt} />
            {tunnelError && (
              <p role="alert" className="text-po-red">
                {tunnelError}
              </p>
            )}
            <Button
              variant="outline"
              disabled={busy || tunnelStatus === 'starting' || (!tunnelOn && props.unavailable)}
              onClick={tunnelOn ? props.onTunnelStop : props.onTunnelAdvance}
            >
              {tunnelOn ? 'Turn off tunnel' : 'Turn on tunnel'}
            </Button>
          </section>
        </DialogBody>
        <DialogFooter className="px-4 pb-4">
          <Button variant="outline" onClick={() => window.location.assign('/settings/remote')}>
            Remote control settings
          </Button>
          <Button variant="primary" disabled={busy || !tunnelOn} onClick={props.onTunnelAdvance}>
            Pair a phone
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
