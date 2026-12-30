import type { ReviewFindingView, ReviewView } from '@agimon-ai/po-core/web';
import { useT } from '@agimon-ai/po-core/web';
import { Button, Checkbox, ChevronDownIcon, ChevronRightIcon } from '@agimon-ai/po-web-components';
import { useState } from 'react';

import { findingLocation, suggestionRows, type SuggestionRow } from '../../_lib/reviewModel';
import type { ReviewAction, ReviewActionOutcome } from '../../_lib/reviewStore';
import type { ReviewAccess } from './ReviewTab';

type Translate = ReturnType<typeof useT>;
type Act = (action: ReviewAction, body: Record<string, unknown>) => Promise<ReviewActionOutcome>;

function SuggestionEvidence({ finding, t }: { finding: ReviewFindingView; t: Translate }) {
  const evidence = finding.evidence;
  if (!evidence)
    return (
      <p className="text-sm text-po-dim">
        {t('review.tab.noEvidence', 'The reviewer did not attach code for this one.')}
      </p>
    );
  if (evidence.kind === 'code')
    return evidence.excerpt ? (
      <pre
        className="overflow-x-auto rounded-md bg-po-deep px-3 py-2 font-mono text-xs text-po-text"
        data-testid="review-suggestion-code"
      >
        {evidence.excerpt}
      </pre>
    ) : null;
  if (evidence.kind === 'score')
    return (
      <ul className="flex flex-col gap-1 text-sm">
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

function SuggestionItem({
  row,
  access,
  picked,
  onPick,
  initiallyOpen,
  act,
  t,
}: {
  row: SuggestionRow;
  access: ReviewAccess;
  picked: boolean;
  onPick: (value: boolean) => void;
  initiallyOpen: boolean;
  act: Act;
  t: Translate;
}) {
  const { reviewer, finding } = row;
  const [open, setOpen] = useState(initiallyOpen);
  const [pending, setPending] = useState<string | undefined>();
  const [receipt, setReceipt] = useState<string | undefined>();
  const [error, setError] = useState<string | undefined>();
  const detailId = 'review-suggestion-' + reviewer.reviewerId + '-' + finding.fingerprint;
  const where = findingLocation(finding);
  const run = async (name: string, action: ReviewAction, body: Record<string, unknown>, done: string) => {
    setPending(name);
    setError(undefined);
    setReceipt(undefined);
    const outcome = await act(action, body);
    setPending(undefined);
    if (outcome.ok) setReceipt(done);
    else setError(outcome.error ?? t('review.tab.failed', 'That did not work. Try again.'));
  };
  const target = { reviewerId: reviewer.reviewerId, fingerprints: [finding.fingerprint] };
  return (
    <li className="flex flex-col" data-testid="review-suggestion">
      <div className="flex items-start gap-3 py-1.5">
        <Checkbox
          className="mt-0.5"
          aria-label={finding.title}
          disabled={access !== 'interactive'}
          checked={picked}
          onCheckedChange={(value) => onPick(value === true)}
        />
        <button
          type="button"
          className="flex min-w-0 flex-1 items-start gap-2 rounded-sm text-left focus-visible:ring-2 focus-visible:ring-po-green focus-visible:outline-none"
          aria-expanded={open}
          aria-controls={detailId}
          data-testid="review-suggestion-toggle"
          onClick={() => setOpen((value) => !value)}
        >
          {open ? (
            <ChevronDownIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-po-dim" />
          ) : (
            <ChevronRightIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-po-dim" />
          )}
          <span className={open ? 'min-w-0 flex-1 text-po-hi' : 'min-w-0 flex-1 truncate text-po-text'}>
            {finding.title}
          </span>
          {finding.ruleRef ? (
            <span className="hidden shrink-0 font-mono text-xs text-po-dim sm:inline">{finding.ruleRef.id}</span>
          ) : null}
          <span className="shrink-0 text-xs text-po-dim">{reviewer.label}</span>
        </button>
      </div>
      {open ? (
        <div
          id={detailId}
          className="mb-2 ml-7 flex flex-col gap-3 border-l border-po-border-soft py-1 pl-4"
          data-testid="review-suggestion-detail"
        >
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
            {where ? (
              <>
                <dt className="text-po-dim">{t('review.tab.where', 'Where')}</dt>
                <dd className="min-w-0 truncate font-mono text-po-text">{where}</dd>
              </>
            ) : null}
            {finding.ruleRef ? (
              <>
                <dt className="text-po-dim">{t('review.tab.rule', 'Rule')}</dt>
                <dd className="min-w-0 truncate font-mono text-po-text">{finding.ruleRef.id}</dd>
              </>
            ) : null}
            <dt className="text-po-dim">{t('review.tab.reviewer', 'Reviewer')}</dt>
            <dd className="text-po-text">{reviewer.label}</dd>
          </dl>
          <SuggestionEvidence finding={finding} t={t} />
          {access === 'interactive' ? (
            <div className="flex flex-col gap-2">
              <p className="text-xs font-semibold text-po-hi">{t('review.tab.whatYouCanDo', 'What you can do')}</p>
              <ul className="flex flex-col gap-2 text-sm">
                <li className="flex flex-col gap-1 sm:flex-row sm:items-center sm:gap-3">
                  <Button
                    variant="outline"
                    size="sm"
                    className="self-start"
                    disabled={pending !== undefined}
                    onClick={() =>
                      void run(
                        'fix',
                        'request',
                        { kind: 'fix-suggestions', ...target },
                        t('review.tab.fixSent', 'Sent to Po. The reviewer checks the change again.'),
                      )
                    }
                  >
                    {pending === 'fix'
                      ? t('review.tab.sending', 'Sending…')
                      : t('review.tab.fixThis', 'Ask Po to fix this')}
                  </Button>
                  <span className="text-po-dim">
                    {t('review.tab.fixThisHelp', 'Po changes the code, then the reviewer checks it again.')}
                  </span>
                </li>
                <li className="flex flex-col gap-1 sm:flex-row sm:items-center sm:gap-3">
                  <Button
                    variant="ghost"
                    size="sm"
                    className="self-start"
                    disabled={pending !== undefined}
                    onClick={() =>
                      void run('accept', 'accept', target, t('review.tab.acceptedSent', 'Accepted for this session.'))
                    }
                  >
                    {t('review.tab.accept', 'Accept for this session')}
                  </Button>
                  <span className="text-po-dim">
                    {t(
                      'review.tab.acceptHelp',
                      'Keep the code as it is. Po stops suggesting this until the session ends.',
                    )}
                  </span>
                </li>
                {finding.ruleRef ? (
                  <li className="flex flex-col gap-1 sm:flex-row sm:items-center sm:gap-3">
                    <Button
                      variant="ghost"
                      size="sm"
                      className="self-start"
                      disabled={pending !== undefined}
                      onClick={() =>
                        void run(
                          'rule',
                          'request',
                          { kind: 'change-rule', ...target, ruleId: finding.ruleRef?.id },
                          t('review.tab.ruleSent', 'Sent to Po. It proposes a rule change for you to approve.'),
                        )
                      }
                    >
                      {t('review.tab.changeRule', 'Change the rule')}
                    </Button>
                    <span className="text-po-dim">
                      {t(
                        'review.tab.changeRuleHelp',
                        'The rule is wrong here. Po proposes a rule change instead of changing the code.',
                      )}
                    </span>
                  </li>
                ) : null}
              </ul>
            </div>
          ) : (
            <p className="text-xs text-po-dim">
              {t(
                'review.tab.inspectOnly',
                'You can inspect this here. Actions open when the session is live and yours to change.',
              )}
            </p>
          )}
          {receipt ? (
            <p className="text-sm text-po-green" role="status">
              {receipt}
            </p>
          ) : null}
          {error ? (
            <p className="text-sm text-po-red" role="alert">
              {error}
            </p>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

/** Optional suggestions: each row opens to show the code, the reviewer's reason and what the person can do. */
export function ReviewSuggestions({
  view,
  filter,
  access,
  focusId,
  act,
  t,
}: {
  view: ReviewView;
  filter: string;
  access: ReviewAccess;
  focusId?: string;
  act: Act;
  t: Translate;
}) {
  const rows = suggestionRows(view, filter);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState<string | undefined>();
  if (rows.length === 0) return null;
  const pickedRows = rows.filter((row) => picked.has(row.key));
  const byReviewer = new Map<string, string[]>();
  for (const row of pickedRows)
    byReviewer.set(row.reviewer.reviewerId, [
      ...(byReviewer.get(row.reviewer.reviewerId) ?? []),
      row.finding.fingerprint,
    ]);
  return (
    <section className="flex flex-col gap-2" data-testid="review-suggestions">
      <div className="flex items-center gap-2">
        <h3 className="text-sm font-semibold text-po-hi">
          {t('review.tab.suggestions', 'Optional suggestions')}{' '}
          <span className="font-normal text-po-dim">{rows.length}</span>
        </h3>
        <span className="flex-1" />
        {access === 'interactive' ? (
          <Button
            variant="outline"
            size="sm"
            disabled={pickedRows.length === 0}
            onClick={async () => {
              setError(undefined);
              for (const [reviewerId, fingerprints] of byReviewer) {
                const outcome = await act('request', { kind: 'fix-suggestions', reviewerId, fingerprints });
                if (!outcome.ok) setError(outcome.error);
              }
              setPicked(new Set());
            }}
          >
            {t('review.tab.askFix', 'Ask Po to fix {count}', { count: String(pickedRows.length) })}
          </Button>
        ) : null}
      </div>
      <p className="text-sm text-po-dim">
        {t(
          'review.tab.suggestionsIntro',
          'None of these block your work. Open one to see the code and why the reviewer flagged it, then ask Po to fix it or keep it as it is.',
        )}
      </p>
      {error ? (
        <p className="text-sm text-po-red" role="alert">
          {error}
        </p>
      ) : null}
      <ul className="flex flex-col divide-y divide-po-border-soft text-sm">
        {rows.map((row) => (
          <SuggestionItem
            key={row.key}
            row={row}
            access={access}
            picked={picked.has(row.key)}
            onPick={(value) =>
              setPicked((current) => {
                const next = new Set(current);
                if (value) next.add(row.key);
                else next.delete(row.key);
                return next;
              })
            }
            initiallyOpen={focusId === row.finding.fingerprint}
            act={act}
            t={t}
          />
        ))}
      </ul>
    </section>
  );
}
