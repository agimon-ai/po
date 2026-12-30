import { useT } from '@agimon-ai/po-core/web';
import { Badge, Button, CodeEditor, EmptyState, FileIcon, LoadingState, Panel } from '@agimon-ai/po-web-components';
import { useCallback, useState } from 'react';

import { scriptGroups, type ProfileScriptReview, type ProfileScriptsProps } from './profileScriptsTypes';

/** Presentation only. The owner supplies full, revision-pinned review snapshots and action handlers. */
export function ProfileScripts({
  scripts,
  loading,
  error,
  review,
  sourceLoading,
  sourceError,
  conflict,
  actionError,
  cleanupFailed,
  busy,
  onOpen,
  onClose,
  onRefresh,
  onRetrySource,
  onAction,
}: ProfileScriptsProps) {
  const t = useT();
  const [visibleSource, setVisibleSource] = useState<ProfileScriptReview>();
  const [visiblePermanent, setVisiblePermanent] = useState<ProfileScriptReview>();
  const sourceController = useCallback(
    (controller: unknown) => {
      setVisibleSource(controller ? review : undefined);
    },
    [review],
  );
  const permanentController = useCallback(
    (controller: unknown) => {
      setVisiblePermanent(controller ? review : undefined);
    },
    [review],
  );
  const codeVisible = review === visibleSource && (!review?.permanent || review === visiblePermanent);
  if (loading && !review) return <LoadingState label={t('profile.scripts.loadingScripts', 'Loading scripts')} />;
  if (error && !review)
    return (
      <EmptyState
        icon={<FileIcon />}
        tone="error"
        title={t('profile.scripts.couldNotLoadScripts', 'Could not load scripts')}
        description={t('profile.scripts.yourSavedScriptsHaveNotChanged', 'Your saved scripts have not changed.')}
        secondaryAction={
          onRefresh ? { label: t('profile.scripts.tryAgain', 'Try again'), onAction: onRefresh } : undefined
        }
      />
    );
  if (!scripts && !review) return null;
  const source = review?.source;
  const pending = source?.session !== undefined;
  const replacement = pending && review?.permanent !== undefined;
  const blocked = Boolean(busy || conflict || actionError || sourceLoading || sourceError || !onAction || !codeVisible);
  return (
    <div
      className={
        codeVisible
          ? 'profile-scripts-ready flex min-w-0 flex-col gap-4 text-sm text-po-text'
          : 'flex min-w-0 flex-col gap-4 text-sm text-po-text'
      }
    >
      <p className="text-po-dim">
        {t(
          'profile.scripts.scriptsSavedBySessionsStayPendingUntilYouReviewAndPromoteThemReadingCodeNeverRunsIt',
          'Scripts saved by sessions stay pending until you review and promote them. Reading code never runs it.',
        )}
      </p>
      {cleanupFailed ? (
        <p role="status" className="text-po-dim">
          {t('profile.scripts.cleanupFailed', 'Promoted. The pending copy remains and can be discarded separately.')}
        </p>
      ) : null}
      {source ? (
        <Panel className="flex min-w-0 flex-col gap-4 p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h3 className="break-all font-mono text-base text-po-hi">{source.name}</h3>
            <Badge tone={pending ? 'magenta' : 'neutral'}>
              {pending ? t('profile.scripts.pending', 'Pending') : t('profile.scripts.permanent', 'Permanent')}
            </Badge>
          </div>
          <p className="break-all text-po-dim">
            {pending
              ? t('profile.scripts.savedBySession', 'Saved by session {session}', { session: source.session ?? '' })
              : t('profile.scripts.availableToNewSessionsOnThisProfile', 'Available to new sessions on this profile.')}
          </p>
          {conflict ? (
            <div role="status" className="flex flex-col items-start gap-2 rounded-md border border-po-border p-3">
              <p>
                {t(
                  'profile.scripts.thisScriptChangedSinceReviewNothingWasAppliedTheCodeBelowIsTheExactVersionYouReviewed',
                  'This script changed since review. Nothing was applied. The code below is the exact version you reviewed.',
                )}
              </p>
              <Button variant="outline" disabled={Boolean(busy)} onClick={onRefresh}>
                {t('profile.scripts.refreshAndReviewAgain', 'Refresh and review again')}
              </Button>
            </div>
          ) : null}
          {actionError ? (
            <div role="alert" className="flex flex-col items-start gap-2 rounded-md border border-po-border p-3">
              <p>
                {t(
                  'profile.scripts.actionUnconfirmed',
                  'Could not confirm this action. Refresh and review again before retrying.',
                )}
              </p>
              <Button variant="outline" disabled={Boolean(busy)} onClick={onRefresh}>
                {t('profile.scripts.refreshAndReviewAgain', 'Refresh and review again')}
              </Button>
            </div>
          ) : null}
          {replacement && review.permanent ? (
            <>
              <h4 className="font-medium text-po-hi">{t('profile.scripts.oldPermanent', 'Old · Permanent')}</h4>
              <CodeEditor
                controllerRef={permanentController}
                value={review.permanent.code}
                path={`${source.name}.ts`}
                readOnly
                className="max-h-96 min-h-24 overflow-auto rounded-md border border-po-border"
              />
              <h4 className="font-medium text-po-hi">{t('profile.scripts.newPending', 'New · Pending')}</h4>
            </>
          ) : (
            <h4 className="font-medium text-po-hi">{t('profile.scripts.fullSource', 'Full source')}</h4>
          )}
          <CodeEditor
            controllerRef={sourceController}
            value={source.code}
            path={`${source.name}.ts`}
            readOnly
            className="max-h-96 min-h-24 overflow-auto rounded-md border border-po-border"
          />
          <p className="text-po-dim">
            {replacement
              ? t(
                  'profile.scripts.replacesThePermanentVersionForNewSessionsBothReviewedVersionsMustBeUnchanged',
                  'Replaces the permanent version for new sessions. Both reviewed versions must be unchanged.',
                )
              : pending
                ? t(
                    'profile.scripts.promoteMakesThisVersionAvailableToNewSessionsDiscardDeletesOnlyThisPendingCopy',
                    'Promote makes this version available to new sessions. Discard deletes only this pending copy.',
                  )
                : t(
                    'profile.scripts.removeStopsNewSessionsFromImportingThisPermanentScript',
                    'Remove stops new sessions from importing this permanent script.',
                  )}
          </p>
          <div className="flex flex-wrap gap-2" aria-busy={Boolean(busy)}>
            {pending ? (
              <Button variant="primary" disabled={blocked} onClick={() => review && onAction?.('promote', review)}>
                {busy === 'promote'
                  ? t('profile.scripts.promoting', 'Promoting…')
                  : replacement
                    ? t('profile.scripts.replacePermanentScript', 'Replace permanent script')
                    : t('profile.scripts.promote', 'Promote')}
              </Button>
            ) : null}
            <Button
              variant="outline"
              className="text-po-red"
              disabled={blocked}
              onClick={() => review && onAction?.(pending ? 'discard' : 'remove', review)}
            >
              {busy === 'discard'
                ? t('profile.scripts.discarding', 'Discarding…')
                : busy === 'remove'
                  ? t('profile.scripts.removing', 'Removing…')
                  : pending
                    ? t('profile.scripts.discard', 'Discard')
                    : t('profile.scripts.remove', 'Remove')}
            </Button>
            {onClose ? (
              <Button variant="ghost" disabled={Boolean(busy)} onClick={onClose}>
                {t('profile.scripts.closeSource', 'Close source')}
              </Button>
            ) : null}
          </div>
        </Panel>
      ) : null}
      {sourceLoading ? (
        <LoadingState label={t('profile.scripts.loadingFullSource', 'Loading full source')} size="compact" />
      ) : null}
      {sourceError ? (
        <EmptyState
          icon={<FileIcon />}
          tone="error"
          title={t('profile.scripts.couldNotLoadSource', 'Could not load source')}
          description={t('profile.scripts.noActionWasApplied', 'No action was applied.')}
          secondaryAction={
            onRetrySource ? { label: t('profile.scripts.tryAgain', 'Try again'), onAction: onRetrySource } : undefined
          }
        />
      ) : null}
      {scripts && scripts.permanent.length + scripts.pending.length === 0 ? (
        <EmptyState
          icon={<FileIcon />}
          title={t('profile.scripts.noScriptsSavedYet', 'No scripts saved yet')}
          description={t(
            'profile.scripts.scriptsASessionSavesWillAppearHereForYouToReviewNothingIsSharedUntilYouPromoteIt',
            'Scripts a session saves will appear here for you to review. Nothing is shared until you promote it.',
          )}
        />
      ) : scripts ? (
        scriptGroups(scripts, t).map((group) => (
          <section key={group.title} className="flex min-w-0 flex-col gap-2">
            <h3 className="break-all font-medium text-po-hi">
              {group.title} <span className="text-po-dim">({group.scripts.length})</span>
            </h3>
            <p className="text-po-dim">{group.description}</p>
            <Panel className="divide-y divide-po-border-soft overflow-hidden">
              {group.scripts.length ? (
                group.scripts.map((script) => (
                  <button
                    key={`${script.session ?? 'permanent'}:${script.name}`}
                    type="button"
                    disabled={Boolean(busy)}
                    onClick={() => onOpen?.(script)}
                    className="flex w-full items-center justify-between gap-3 p-4 text-left hover:bg-po-deep focus-visible:outline focus-visible:outline-po-green"
                  >
                    <span className="break-all font-mono">{script.name}</span>
                    <span className="shrink-0 text-po-dim">{t('profile.scripts.viewSource', 'View source')}</span>
                  </button>
                ))
              ) : (
                <p className="p-4 text-po-dim">
                  {t('profile.scripts.noPermanentScriptsYet', 'No permanent scripts yet.')}
                </p>
              )}
            </Panel>
          </section>
        ))
      ) : null}
    </div>
  );
}
