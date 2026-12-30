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
} from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { useEffect, useState } from 'react';

import { type PairingRequestView, PAIRING_REQUEST_TTL_MS } from '../../../types/remoteAccess';
import { deviceSummaryText } from '../_lib/deviceSummary';
import {
  approveDevice,
  denyDevice,
  remoteAccessStore,
  refreshRelaySetup,
  refreshRemoteState,
} from '../_lib/remoteAccessStore';
import { activeTunnel } from '../_lib/remoteSummary';

/**
 * The second factor, and the reason a photographed QR is not enough.
 *
 * Only ever rendered on the host: the hub sends pairing frames to local pages
 * alone, so a paired phone cannot approve the next device and make its own
 * access permanent.
 */
export function PairingApprovalDialog() {
  const state = useStore(remoteAccessStore);
  const relayRequest = state.relayView?.pending?.[0];
  const request = relayRequest ?? state.view?.pending?.[0];
  const route = state.independent ? (relayRequest ? 'relay' : 'tunnel') : undefined;
  if (request === undefined) return null;
  const error = route === undefined ? state.error : state.connectionError?.[route];
  const view = state.view;
  const viaRelay = relayRequest !== undefined || view?.transport === 'relay';
  // Only a Cloudflare edge reports a client address; private routes have nothing meaningful to show.
  const kind = view && activeTunnel(view).kind;
  const showEdge =
    !viaRelay && Boolean(request.edgeIp) && view?.transport === 'tunnel' && (kind === 'quick' || kind === 'named');

  return (
    <LiveApproval
      key={JSON.stringify([route, request.id, request.invitationGeneration, request.createdAt])}
      request={request}
      viaRelay={viaRelay}
      showEdge={showEdge}
      busy={state.busy}
      error={!!error}
      decide={(approve) => {
        const current = remoteAccessStore.state;
        if (current.busy || (current.relayView?.pending?.[0] ?? current.view?.pending?.[0]) !== request) return;
        void (approve ? approveDevice : denyDevice)(request.id, route).then(() => {
          // Independent connections already refresh both reads after every decision.
          if (route === undefined && remoteAccessStore.state.error) void refreshRemoteState();
        });
      }}
    />
  );
}
interface ApprovalProps {
  request: PairingRequestView;
  viaRelay?: boolean;
  showEdge: boolean;
  busy?: boolean;
  error?: boolean;
  decide?: (approve: boolean) => void;
  onClose?: () => void;
}
function LiveApproval(props: ApprovalProps) {
  const { request } = props;
  const [deadline] = useState(() =>
    Math.min(
      Date.parse(request.approvalExpiresAt ?? request.expiresAt),
      Date.now() + Math.min(PAIRING_REQUEST_TTL_MS, request.approvalRemainingMs ?? PAIRING_REQUEST_TTL_MS),
    ),
  );
  const [now, setNow] = useState(Date.now);
  const seconds = Math.max(0, Math.ceil((deadline - now) / 1000)) || 0;
  const expired = seconds === 0;
  useEffect(() => {
    if (expired) return;
    const tick = () => setNow(Date.now());
    const timer = window.setInterval(tick, 1000);
    document.addEventListener('visibilitychange', tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [expired]);
  // Account and browser claims can be explicitly unbound. Only a bound claim must supply a code.
  const status = request.accountProofStatus;
  const proof: Proof = expired
    ? 'settled'
    : status === 'proof_failed'
      ? status
      : request.commitmentBound === undefined ||
          (request.commitmentBound && !request.comparisonCode) ||
          !request.approvalRef ||
          !status ||
          (status === 'verified' && !(request.account?.issuer && request.account.org && request.account.subject))
        ? 'legacy'
        : status;
  return (
    <ApprovalView
      {...props}
      onClose={() => {
        if (proof === 'proof_failed' && !expired) props.decide?.(false);
        else {
          void refreshRemoteState();
          void refreshRelaySetup();
        }
      }}
      seconds={seconds}
      proof={proof}
      decide={(approve) => {
        if (Date.now() >= deadline) {
          setNow(Date.now());
          return;
        }
        props.decide?.(approve);
      }}
    />
  );
}
export type Proof =
  | 'unavailable'
  | 'not_required'
  | 'pending'
  | 'proof_retrying'
  | 'verified'
  | 'proof_failed'
  | 'settled'
  | 'legacy';
function proofCopy(proof: Proof, t: ReturnType<typeof useT>) {
  switch (proof) {
    case 'unavailable':
      return t('remote.approval.unavailable', 'Account verification is unavailable. Approval is still pending.');
    case 'not_required':
      return t(
        'remote.approval.not_required',
        'Personal pairing. No account was checked. Approve only the phone in your hand.',
      );
    case 'pending':
      return t('remote.approval.pending', 'Waiting for Po Cloud to verify the account.');
    case 'proof_retrying':
      return t('remote.approval.proof_retrying', 'Account verification is still pending. Po Cloud will try again.');
    case 'verified':
      return t('remote.approval.verified', 'Account verified by Po Cloud.');
    case 'proof_failed':
      return t('remote.approval.proof_failed', 'Account verification failed. Start a new pairing request.');
    case 'settled':
      return t(
        'remote.approval.settled',
        'This request is no longer pending. Check paired devices before trying again.',
      );
    case 'legacy':
      return t(
        'remote.approval.legacy',
        'This older request has no match code or verified account. Start a new pairing request.',
      );
  }
}

export function ApprovalView({
  request,
  viaRelay,
  showEdge,
  busy,
  error,
  decide,
  onClose,
  seconds,
  proof,
}: ApprovalProps & { seconds: number; proof: Proof }) {
  const t = useT();
  const closed = proof === 'proof_failed' || proof === 'settled';
  const bound = proof !== 'legacy' && request.commitmentBound;
  return (
    <Dialog open>
      <DialogContent
        data-testid="pairing-approval"
        className="max-w-md"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          if (event.currentTarget instanceof HTMLElement) event.currentTarget.focus();
        }}
      >
        <DialogHeader className="flex-col items-start">
          <DialogTitle>
            {closed
              ? t('remote.approval.closed', 'Pairing request closed')
              : t('remote.approval.title', 'Approve a new device?')}
          </DialogTitle>
          <DialogDescription>{proofCopy(proof, t)}</DialogDescription>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-3 text-sm">
          {proof === 'verified' && request.account && (
            <dl className="grid grid-cols-2 gap-1 break-all">
              <dt>{t('remote.approval.issuer', 'Issuer')}</dt>
              <dd>{request.account.issuer}</dd>
              <dt>{t('remote.approval.team', 'Team')}</dt>
              <dd>{request.account.org}</dd>
              <dt>{t('remote.approval.account', 'Account ID')}</dt>
              <dd>{request.account.subject}</dd>
            </dl>
          )}
          {!closed && (
            <>
              <p>
                {t(
                  'remote.approval.access',
                  'Approval gives this device your access, including permission to run shell commands.',
                )}
              </p>
              {bound && (
                <div>
                  <p>{t('remote.approval.compare', 'Check that both devices show this code')}</p>
                  <strong className="font-mono text-2xl">{request.comparisonCode}</strong>
                </div>
              )}
              <p data-testid="pairing-approval-expires">
                {t('remote.approval.expires', 'Expires in {time}', {
                  time: `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`,
                })}
              </p>
            </>
          )}
          {proof !== 'legacy' && request.approvalRef && (
            <p>
              {t('remote.approval.request', 'Request {ref} · {transport} · Invitation {generation}', {
                ref: request.approvalRef,
                transport:
                  viaRelay || request.transport === 'relay'
                    ? t('remote.approval.relay', 'Po Cloud relay')
                    : request.transport === 'lan'
                      ? t('remote.approval.lan', 'Local network')
                      : t('remote.approval.tunnel', 'Direct tunnel'),
                generation: request.invitationGeneration ?? '',
              })}
            </p>
          )}
          {viaRelay && <p>{t('remote.approval.viaRelay', 'This device is pairing through Po Cloud.')}</p>}
          {showEdge && (
            <p className="text-po-dim">
              {t('remote.approval.edge', 'The tunnel reported IP address {edgeIp}. This does not verify the device.', {
                edgeIp: request.edgeIp,
              })}
            </p>
          )}
          {error && (
            <p role="alert" className="text-po-red">
              {t('remote.approval.error', 'Could not confirm this request. Check paired devices before trying again.')}
            </p>
          )}
          <details>
            <summary className="cursor-pointer">{t('remote.approval.details', 'Technical details')}</summary>
            <p data-testid="pairing-approval-agent">{deviceSummaryText(request.userAgent, t)}</p>
            <p data-testid="pairing-approval-raw-agent" className="break-words font-mono">
              {request.userAgent}
            </p>
          </details>
        </DialogBody>
        <DialogFooter className="px-4 pb-4">
          {closed ? (
            <Button variant="outline" disabled={busy} onClick={onClose}>
              {t('remote.ui.close', 'Close')}
            </Button>
          ) : (
            <>
              <Button variant="outline" data-testid="pairing-deny" disabled={busy} onClick={() => decide?.(false)}>
                {t('remote.approval.deny', 'Deny')}
              </Button>
              <Button
                variant="primary"
                data-testid="pairing-approve"
                onClick={() => decide?.(true)}
                disabled={busy || (proof !== 'verified' && proof !== 'not_required')}
              >
                {t('remote.approval.approve', 'Approve')}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
