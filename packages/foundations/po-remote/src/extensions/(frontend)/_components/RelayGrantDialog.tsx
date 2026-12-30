import type { AccountRelayScope } from '@agimon-ai/po-core/protocol';
import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@agimon-ai/po-web-components';
import { useEffect, useRef, useState } from 'react';

import { readRelayGrant, changeRelayGrant, type RelayGrant, type Change } from '../_lib/relayGrant';
import { emptyScope, startReview } from '../_lib/relaySelection';
import { RelaySelection } from './RelaySelection';

type Page =
  | 'linked'
  | 'work'
  | 'permissions'
  | 'review'
  | 'overview'
  | 'stop'
  | 'closed'
  | 'uncertain'
  | 'stale'
  | 'failed'
  | 'loading'
  | 'unlinked';
interface RequestOptions {
  stop?: boolean;
  onStopped?: () => void;
  onCancel?: () => void;
}
interface Props extends RequestOptions {
  close: () => void;
  initial?: { page: Page; grant: RelayGrant; draft?: AccountRelayScope; expandedWorkspace?: string };
  read?: typeof readRelayGrant;
  change?: typeof changeRelayGrant;
}

export function RelayGrantDialog({
  initial,
  stop,
  close,
  onStopped,
  onCancel,
  read = readRelayGrant,
  change = changeRelayGrant,
}: Props) {
  const t = useT();
  const [page, go] = useState<Page>(initial?.page ?? 'loading');
  const [grant, setGrant] = useState(initial?.grant);
  const [draft, edit] = useState(initial?.draft ?? emptyScope);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const checkingStop = useRef(stop === true);
  const overview = page === 'overview';
  const review = grant?.review;
  const saved = grant?.enabled ? grant.scope : undefined;
  const devices = grant?.devices ?? [];
  const titles = {
    linked: t('remote.grant.linked', 'This Mac is linked'),
    work: t('remote.grant.work', 'Choose local work'),
    permissions: t('remote.grant.permissionsTitle', 'Remote actions and settings'),
    review: t('remote.grant.confirm', 'Confirm remote access'),
    overview: t('remote.grant.overview', 'Remote access & privacy'),
    stop: t('remote.grant.stopTitle', 'Turn off remote access?'),
    closed: t('remote.grant.closed', 'Remote access is off'),
    uncertain: t('remote.grant.uncertain', 'Stop not confirmed'),
    stale: t('remote.grant.stale', 'Access changed'),
    failed: t('remote.grant.failed', 'Cannot verify remote access'),
    loading: t('remote.grant.loading', 'Checking remote access'),
    unlinked: t('remote.grant.unlinked', 'Computer not linked'),
  };
  const step = page === 'linked' ? 1 : page === 'work' ? 2 : page === 'permissions' ? 3 : page === 'review' ? 4 : 0;
  useEffect(() => {
    if (page !== 'loading') return;
    let live = true;
    void read().then((current) => {
      if (!live) return;
      setGrant(current);
      edit(emptyScope);
      if (!current) go('failed');
      else if (!current.link) go('unlinked');
      else if (current.enabled) go(stop ? 'stop' : 'overview');
      else if (checkingStop.current) go(current.devices.length ? 'uncertain' : 'closed');
      else go(current.review ? 'linked' : 'failed');
    });
    return () => {
      live = false;
    };
  }, [read, page, stop]);
  function cancel() {
    if (pending.current) return;
    if (!stop && saved && ['work', 'permissions', 'review', 'stop'].includes(page)) {
      edit(emptyScope);
      go('overview');
      return;
    }
    close();
    onCancel?.();
  }
  async function submit(input: Change) {
    if (pending.current) return;
    checkingStop.current = input.action === 'stop';
    pending.current = true;
    setBusy(true);
    const result = await change(input);
    pending.current = false;
    setBusy(false);
    if (!initial) window.dispatchEvent(new Event('po:account-relay-changed'));
    if (result.status !== 'confirmed') {
      setGrant(undefined);
      edit(emptyScope);
      go(input.action === 'stop' ? 'uncertain' : result.status === 'stale' ? 'stale' : 'failed');
      return;
    }
    setGrant(result.grant);
    if (input.action === 'stop' && onStopped) {
      close();
      onStopped();
      return;
    }
    go(input.action === 'stop' ? 'closed' : 'overview');
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) cancel();
      }}
    >
      <DialogContent>
        <DialogTitle>{titles[page]}</DialogTitle>
        <DialogDescription>
          {review
            ? [review.account, review.team, review.computer].join(' · ')
            : t('remote.grant.overview', 'Remote access & privacy')}
        </DialogDescription>
        <DialogBody>
          <div className="space-y-4 break-words text-sm" aria-busy={busy}>
            {!!step && (
              <p className="text-po-dim">
                {t('remote.grant.step', 'Step {step} of 4 · Link / Workspaces / Permissions / Review', {
                  step: String(step),
                })}
              </p>
            )}
            {page === 'linked' && (
              <p>
                {t(
                  'remote.grant.linkedBody',
                  '0 sessions exposed. Choose which existing sessions to reach from your own devices. Direct QR pairing and tunnels are separate.',
                )}
              </p>
            )}
            {page === 'unlinked' && <p>{t('remote.grant.linkFirst', 'Link this computer in Po Cloud first.')}</p>}
            {review && (page === 'work' || page === 'permissions' || page === 'review' || page === 'overview') && (
              <RelaySelection
                page={page}
                review={review}
                scope={overview && saved ? saved : draft}
                saved={saved}
                edit={edit}
                expandedWorkspace={initial?.expandedWorkspace}
              />
            )}
            {overview && (
              <>
                {!review && <p role="alert">{t('remote.grant.failed', 'Cannot verify remote access')}</p>}
                <strong>
                  {t('remote.grant.connected', 'Connected now · Account relay only ({count})', {
                    count: String(devices.length),
                  })}
                </strong>
                {devices.map(({ deviceAdmissionId }) => (
                  <div className="flex items-center justify-between gap-2" key={deviceAdmissionId}>
                    <span className="min-w-0 break-all">{deviceAdmissionId}</span>
                    <Button
                      variant="ghost"
                      disabled={busy}
                      aria-label={t('remote.grant.disconnectLabel', 'Disconnect phone: {phone}', {
                        phone: deviceAdmissionId,
                      })}
                      onClick={() => void submit({ action: 'disconnect', deviceAdmissionId })}
                    >
                      {t('remote.grant.disconnect', 'Disconnect phone')}
                    </Button>
                  </div>
                ))}
                <p>
                  {t(
                    'remote.grant.separate',
                    'Disconnected phones must reconnect explicitly. Paired devices are separate.',
                  )}
                </p>
              </>
            )}
            {page === 'stop' && (
              <p>
                {devices.length
                  ? t('remote.grant.disconnectAll', 'Disconnect {phones}.', {
                      phones: devices.map((d) => d.deviceAdmissionId).join(', '),
                    })
                  : t('remote.grant.noPhones', 'No phones connected.')}{' '}
                {t(
                  'remote.grant.stopBody',
                  'This Mac stays linked. Local sessions keep running. Cloud session readers do not change.',
                )}
              </p>
            )}
            {page === 'closed' && (
              <p>
                {t('remote.grant.confirmed', 'The host confirmed that remote access is off. This Mac stays linked.')}
              </p>
            )}
            {page === 'uncertain' && (
              <p role="alert">
                {t('remote.grant.uncertainBody', 'This Mac did not confirm the stop. Phones may still have access.')}
              </p>
            )}
            {page === 'failed' && (
              <p role="alert">
                {t('remote.grant.failureBody', 'Check the host connection and verify access before making changes.')}
              </p>
            )}
            {page === 'stale' && (
              <p role="alert">
                {t(
                  'remote.grant.staleBody',
                  'The grant changed during review. Review the latest access before editing again.',
                )}
              </p>
            )}
          </div>
        </DialogBody>
        <DialogFooter>
          {page !== 'closed' && (
            <Button variant="ghost" disabled={busy} onClick={cancel}>
              {overview ? t('remote.grant.close', 'Close') : t('remote.grant.cancel', 'Cancel')}
            </Button>
          )}
          {page === 'linked' && (
            <Button onClick={() => go('work')}>{t('remote.grant.choose', 'Choose workspaces')}</Button>
          )}
          {page === 'work' && (
            <Button disabled={!draft.workspaces.length} onClick={() => go('permissions')}>
              {t('remote.grant.permissions', 'Permissions')}
            </Button>
          )}
          {page === 'permissions' && (
            <>
              <Button variant="ghost" onClick={() => go('work')}>
                {t('remote.grant.back', 'Back')}
              </Button>
              <Button disabled={!draft.view} onClick={() => go('review')}>
                {t('remote.grant.review', 'Review')}
              </Button>
            </>
          )}
          {page === 'review' && grant?.link && review && (
            <>
              <Button variant="ghost" disabled={busy} onClick={() => go('permissions')}>
                {t('remote.grant.back', 'Back')}
              </Button>
              <Button
                disabled={busy || !draft.view || !draft.workspaces.length}
                onClick={() => {
                  if (grant.link)
                    void submit({ action: 'confirm', link: grant.link, grantEpoch: grant.grantEpoch, scope: draft });
                }}
              >
                {saved ? t('remote.grant.save', 'Save changes') : t('remote.grant.enable', 'Enable remote access')}
              </Button>
            </>
          )}
          {overview && (
            <>
              <Button variant="ghost" disabled={busy} onClick={() => go('stop')}>
                {t('remote.grant.stop', 'Turn off remote access')}
              </Button>
              <Button
                disabled={busy || !review}
                onClick={() => {
                  if (review && saved) {
                    edit(startReview(saved, review));
                    go('work');
                  }
                }}
              >
                {t('remote.grant.edit', 'Edit access')}
              </Button>
            </>
          )}
          {page === 'stop' && (
            <Button disabled={busy} onClick={() => void submit({ action: 'stop' })}>
              {t('remote.grant.stop', 'Turn off remote access')}
            </Button>
          )}
          {['uncertain', 'stale', 'failed', 'unlinked'].includes(page) && (
            <Button onClick={() => go('loading')}>{t('remote.grant.check', 'Check status')}</Button>
          )}
          {page === 'closed' && <Button onClick={cancel}>{t('remote.grant.done', 'Done')}</Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Leave the event boundary inert until account relay security validation is complete. */
const grantManagementEnabled = false;
export function RelayGrantOverlay() {
  const [request, setRequest] = useState<RequestOptions>();
  useEffect(() => {
    if (!grantManagementEnabled) return;
    function open(event: Event) {
      const detail = (event as CustomEvent<RequestOptions>).detail;
      setRequest((current) => current ?? detail ?? {});
    }
    window.addEventListener('po:account-relay-open', open);
    return () => window.removeEventListener('po:account-relay-open', open);
  }, []);
  return request ? (
    <RelayGrantDialog
      stop={request.stop}
      onStopped={request.onStopped}
      onCancel={request.onCancel}
      close={() => setRequest(undefined)}
    />
  ) : null;
}
