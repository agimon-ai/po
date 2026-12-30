import type { ReviewerState, ReviewView, WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { useT } from '@agimon-ai/po-core/web';
import { EmptyState, Spinner } from '@agimon-ai/po-web-components';
import { useEffect, useRef, useState } from 'react';

import { cardState, fixingRound, needsYou, reviewerLabel, suggestionCount } from '../../_lib/reviewModel';
import { useReviewView } from '../../_lib/useReviewView';

const DOT: Record<ReviewerState, string> = {
  clean: 'bg-po-green',
  checking: 'bg-po-dim',
  fixing: 'bg-po-green',
  'needs-you': 'bg-po-magenta',
  off: 'bg-po-border',
};

type Translate = ReturnType<typeof useT>;

const STATE_LABEL: Record<ReviewerState, [string, string]> = {
  clean: ['review.card.reviewer.clean', 'clean'],
  checking: ['review.card.reviewer.checking', 'checking'],
  fixing: ['review.card.reviewer.fixing', 'fixing'],
  'needs-you': ['review.card.reviewer.needsYou', 'needs you'],
  off: ['review.card.reviewer.off', 'off'],
};

/** One dot per registered reviewer. New reviewers add a dot, never a new section. */
export function ReviewerStrip({ view, t }: { view: ReviewView; t: Translate }) {
  if (view.reviewers.length === 0) return null;
  return (
    <ul className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-po-dim" data-testid="review-reviewer-strip">
      {view.reviewers.map((reviewer) => {
        const [key, fallback] = STATE_LABEL[reviewer.state];
        return (
          <li
            key={reviewer.reviewerId}
            className="flex items-center gap-1.5"
            aria-label={reviewer.label + ': ' + t(key, fallback)}
          >
            <span aria-hidden="true" className={'size-1.5 rounded-full ' + DOT[reviewer.state]} />
            {reviewer.label}
          </li>
        );
      })}
    </ul>
  );
}

/** Announces only moves into or out of "needs you"; the inset itself is not a live region. */
function NeedsYouAnnouncer({ active, t }: { active: boolean; t: Translate }) {
  const previous = useRef(active);
  const [message, setMessage] = useState('');
  useEffect(() => {
    if (previous.current === active) return;
    previous.current = active;
    setMessage(
      active
        ? t('review.card.announce.needsYou', 'Review needs you')
        : t('review.card.announce.clear', 'Review is back on its own'),
    );
  }, [active, t]);
  return (
    <span className="sr-only" aria-live="polite">
      {message}
    </span>
  );
}

/** The card body for a given view; the dock draws the frame, heading, key hint and chevron. */
export function ReviewActivityBodyView({ view, t }: { view: ReviewView | undefined; t: Translate }) {
  const state = cardState(view);
  if (!view) {
    return <p className="text-sm text-po-dim">{t('review.card.waiting', 'Waiting for the first review')}</p>;
  }
  const strip = <ReviewerStrip view={view} t={t} />;
  const announcer = <NeedsYouAnnouncer active={state === 'needs-you'} t={t} />;
  if (state === 'needs-you') {
    const [first] = needsYou(view);
    const runaway = first?.kind === 'runaway';
    const title = runaway
      ? t('review.card.runawayTitle', 'Po kept finding new problems')
      : t('review.card.repeatTitle', '{reviewer} review failed {rounds} rounds', {
          reviewer: reviewerLabel(view, first?.reviewerId),
          rounds: String(first?.rounds.length ?? 0),
        });
    const reason = runaway
      ? t('review.card.runawayReason', 'Po stopped automatic fixes so it does not loop.')
      : (first?.title ?? first?.why ?? '');
    return (
      <div className="flex flex-col gap-3" data-testid="review-card-body" data-state={state}>
        {announcer}
        <div className="flex flex-col gap-1 rounded-md border border-po-edge-magenta bg-po-tint-magenta px-3 py-2">
          <p className="text-sm text-po-hi">{title}</p>
          {reason ? <p className="text-sm text-po-dim">{reason}</p> : null}
          <p className="text-sm text-po-magenta">{t('review.card.openToDecide', 'Open Review to decide')}</p>
        </div>
        {strip}
      </div>
    );
  }
  if (state === 'off') {
    return (
      <div className="flex flex-col gap-3" data-testid="review-card-body" data-state={state}>
        {announcer}
        <EmptyState
          size="inline"
          title={t('review.card.offTitle', 'No reviewer is on')}
          description={t('review.card.offDescription', 'Turn one on in Reviews settings')}
        />
      </div>
    );
  }
  const round = fixingRound(view);
  const suggestions = suggestionCount(view);
  const line =
    state === 'fixing' ? (
      <p className="flex items-center gap-2 text-sm text-po-text">
        <Spinner className="size-3.5 text-po-green motion-reduce:animate-none" />
        {t('review.card.fixing', 'Po is fixing what reviewers found')}
        {round ? (
          <span className="text-po-dim">
            {t('review.card.round', 'round {round} of {of}', { round: String(round.round), of: String(round.of) })}
          </span>
        ) : null}
      </p>
    ) : state === 'checking' ? (
      <p className="flex items-center gap-2 text-sm text-po-text">
        <Spinner className="size-3.5 text-po-dim motion-reduce:animate-none" />
        {t('review.card.checking', 'Checking your changes')}
      </p>
    ) : state === 'waits-in-approval' ? (
      <p className="text-sm text-po-text">{t('review.card.goalWaits', 'Goal waits in Approval')}</p>
    ) : (
      <p className="text-sm text-po-text">
        {t('review.card.allClear', 'All clear')}
        {suggestions > 0 ? (
          <span className="text-po-dim">
            {' · '}
            {suggestions === 1
              ? t('review.card.suggestion', '1 optional suggestion')
              : t('review.card.suggestions', '{count} optional suggestions', { count: String(suggestions) })}
          </span>
        ) : null}
      </p>
    );
  return (
    <div className="flex flex-col gap-3" data-testid="review-card-body" data-state={state}>
      {announcer}
      {line}
      {strip}
    </div>
  );
}

/** Activity dock body for the Review group. */
export function ReviewActivityBody({ sessionId }: WebPluginSlotProps) {
  const t = useT();
  const view = useReviewView(sessionId);
  return <ReviewActivityBodyView view={view} t={t} />;
}
