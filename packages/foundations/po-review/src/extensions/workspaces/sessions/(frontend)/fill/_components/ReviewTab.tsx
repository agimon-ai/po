import type { ReviewEscalation, ReviewFindingView, ReviewView, WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { useT } from '@agimon-ai/po-core/web';
import {
  Badge,
  Button,
  CheckIcon,
  EmptyState,
  ShieldIcon,
  Skeleton,
  Spinner,
  Tabs,
  TabsList,
  TabsTrigger,
  Textarea,
} from '@agimon-ai/po-web-components';
import { useEffect, useRef, useState } from 'react';

import { reviewDetailSlot } from '../../_lib/reviewDetail';
import { needsYou, reviewerLabel } from '../../_lib/reviewModel';
import { runReviewAction, type ReviewAction, type ReviewActionOutcome } from '../../_lib/reviewStore';
import { useReviewView } from '../../_lib/useReviewView';
import { ReviewSuggestions } from './ReviewSuggestions';

type Translate = ReturnType<typeof useT>;
type Act = (action: ReviewAction, body: Record<string, unknown>) => Promise<ReviewActionOutcome>;

/** How the person may act here; decided by the host's live status, never guessed from canInteract alone. */
export type ReviewAccess = 'interactive' | 'read-only' | 'dormant' | 'offline';

export function reviewAccess(props: Pick<WebPluginSlotProps, 'ownerLiveStatus' | 'canInteract'>): ReviewAccess {
  const status = props.ownerLiveStatus;
  if (status?.authorization === 'read-only') return 'read-only';
  if (status && status.connection !== 'connected') return 'offline';
  // The host sets canInteract to false for every dormant session it can otherwise write to.
  if (status?.authorization === 'interactive' && props.canInteract === false) return 'dormant';
  return 'interactive';
}

function evidenceOf(item: ReviewEscalation): ReviewFindingView['evidence'] {
  return item.findings?.find((finding) => finding.evidence)?.evidence;
}

function Evidence({ item, t }: { item: ReviewEscalation; t: Translate }) {
  const evidence = evidenceOf(item);
  if (!evidence) return null;
  if (evidence.kind === 'code')
    return (
      <pre className="overflow-x-auto rounded-md bg-po-deep px-3 py-2 font-mono text-xs text-po-text">
        {evidence.path +
          (evidence.line ? ':' + String(evidence.line) : '') +
          (evidence.excerpt ? '\n  ' + evidence.excerpt : '')}
      </pre>
    );
  if (evidence.kind === 'score')
    return (
      <ul className="flex flex-col gap-1 text-sm">
        {evidence.score !== undefined ? (
          <li className="text-po-dim">{t('review.tab.score', 'Score {score}', { score: String(evidence.score) })}</li>
        ) : null}
        {evidence.criteria.map((criterion) => (
          <li key={criterion.label} className={criterion.met ? 'text-po-text' : 'text-po-hi'}>
            {criterion.met ? '✓ ' : '○ '}
            {criterion.label}
          </li>
        ))}
      </ul>
    );
  return <p className="text-sm text-po-dim">{t('review.tab.capture', 'Capture {id}', { id: evidence.reviewId })}</p>;
}

function Rounds({ rounds, t }: { rounds: readonly number[]; t: Translate }) {
  if (rounds.length === 0) return null;
  return (
    <ol className="flex flex-wrap items-center gap-2" aria-label={t('review.tab.rounds', 'Rounds')}>
      {rounds.map((round) => (
        <li key={round}>
          <Badge tone="neutral">{t('review.tab.round', 'Round {round}', { round: String(round) })}</Badge>
        </li>
      ))}
    </ol>
  );
}

function NeedsYouItem({
  item,
  view,
  access,
  focused,
  act,
  t,
  props,
}: {
  item: ReviewEscalation;
  view: ReviewView;
  access: ReviewAccess;
  focused: boolean;
  act: Act;
  t: Translate;
  props: WebPluginSlotProps;
}) {
  const [mode, setMode] = useState<'idle' | 'guidance' | 'confirm-accept'>('idle');
  const [text, setText] = useState('');
  const [pending, setPending] = useState<string | undefined>();
  const [error, setError] = useState<string | undefined>();
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    if (focused) ref.current?.scrollIntoView({ block: 'nearest' });
  }, [focused]);
  const runaway = item.kind === 'runaway';
  const blocking = item.findings?.some((finding) => finding.severity === 'blocking') ?? true;
  const canAct = access === 'interactive';
  const run = async (name: string, action: ReviewAction, body: Record<string, unknown>) => {
    setPending(name);
    setError(undefined);
    const outcome = await act(action, body);
    setPending(undefined);
    if (outcome.ok) {
      setMode('idle');
      if (action === 'guidance' && item.guidance?.status !== 'failed') setText('');
    } else if (outcome.status === 404 || outcome.status === 409) {
      setError(
        t('review.tab.stale', 'This item changed. It now shows the latest state.') +
          (outcome.error ? ' ' + outcome.error : ''),
      );
    } else setError(outcome.error ?? t('review.tab.failed', 'That did not work. Try again.'));
  };
  const status = item.guidance?.status;
  return (
    <article
      ref={ref}
      data-testid="review-needs-you-item"
      data-focused={focused || undefined}
      className="flex flex-col gap-3 rounded-lg border border-po-edge-magenta bg-po-tint-magenta px-4 py-4"
    >
      <div className="flex items-center gap-3">
        <span className="text-sm font-medium text-po-hi">
          {runaway ? t('review.tab.allReviewers', 'All reviewers') : reviewerLabel(view, item.reviewerId)}
        </span>
        <span className="flex-1" />
      </div>
      <div className="flex flex-col gap-1">
        <p className="font-medium text-po-hi">
          {runaway ? t('review.card.runawayTitle', 'Po kept finding new problems') : (item.title ?? item.why)}
        </p>
        <p className="text-sm text-po-dim">{item.why}</p>
      </div>
      <Rounds rounds={item.rounds} t={t} />
      <Evidence item={item} t={t} />
      {status === 'queued' ? (
        <p className="flex items-center gap-2 text-sm text-po-dim" role="status">
          <Spinner className="size-3.5 motion-reduce:animate-none" />
          {t('review.tab.queued', 'Queued for Po. Po reads it after the current turn.')}
        </p>
      ) : null}
      {status === 'failed' ? (
        <p className="text-sm text-po-red" role="alert">
          {t('review.tab.guidanceFailed', 'Po did not get your guidance: {error}', {
            error: item.guidance?.error ?? '',
          })}
        </p>
      ) : null}
      {error ? (
        <p className="text-sm text-po-red" role="alert">
          {error}
        </p>
      ) : null}
      {access === 'read-only' ? (
        <p className="text-sm text-po-dim">
          {t('review.tab.readOnly', 'You can view this session but not act on it.')}
        </p>
      ) : null}
      {access === 'dormant' ? (
        <p className="text-sm text-po-dim">
          {t(
            'review.tab.dormant',
            'This session is asleep. Wake it from the conversation, then give Po guidance here.',
          )}
        </p>
      ) : null}
      {access === 'offline' ? (
        <p className="text-sm text-po-dim">
          {t('review.tab.offlineItem', 'Actions wait until the session is back online.')}
        </p>
      ) : null}
      {mode === 'guidance' && canAct ? (
        <form
          className="flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void run('guidance', 'guidance', { escalationId: item.id, text });
          }}
        >
          <Textarea
            aria-label={t('review.tab.guidanceLabel', 'Guidance for Po')}
            value={text}
            onChange={(event) => setText(event.target.value)}
            placeholder={t('review.tab.guidancePlaceholder', 'Tell Po how to handle this')}
          />
          <div className="flex flex-wrap gap-2">
            <Button type="submit" variant="primary" size="sm" disabled={!text.trim() || pending !== undefined}>
              {pending === 'guidance' ? t('review.tab.sending', 'Sending…') : t('review.tab.send', 'Send to Po')}
            </Button>
            <Button type="button" variant="ghost" size="sm" onClick={() => setMode('idle')}>
              {t('review.tab.cancel', 'Cancel')}
            </Button>
          </div>
        </form>
      ) : null}
      {mode === 'confirm-accept' && canAct ? (
        <div className="flex flex-col gap-2" role="group">
          <p className="text-sm text-po-text">
            {t('review.tab.confirmAccept', 'This finding blocks the review. Accept it for this session anyway?')}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={pending !== undefined}
              onClick={() =>
                void run('accept', 'accept', {
                  reviewerId: item.reviewerId,
                  fingerprints: item.fingerprints,
                  confirm: true,
                })
              }
            >
              {t('review.tab.confirmAcceptYes', 'Accept for this session')}
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setMode('idle')}>
              {t('review.tab.cancel', 'Cancel')}
            </Button>
          </div>
        </div>
      ) : null}
      {mode === 'idle' && canAct && status !== 'queued' ? (
        <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
          <Button variant="primary" size="sm" onClick={() => setMode('guidance')}>
            {status === 'failed'
              ? t('review.tab.retry', 'Retry guidance')
              : t('review.tab.guidance', 'Give Po guidance')}
          </Button>
          {runaway ? (
            <Button
              variant="outline"
              size="sm"
              disabled={pending !== undefined}
              onClick={() => void run('continue', 'request', { kind: 'continue', escalationId: item.id })}
            >
              {t('review.tab.continue', 'Let Po continue')}
            </Button>
          ) : (
            <>
              <Button
                variant="outline"
                size="sm"
                disabled={pending !== undefined}
                onClick={() =>
                  blocking
                    ? setMode('confirm-accept')
                    : void run('accept', 'accept', { reviewerId: item.reviewerId, fingerprints: item.fingerprints })
                }
              >
                {t('review.tab.accept', 'Accept for this session')}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                disabled={pending !== undefined}
                onClick={() =>
                  void run('change-rule', 'request', {
                    kind: 'change-rule',
                    reviewerId: item.reviewerId,
                    fingerprints: item.fingerprints,
                    escalationId: item.id,
                    ...(item.findings?.[0]?.ruleRef ? { ruleId: item.findings[0].ruleRef.id } : {}),
                  })
                }
              >
                {t('review.tab.changeRule', 'Change the rule')}
              </Button>
              {props.openSettings ? (
                <Button variant="ghost" size="sm" onClick={() => props.openSettings?.('reviews')}>
                  {t('review.tab.reviewSettings', 'Reviews settings')}
                </Button>
              ) : null}
            </>
          )}
        </div>
      ) : null}
      {!runaway && item.reviewerId ? <ReviewerDetail item={item} props={props} /> : null}
    </article>
  );
}

function ReviewerDetail({ item, props }: { item: ReviewEscalation; props: WebPluginSlotProps }) {
  if (!props.sessionId || typeof props.slotData !== 'function') return null;
  const fill = props.slotData(reviewDetailSlot).find((entry) => entry.data.reviewerId === item.reviewerId);
  if (!fill) return null;
  const Detail = fill.data.component;
  return <Detail sessionId={props.sessionId} escalationId={item.id} fingerprints={item.fingerprints} />;
}

function GoalWaits({
  item,
  view,
  props,
  t,
}: {
  item: ReviewEscalation;
  view: ReviewView;
  props: WebPluginSlotProps;
  t: Translate;
}) {
  return (
    <article
      className="flex flex-col gap-2 rounded-lg border border-po-border-soft px-4 py-3"
      data-testid="review-goal-waits"
    >
      <p className="text-sm text-po-hi">{reviewerLabel(view, item.reviewerId) + ': ' + (item.title ?? item.why)}</p>
      <Rounds rounds={item.rounds} t={t} />
      <Evidence item={item} t={t} />
      {props.sessionId && props.openSession && props.supportsSessionDockFace ? (
        <div>
          <Button
            variant="outline"
            size="sm"
            onClick={() => props.openSession?.(props.sessionId!, { dockFace: 'approval' })}
          >
            {t('review.tab.decideInApproval', 'Decide in Approval')}
          </Button>
        </div>
      ) : (
        <p className="text-sm text-po-dim">{t('review.card.goalWaits', 'Goal waits in Approval')}</p>
      )}
    </article>
  );
}

/** The Review tab body for a given view; exported so stories render every state without a session. */
export function ReviewTabView({
  view,
  access,
  focusId,
  act,
  props,
}: {
  view: ReviewView | undefined;
  access: ReviewAccess;
  focusId?: string;
  act: Act;
  props: WebPluginSlotProps;
}) {
  const t = useT();
  const [filter, setFilter] = useState('all');
  if (!view) {
    return (
      <div
        className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-6 py-6"
        data-testid="review-tab-loading"
        aria-busy="true"
      >
        <Skeleton className="h-6 w-40" />
        <Skeleton className="h-24 w-full" />
        <Skeleton className="h-16 w-full" />
      </div>
    );
  }
  const inFilter = (item: ReviewEscalation) =>
    filter === 'all' || item.reviewerId === filter || item.kind === 'runaway';
  const asks = needsYou(view).filter(inFilter);
  const waits = view.escalations.filter((item) => item.externalDecision).filter(inFilter);
  const handled = view.reviewers.filter((reviewer) => filter === 'all' || reviewer.reviewerId === filter);
  const accepted = view.accepted.filter((item) => filter === 'all' || item.reviewerId === filter);
  return (
    <div
      className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-6 py-6 font-sans text-po-text"
      data-testid="review-tab"
    >
      <header className="flex items-start gap-3">
        <ShieldIcon aria-hidden className="mt-0.5 size-5 text-po-dim" />
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <h2 className="text-lg font-semibold text-po-hi">{t('review.tab.title', 'Review')}</h2>
          <p className="text-sm text-po-dim">
            {t(
              'review.tab.intro',
              'Reviewers check each change and Po fixes what they find. You hear from them only when the same problem keeps coming back.',
            )}
          </p>
        </div>
        {props.openSettings ? (
          <Button variant="ghost" size="sm" onClick={() => props.openSettings?.('reviews')}>
            {t('review.tab.settings', 'Settings')}
          </Button>
        ) : null}
      </header>
      {access === 'offline' ? (
        <p className="rounded-md border border-po-border-soft px-3 py-2 text-sm text-po-dim" role="status">
          {t('review.tab.offline', 'Offline. This is the last view Po sent and may be out of date.')}
        </p>
      ) : null}
      {view.reviewers.length > 1 ? (
        <Tabs value={filter} onValueChange={setFilter}>
          <TabsList>
            <TabsTrigger value="all">{t('review.tab.all', 'All')}</TabsTrigger>
            {view.reviewers.map((reviewer) => (
              <TabsTrigger key={reviewer.reviewerId} value={reviewer.reviewerId}>
                {reviewer.label}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      ) : null}
      {asks.length > 0 || waits.length > 0 ? (
        <section className="flex flex-col gap-3">
          <h3 className="text-sm font-semibold text-po-hi">
            {t('review.tab.needsYou', 'Needs you')}{' '}
            <span className="font-normal text-po-dim">{asks.length + waits.length}</span>
          </h3>
          {asks.map((item) => (
            <NeedsYouItem
              key={item.id}
              item={item}
              view={view}
              access={access}
              focused={item.id === focusId}
              act={act}
              t={t}
              props={props}
            />
          ))}
          {waits.map((item) => (
            <GoalWaits key={item.id} item={item} view={view} props={props} t={t} />
          ))}
        </section>
      ) : (
        <EmptyState
          icon={<ShieldIcon />}
          title={t('review.tab.emptyTitle', 'Nothing needs you')}
          description={t(
            'review.tab.emptyDescription',
            'Reviewers check every change on their own. You hear from them only if Po cannot fix something after a few rounds.',
          )}
        />
      )}
      {view.resumedAt !== undefined ? (
        <p className="flex items-center gap-2 text-sm text-po-green" role="status">
          <CheckIcon className="size-3.5" />
          {t('review.tab.resumed', 'Resumed after your guidance')}
        </p>
      ) : null}
      {handled.length > 0 ? (
        <section className="flex flex-col gap-2">
          <h3 className="text-sm font-semibold text-po-hi">{t('review.tab.handled', 'Handled by Po')}</h3>
          <ul className="flex flex-col divide-y divide-po-border-soft rounded-lg border border-po-border-soft">
            {handled.map((reviewer) => (
              <li
                key={reviewer.reviewerId}
                className="flex flex-col gap-1 px-4 py-2.5 text-sm sm:flex-row sm:items-center sm:gap-3"
              >
                <span className="w-32 shrink-0 font-medium text-po-hi">{reviewer.label}</span>
                <span className="flex flex-1 items-center gap-2 text-po-text">
                  {reviewer.state === 'checking' || reviewer.state === 'fixing' ? (
                    <Spinner className="size-3.5 text-po-green motion-reduce:animate-none" />
                  ) : (
                    <CheckIcon className="size-3.5 text-po-green" />
                  )}
                  {reviewer.handled?.outcome ?? reviewer.summary}
                </span>
                {reviewer.handled?.effort ? (
                  <span className="text-xs text-po-dim">{reviewer.handled.effort}</span>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <ReviewSuggestions
        view={view}
        filter={filter}
        access={access}
        {...(focusId ? { focusId } : {})}
        act={act}
        t={t}
      />
      <footer className="flex flex-col gap-2 border-t border-po-border-soft pt-3 text-xs text-po-dim">
        <span>
          {t(
            'review.tab.totals',
            'This session: {handled} handled by Po · {suggestions} optional · {needsYou} need you',
            {
              handled: String(view.totals.handled),
              suggestions: String(view.totals.suggestions),
              needsYou: String(view.totals.needsYou),
            },
          )}
        </span>
        {accepted.length > 0 ? (
          <ul className="flex flex-col gap-1">
            {accepted.map((item) => (
              <li key={item.reviewerId + item.fingerprint} className="flex items-center gap-2">
                <span className="min-w-0 flex-1 truncate">
                  {t('review.tab.acceptedItem', 'Accepted for this session: {title}', { title: item.title })}
                </span>
                {access === 'interactive' ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() =>
                      void act('undoAccept', { reviewerId: item.reviewerId, fingerprints: [item.fingerprint] })
                    }
                  >
                    {t('review.tab.undo', 'Undo')}
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        ) : null}
      </footer>
    </div>
  );
}

/** The live tab panel: reads the session's view and runs actions against its Review API. */
export function ReviewTabPanel(props: WebPluginSlotProps & { focusId?: string }) {
  const view = useReviewView(props.sessionId);
  const sessionId = props.sessionId;
  const act: Act = (action, body) =>
    sessionId ? runReviewAction(sessionId, action, body) : Promise.resolve({ ok: false, status: 0 });
  return <ReviewTabView view={view} access={reviewAccess(props)} focusId={props.focusId} act={act} props={props} />;
}
