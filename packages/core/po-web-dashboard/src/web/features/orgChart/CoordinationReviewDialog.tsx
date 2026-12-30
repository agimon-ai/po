import type { WorkspaceCoordination } from '@agimon-ai/po-core/apiContracts';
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
  DialogTrigger,
  EmptyState,
  LoadingState,
  Panel,
} from '@agimon-ai/po-web-components';
import { useState } from 'react';

import { refreshCoordination, submitCoordination } from '../../stores/coordinationStore';

type Review = WorkspaceCoordination['reviews'][number];
const target = 'min-h-11 min-w-11 motion-reduce:transition-none';

function outcomeText(t: ReturnType<typeof useT>, outcome: Review['approvePreview'][number]): string {
  if (outcome.status === 'implicit-home') return t('webDashboard.coordination.reportsToHome', 'Reports to Home');
  if (outcome.status === 'suspended')
    return t('webDashboard.coordination.reportingPaused', 'Reporting is paused. Home has not taken over.');
  return outcome.coordinatorWorkspaceId === undefined
    ? t('webDashboard.coordination.reportsToAnother', 'Reports to another coordinator')
    : t('webDashboard.coordination.reportsTo', 'Reports to {workspace}', { workspace: outcome.coordinatorWorkspaceId });
}

export function CoordinationReviewDialog({
  host,
  workspace,
  label,
  review,
  busy,
  writable,
}: {
  host: { id: string; name: string };
  workspace: string;
  label?: string;
  review?: Review;
  busy?: boolean;
  writable: boolean;
}) {
  const t = useT();
  const [submitting, setSubmitting] = useState(false);
  const [clearToken, setClearToken] = useState<string>();
  const [stale, setStale] = useState(false);
  const [message, setMessage] = useState('');
  const blocked = !writable || stale || submitting || busy;
  const clearOpen = clearToken !== undefined && review?.reviewToken === clearToken;
  const [shownToken, setShownToken] = useState(review?.reviewToken);
  const changed = shownToken !== undefined && review !== undefined && shownToken !== review.reviewToken;
  if (shownToken === undefined && review !== undefined) setShownToken(review.reviewToken);

  const refresh = async () => {
    setClearToken(undefined);
    const next = await refreshCoordination(host.id);
    if (next?.coverage !== 'live') return;
    setShownToken(
      next.coordination?.reviews.find(({ coordinatorWorkspaceId }) => coordinatorWorkspaceId === workspace)
        ?.reviewToken,
    );
    setStale(false);
    setMessage('');
  };
  const submit = async (action: 'approve' | 'clear') => {
    if (blocked || changed || !review?.permittedActions[action] || (action === 'clear' && !clearOpen)) return;
    setSubmitting(true);
    const result = await submitCoordination(host.id, workspace, review.reviewToken, action);
    setSubmitting(false);
    setClearToken(undefined);
    if ('ok' in result) {
      setShownToken(undefined);
      setMessage(
        result.refreshed
          ? action === 'clear'
            ? t('webDashboard.coordination.cleared', 'Repository approval cleared.')
            : t('webDashboard.coordination.saved', 'Repository approval saved.')
          : t(
              'webDashboard.coordination.outcomeUnconfirmed',
              'The host accepted the change, but the current outcome could not be confirmed. Refresh before continuing.',
            ),
      );
      setStale(!result.refreshed);
    } else {
      setMessage(result.error);
      // Do not reuse a submitted token after an ambiguous failure, conflict or stale precondition.
      setStale(true);
    }
  };
  const needsRefresh = stale || changed;

  return (
    <Panel className="grid gap-4 p-4">
      <div>
        <h2 className="font-semibold text-po-hi">
          {t('webDashboard.coordination.reviewOn', 'Review on {host}', { host: host.name })}
        </h2>
        {review ? (
          <p className="break-all text-po-dim">
            {label} · <code>{workspace}</code> · <code>{review.root}</code>
          </p>
        ) : null}
      </div>
      {message ? <p role="status">{message}</p> : null}
      {needsRefresh ? (
        <p role="status" className="text-po-yellow">
          {t(
            'webDashboard.coordination.refreshRequired',
            'The reviewed outcome needs to be refreshed before submitting.',
          )}
        </p>
      ) : null}
      {review === undefined ? (
        busy || submitting ? (
          <LoadingState label={t('webDashboard.coordination.refreshing', 'Refreshing reporting review')} />
        ) : (
          <EmptyState
            title={t('webDashboard.coordination.noReview', 'No reporting review is available')}
            description={t(
              'webDashboard.coordination.ownerOnly',
              'Only the host owner can review repository reporting changes.',
            )}
          />
        )
      ) : (
        <>
          {!writable ? (
            <p className="text-po-dim">
              {t('webDashboard.coordination.readOnly', 'Repository approval is read-only on this connection.')}
            </p>
          ) : null}
          {review.unresolvedError ? <p className="break-words text-po-red">{review.unresolvedError}</p> : null}
          {review.unavailableWorkspaceIds.length ? (
            <p className="break-words text-po-yellow">
              {t(
                'webDashboard.coordination.unavailable',
                'Unavailable: {workspaces}. Approval is paused until these workspaces can be reached.',
                { workspaces: review.unavailableWorkspaceIds.join(', ') },
              )}
            </p>
          ) : null}
          <ul className="grid gap-2 break-words text-po-dim">
            {review.approvePreview.map((outcome) => {
              const id = outcome.workspaceId;
              const proposed = review.proposedMemberIds.includes(id);
              const pinned = review.pinnedMemberIds.includes(id);
              return (
                <li key={id}>
                  {proposed
                    ? pinned
                      ? t('webDashboard.coordination.retained', 'Retained')
                      : t('webDashboard.coordination.added', 'Added')
                    : t('webDashboard.coordination.removed', 'Removed')}{' '}
                  · <code>{id}</code> · {outcomeText(t, outcome)}
                </li>
              );
            })}
          </ul>
          <div className="flex flex-wrap gap-2">
            <Button
              className={target}
              variant="primary"
              disabled={blocked || changed || !review.permittedActions.approve}
              onClick={() => void submit('approve')}
            >
              {t('webDashboard.coordination.approveWorkspaces', 'Approve these {count} workspaces', {
                count: String(review.proposedMemberIds.length),
              })}
            </Button>
            {writable && review.permittedActions.clear ? (
              <Dialog
                open={clearOpen}
                onOpenChange={(open) => {
                  if (!submitting) setClearToken(open ? review.reviewToken : undefined);
                }}
              >
                <DialogTrigger asChild>
                  <Button className={target} disabled={blocked || changed}>
                    {t('webDashboard.coordination.clear', 'Clear repository approval')}
                  </Button>
                </DialogTrigger>
                <DialogContent>
                  <DialogHeader>
                    <DialogTitle>{t('webDashboard.coordination.clearTitle', 'Clear repository approval?')}</DialogTitle>
                  </DialogHeader>
                  <DialogBody>
                    <DialogDescription>
                      {t(
                        'webDashboard.coordination.clearDescription',
                        'Review where the saved members will report. No workspace or session is deleted or restarted.',
                      )}
                    </DialogDescription>
                    <ul className="space-y-2 break-words text-po-dim">
                      {review.clearPreview.map((outcome) => (
                        <li key={outcome.workspaceId}>
                          <code>{outcome.workspaceId}</code> · {outcomeText(t, outcome)}
                        </li>
                      ))}
                    </ul>
                    <DialogFooter className="flex-wrap">
                      <Button className={target} disabled={submitting} onClick={() => setClearToken(undefined)}>
                        {t('webDashboard.common.cancel', 'Cancel')}
                      </Button>
                      <Button
                        className={target}
                        variant="danger"
                        disabled={blocked || changed}
                        onClick={() => void submit('clear')}
                      >
                        {t('webDashboard.coordination.confirmClear', 'Confirm clear approval')}
                      </Button>
                    </DialogFooter>
                  </DialogBody>
                </DialogContent>
              </Dialog>
            ) : null}
          </div>
        </>
      )}
      {needsRefresh || review === undefined || review.unavailableWorkspaceIds.length > 0 ? (
        <Button className={target} disabled={busy || submitting} onClick={() => void refresh()}>
          {t('webDashboard.coordination.refreshDiff', 'Refresh diff')}
        </Button>
      ) : null}
    </Panel>
  );
}
