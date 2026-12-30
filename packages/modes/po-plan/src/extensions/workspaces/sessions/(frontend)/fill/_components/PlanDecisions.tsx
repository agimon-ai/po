import { useT } from '@agimon-ai/po-core/web';
import { Badge, Button, EmptyState, Input, LoadingState, Textarea } from '@agimon-ai/po-web-components';
import { useState } from 'react';

import type { PlanDecision, PlanDecisionsView } from '../../../../../../types/planDecisions';
import {
  isDraftComplete,
  madeOnEarlierRevision,
  supersededDecisions,
  type PlanDecisionDraft,
} from '../_lib/planDecisions';

/**
 * The decisions behind the plan: what the agent chose, why, and what it set
 * aside. A person corrects one by posting a new decision that supersedes it;
 * the old record stays readable as history. Presentational: the container
 * fetches, posts, and owns the draft.
 */
export interface PlanDecisionsProps {
  /** Undefined until the first read answers. */
  readonly view?: PlanDecisionsView;
  readonly loading?: boolean;
  readonly error?: string;
  readonly onRetry?: () => void;
  /** The open correction form, if any. */
  readonly draft?: PlanDecisionDraft;
  readonly submitting?: boolean;
  readonly submitError?: string;
  readonly onCorrect: (record: PlanDecision) => void;
  readonly onDraftChange: (draft: PlanDecisionDraft) => void;
  readonly onSubmit: () => void;
  readonly onCancel: () => void;
  readonly standalone?: boolean;
  readonly defaultOpen?: boolean;
  readonly defaultHistoryOpen?: boolean;
}

export function PlanDecisions({
  view,
  loading = false,
  error,
  onRetry,
  draft,
  submitting = false,
  submitError,
  onCorrect,
  onDraftChange,
  onSubmit,
  onCancel,
  standalone = false,
  defaultOpen = true,
  defaultHistoryOpen = false,
}: PlanDecisionsProps) {
  const t = useT();
  const [open, setOpen] = useState(defaultOpen);
  const [historyOpen, setHistoryOpen] = useState(defaultHistoryOpen);
  const history = view === undefined ? [] : supersededDecisions(view);

  return (
    <section
      data-testid="plan-decisions"
      className={
        standalone ? 'flex min-h-0 flex-1 flex-col pt-4' : 'flex max-h-1/2 shrink-0 flex-col border-b border-po-border'
      }
    >
      {!standalone && (
        <button
          type="button"
          data-testid="plan-decisions-toggle"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
          className="flex items-center gap-2 px-4 py-2 text-left text-sm font-semibold text-po-hi"
        >
          <span aria-hidden className="text-po-dim">
            {open ? '▾' : '▸'}
          </span>
          <span className="flex-1">{t('plan.decisions.title', 'Decisions')}</span>
          {view === undefined ? null : <span className="text-sm font-normal text-po-dim">{view.active.length}</span>}
        </button>
      )}

      {standalone || open ? (
        <div className="flex min-h-0 flex-col gap-3 overflow-y-auto px-4 pb-3">
          {view === undefined && error !== undefined ? (
            <EmptyState
              data-testid="plan-decisions-error"
              tone="error"
              size="inline"
              surface="plain"
              title={t('plan.decisions.couldNotRead', "Couldn't read the decisions")}
              description={error}
              {...(onRetry === undefined
                ? {}
                : { action: { label: t('plan.controls.retry', 'Retry'), loading, onAction: onRetry } })}
            />
          ) : view === undefined ? (
            loading ? (
              <LoadingState
                data-testid="plan-decisions-loading"
                size="inline"
                label={t('plan.decisions.loading', 'reading the decisions…')}
              />
            ) : null
          ) : view.active.length === 0 ? (
            <EmptyState
              data-testid="plan-decisions-empty"
              size="inline"
              surface="plain"
              title={t('plan.decisions.emptyTitle', 'No decisions recorded yet')}
              description={t(
                'plan.decisions.emptyDescription',
                'The agent records its decisions here as it plans. Each one can be corrected once it appears.',
              )}
            />
          ) : (
            <>
              {error === undefined ? null : <p className="text-sm text-po-red">{error}</p>}
              <ul className="flex flex-col gap-3">
                {view.active.map((record) =>
                  draft?.supersedesId === record.id ? (
                    <li key={record.id}>
                      <CorrectionForm
                        draft={draft}
                        submitting={submitting}
                        submitError={submitError}
                        onDraftChange={onDraftChange}
                        onSubmit={onSubmit}
                        onCancel={onCancel}
                      />
                    </li>
                  ) : (
                    <li key={record.id}>
                      <DecisionCard
                        record={record}
                        earlier={madeOnEarlierRevision(record, view.revision)}
                        {...(draft === undefined ? { onCorrect: () => onCorrect(record) } : {})}
                      />
                    </li>
                  ),
                )}
              </ul>
              {history.length === 0 ? null : (
                <div className="flex flex-col gap-2">
                  <Button
                    variant="ghost"
                    size="xs"
                    data-testid="plan-decisions-history-toggle"
                    aria-expanded={historyOpen}
                    onClick={() => setHistoryOpen((value) => !value)}
                    className="self-start"
                  >
                    {historyOpen
                      ? t('plan.decisions.hideHistory', 'hide history')
                      : t('plan.decisions.showHistory', 'show history ({{count}})', { count: history.length })}
                  </Button>
                  {historyOpen ? (
                    <ul data-testid="plan-decisions-history" className="flex flex-col gap-2 opacity-70">
                      {history.map((record) => (
                        <li key={record.id}>
                          <DecisionCard record={record} earlier={false} superseded />
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              )}
            </>
          )}
        </div>
      ) : null}
    </section>
  );
}

function DecisionCard({
  record,
  earlier,
  superseded = false,
  onCorrect,
}: {
  record: PlanDecision;
  earlier: boolean;
  superseded?: boolean;
  onCorrect?: () => void;
}) {
  const t = useT();
  return (
    <article
      data-testid={superseded ? 'plan-decision-superseded' : 'plan-decision'}
      className="flex flex-col gap-1.5 rounded border border-po-border bg-po-panel p-3"
    >
      <header className="flex flex-wrap items-center gap-2">
        <span
          className={superseded ? 'flex-1 text-sm text-po-dim line-through' : 'flex-1 text-sm font-semibold text-po-hi'}
        >
          {record.topic}
        </span>
        <Badge tone={record.author === 'person' ? 'magenta' : 'neutral'} data-testid="plan-decision-author">
          {record.author === 'person' ? t('plan.decisions.person', 'you') : t('plan.decisions.agent', 'agent')}
        </Badge>
      </header>
      <p className="text-sm text-po-text">{record.decision}</p>
      <p className="text-sm text-po-dim">{record.rationale}</p>
      {record.alternatives === undefined || record.alternatives.length === 0 ? null : (
        <div className="flex flex-col gap-0.5">
          <span className="text-2xs text-po-dim uppercase tracking-widest">
            {t('plan.decisions.alternatives', 'alternatives')}
          </span>
          <ul className="list-disc pl-4 text-sm text-po-dim">
            {record.alternatives.map((alternative) => (
              <li key={alternative}>{alternative}</li>
            ))}
          </ul>
        </div>
      )}
      {earlier || onCorrect !== undefined ? (
        <footer className="flex items-center gap-2">
          {earlier ? (
            <span data-testid="plan-decision-earlier" className="flex-1 text-sm text-po-yellow">
              {t('plan.decisions.earlierRevision', 'made on an earlier plan version')}
            </span>
          ) : (
            <span className="flex-1" />
          )}
          {onCorrect === undefined ? null : (
            <Button variant="outline" size="xs" data-testid="plan-decision-correct" onClick={onCorrect}>
              {t('plan.decisions.correct', 'Correct')}
            </Button>
          )}
        </footer>
      ) : null}
    </article>
  );
}

function CorrectionForm({
  draft,
  submitting,
  submitError,
  onDraftChange,
  onSubmit,
  onCancel,
}: {
  draft: PlanDecisionDraft;
  submitting: boolean;
  submitError?: string;
  onDraftChange: (draft: PlanDecisionDraft) => void;
  onSubmit: () => void;
  onCancel: () => void;
}) {
  const t = useT();
  return (
    <form
      data-testid="plan-decision-form"
      className="flex flex-col gap-2 rounded border border-po-border bg-po-panel p-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (isDraftComplete(draft) && !submitting) onSubmit();
      }}
    >
      <label className="flex flex-col gap-1 text-sm text-po-dim">
        {t('plan.decisions.topic', 'topic')}
        <Input
          data-testid="plan-decision-form-topic"
          value={draft.topic}
          onChange={(event) => onDraftChange({ ...draft, topic: event.target.value })}
        />
      </label>
      <label className="flex flex-col gap-1 text-sm text-po-dim">
        {t('plan.decisions.decision', 'decision')}
        <Textarea
          data-testid="plan-decision-form-decision"
          rows={2}
          value={draft.decision}
          onChange={(event) => onDraftChange({ ...draft, decision: event.target.value })}
        />
      </label>
      <label className="flex flex-col gap-1 text-sm text-po-dim">
        {t('plan.decisions.rationale', 'rationale')}
        <Textarea
          data-testid="plan-decision-form-rationale"
          rows={2}
          value={draft.rationale}
          onChange={(event) => onDraftChange({ ...draft, rationale: event.target.value })}
        />
      </label>
      {submitError === undefined ? null : <p className="text-sm text-po-red">{submitError}</p>}
      <div className="flex items-center gap-2">
        <Button
          type="submit"
          variant="primary"
          size="xs"
          data-testid="plan-decision-form-submit"
          loading={submitting}
          disabled={!isDraftComplete(draft) || submitting}
        >
          {t('plan.decisions.saveCorrection', 'Save correction')}
        </Button>
        <Button type="button" variant="ghost" size="xs" data-testid="plan-decision-form-cancel" onClick={onCancel}>
          {t('plan.decisions.cancel', 'cancel')}
        </Button>
      </div>
    </form>
  );
}
