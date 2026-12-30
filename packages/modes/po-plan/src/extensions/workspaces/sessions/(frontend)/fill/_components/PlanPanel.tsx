import { useT } from '@agimon-ai/po-core/web';
import type { SlotDeclaration, TransientTab, WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { Button, CloseIcon, CodeEditor, EmptyState, Markdown } from '@agimon-ai/po-web-components';
import { useEffect, useState } from 'react';

import { PLAN_STATUS_KEY, type PlanDetailView } from '../../../../../../types/planApi';
import type { PlanDecisionsView } from '../../../../../../types/planDecisions';
import { correctDecision, fetchDecisions, fetchPlan, savePlan } from '../_lib/planApi';
import { correctionInput, draftFor, type PlanDecisionDraft } from '../_lib/planDecisions';
import { PlanDecisions } from './PlanDecisions';

/**
 * The plan's tab: what the agent decided, and what the reader wants changed.
 *
 * Two views over the same file. A plan is read, not diffed, so preview is
 * where it opens; source is a real editor, line numbers and markdown colour
 * and all, because a reader who corrects a step themselves is cheaper than a
 * turn spent asking for it. The save goes to the plan file the
 * session recorded, and the next turn reads that file, so a correction made
 * here is the plan the agent implements.
 *
 * The tab is transient: it belongs to the session and the page, and closing it
 * is how it ends. It refetches whenever the session republishes its plan
 * status, which is what a rewrite by the agent looks like from here.
 */

type View = 'preview' | 'source' | 'decisions';

/** One tab per session; the plan is singular, so the id needs nothing else. */
export const PLAN_TAB_ID = 'plan-document';

/** The one note that is not an error: anything else in that slot failed. */
const SAVED_NOTE = 'saved';

interface PlanAuthorAction {
  version: 1;
  createTab(input: { sessionId: string; path: string }): TransientTab;
}

const authorSlot: SlotDeclaration<PlanAuthorAction> = {
  slot: 'author.open-source',
  parse(input) {
    const action = input as Partial<PlanAuthorAction> | null;
    return action?.version === 1 && typeof action.createTab === 'function' ? (action as PlanAuthorAction) : null;
  },
};

export function PlanPanel({
  sessionId,
  statuses,
  canInteract,
  closeTransientTab,
  slotData,
  openTransientTab,
}: WebPluginSlotProps) {
  const t = useT();
  const readOnly = canInteract === false;
  const [detail, setDetail] = useState<PlanDetailView | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const [view, setView] = useState<View>('preview');
  const [draft, setDraft] = useState<string | undefined>(undefined);
  const [saving, setSaving] = useState(false);
  const [saveNote, setSaveNote] = useState<string | undefined>(undefined);
  // Retry bumps this to run the same fetch again.
  const [attempt, setAttempt] = useState(0);

  // One fetch per open, and again whenever the session republishes the status:
  // its stamp changes on every write, which is the cheapest signal that the
  // agent has revised the plan under the reader.
  const revision = statuses[PLAN_STATUS_KEY] ?? '';
  useEffect(() => {
    if (sessionId === null) return;
    let cancelled = false;
    // The fetch below is the external system; this marks it in flight before it starts.
    // oxlint-disable-next-line react/set-state-in-effect
    setLoading(true);
    void fetchPlan(sessionId).then((result) => {
      if (cancelled) return;
      setLoading(false);
      if (result.ok) {
        setDetail(result.detail);
        setError(undefined);
        // A rewrite invalidates an unsaved edit's baseline, so the editor goes
        // back to what is on disk rather than offering a save that must fail.
        setDraft(undefined);
        setSaveNote(undefined);
        return;
      }
      setDetail(undefined);
      setError(result.error);
    });
    return () => {
      cancelled = true;
    };
  }, [sessionId, revision, attempt]);

  // Decisions follow the same revision signal: a rewrite may change which
  // records were made on an earlier version, and a correction adds a record.
  const [decisions, setDecisions] = useState<PlanDecisionsView | undefined>(undefined);
  const [decisionsError, setDecisionsError] = useState<string | undefined>(undefined);
  const [decisionsLoading, setDecisionsLoading] = useState(false);
  const [decisionsAttempt, setDecisionsAttempt] = useState(0);
  const [decisionDraft, setDecisionDraft] = useState<PlanDecisionDraft | undefined>(undefined);
  const [correcting, setCorrecting] = useState(false);
  const [correctError, setCorrectError] = useState<string | undefined>(undefined);
  useEffect(() => {
    if (readOnly || sessionId === null) return;
    let cancelled = false;
    // oxlint-disable-next-line react/set-state-in-effect
    setDecisionsLoading(true);
    void fetchDecisions(sessionId).then((result) => {
      if (cancelled) return;
      setDecisionsLoading(false);
      if (result.ok) {
        setDecisions(result.view);
        setDecisionsError(undefined);
        return;
      }
      setDecisionsError(result.error);
    });
    return () => {
      cancelled = true;
    };
  }, [readOnly, sessionId, revision, decisionsAttempt]);

  const submitCorrection = async (): Promise<void> => {
    if (readOnly || sessionId === null || decisionDraft === undefined) return;
    setCorrecting(true);
    const result = await correctDecision(sessionId, correctionInput(decisionDraft));
    setCorrecting(false);
    if (!result.ok) {
      setCorrectError(result.error);
      return;
    }
    setDecisionDraft(undefined);
    setCorrectError(undefined);
    setDecisionsAttempt((count) => count + 1);
  };

  const content = draft ?? detail?.content ?? '';
  const author = !readOnly && sessionId !== null ? slotData?.(authorSlot)?.[0]?.data : undefined;
  const lines = (readOnly ? (detail?.content ?? '') : content).split('\n').length;
  const unsaved = draft !== undefined && draft !== detail?.content;

  const save = async (): Promise<void> => {
    if (readOnly || sessionId === null || detail === undefined || draft === undefined) return;
    setSaving(true);
    const result = await savePlan(sessionId, detail.hash, draft);
    setSaving(false);
    if (result.ok) {
      setSaveNote(SAVED_NOTE);
      setDraft(undefined);
      const refreshed = await fetchPlan(sessionId);
      if (refreshed.ok) setDetail(refreshed.detail);
      else setError(refreshed.error);
      return;
    }
    setSaveNote(result.error);
  };

  return (
    <div data-testid="plan-panel" className="flex min-h-0 flex-1 flex-col">
      <header className="flex min-w-0 items-center gap-1 overflow-x-auto border-b border-po-border px-2 sm:px-4">
        <span data-testid="plan-title" className="min-w-0 flex-1 truncate text-base font-semibold text-po-hi">
          {detail?.title ?? t('plan.ui.plan', 'plan')}
        </span>
        {!readOnly && (
          <nav className="flex min-w-0 items-center gap-1 overflow-x-auto">
            {(['preview', 'source', 'decisions'] as const).map((entry) => (
              <Button
                key={entry}
                variant="ghost"
                size="sm"
                aria-pressed={view === entry}
                className={`h-10 shrink-0 rounded-none border-b-2 px-2 capitalize ${view === entry ? 'border-po-green text-po-hi' : 'border-transparent text-po-dim'}`}
                data-testid={`plan-view-${entry}`}
                onClick={() => setView(entry)}
              >
                {entry === 'decisions' ? (
                  <>
                    {t('plan.decisions.title', 'Decisions')}
                    {decisions && ` · ${decisions.active.length}`}
                  </>
                ) : entry === 'preview' ? (
                  t('plan.ui.preview', 'preview')
                ) : (
                  t('plan.ui.source', 'source')
                )}
              </Button>
            ))}
          </nav>
        )}
        <Button
          variant="ghost"
          size="xs"
          aria-label={t('plan.ui.close', 'close')}
          data-testid="plan-close"
          onClick={() => closeTransientTab(PLAN_TAB_ID)}
          className="shrink-0"
        >
          <CloseIcon aria-hidden className="size-4" />
        </Button>
      </header>

      {loading && detail === undefined && error === undefined ? (
        <p data-testid="plan-loading" className="px-4 py-3 text-sm text-po-dim">
          {t('plan.ui.readingThisSessionSPlan', "reading this session's plan…")}
        </p>
      ) : null}
      {error === undefined ? null : detail === undefined ? (
        <EmptyState
          data-testid="plan-error"
          tone="error"
          title={t('plan.ui.couldnTReadThisPlan', "Couldn't read this plan")}
          description={error}
          action={{
            label: t('plan.controls.retry', 'Retry'),
            loading,
            onAction: () => setAttempt((count) => count + 1),
          }}
        />
      ) : (
        <p data-testid="plan-error" className="px-4 py-3 text-sm text-po-red">
          {error}
        </p>
      )}

      {!readOnly && view === 'decisions' && sessionId !== null ? (
        <PlanDecisions
          standalone
          {...(decisions === undefined ? {} : { view: decisions })}
          {...(decisionsError === undefined ? {} : { error: decisionsError })}
          {...(decisionDraft === undefined ? {} : { draft: decisionDraft })}
          {...(correctError === undefined ? {} : { submitError: correctError })}
          loading={decisionsLoading}
          submitting={correcting}
          onRetry={() => setDecisionsAttempt((count) => count + 1)}
          onCorrect={(record) => {
            setCorrectError(undefined);
            setDecisionDraft(draftFor(record));
          }}
          onDraftChange={setDecisionDraft}
          onSubmit={() => void submitCorrection()}
          onCancel={() => {
            setCorrectError(undefined);
            setDecisionDraft(undefined);
          }}
        />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          {detail === undefined ? null : detail.unavailable ? (
            <p data-testid="plan-unavailable" className="px-4 py-3 text-sm text-po-dim">
              {detail.reason ?? t('plan.ui.thisPlanCannotBeShown', 'this plan cannot be shown')}
            </p>
          ) : readOnly || view !== 'source' ? (
            <div
              data-testid="plan-preview"
              className="min-h-0 flex-1 overflow-y-auto p-2 text-base leading-relaxed text-po-text sm:p-6"
            >
              <article className="mx-auto max-w-4xl space-y-4 rounded-lg border border-po-border-soft bg-po-panel p-4 wrap-anywhere sm:px-10 sm:py-8 [&_h1]:text-3xl [&_h1]:font-bold [&_h1]:tracking-tight [&_h2]:mt-6 [&_h2]:text-2xl [&_h2]:font-bold [&_h2:first-of-type]:border-t [&_h2:first-of-type]:border-po-border [&_h2:first-of-type]:pt-4 [&_ol]:space-y-2 [&_ol]:pl-7 [&_ol>li]:pl-2 [&_ol>li::marker]:font-semibold [&_ol>li::marker]:text-po-green">
                <Markdown text={readOnly ? detail.content : content} />
              </article>
            </div>
          ) : (
            <>
              {/* The editor owns the scrolling: its gutter has to stay put while
                the text moves, which an outer scroll container would break. */}
              <CodeEditor
                data-testid="plan-source"
                value={content}
                path={detail.path}
                onChange={setDraft}
                className="min-h-0 flex-1"
              />
              <div className="flex shrink-0 items-center gap-2 border-t border-po-border px-3 py-2">
                <Button
                  variant="outline"
                  size="xs"
                  data-testid="plan-save"
                  loading={saving}
                  disabled={draft === undefined || saving}
                  onClick={() => void save()}
                >
                  {t('plan.ui.saveToDisk', 'save to disk')}
                </Button>
                {draft === undefined ? null : (
                  <Button variant="ghost" size="xs" data-testid="plan-revert" onClick={() => setDraft(undefined)}>
                    {t('plan.ui.discardEdits', 'discard edits')}
                  </Button>
                )}
                {saveNote === undefined ? null : (
                  <span
                    data-testid="plan-save-note"
                    className={saveNote === SAVED_NOTE ? 'text-sm text-po-green' : 'text-sm text-po-red'}
                  >
                    {saveNote === SAVED_NOTE ? t('plan.controls.saved', 'saved') : saveNote}
                  </span>
                )}
              </div>
            </>
          )}
        </div>
      )}

      {detail === undefined ? null : (
        <footer
          data-testid="plan-source-path"
          className="flex shrink-0 items-center gap-3 border-t border-po-border px-4 py-1.5 text-sm text-po-dim"
        >
          {!detail.unavailable && (
            <span className="shrink-0">
              {t('plan.ui.markdown', 'Markdown')} ·{' '}
              {lines === 1 ? t('plan.ui.oneLine', '1 line') : t('plan.ui.lines', '{{count}} lines', { count: lines })}
            </span>
          )}
          <span title={detail.path} dir="rtl" className="min-w-0 flex-1 truncate text-left font-mono">
            <bdi>{detail.path}</bdi>
          </span>
          {author && sessionId !== null && !detail.unavailable && (
            <>
              {unsaved && <span>{t('plan.ui.saveBeforeAuthor', 'Save to open in Author')}</span>}
              <Button
                size="xs"
                variant="outline"
                data-testid="plan-author"
                disabled={unsaved || saving}
                onClick={() => openTransientTab(author.createTab({ sessionId, path: detail.path }))}
              >
                {t('plan.ui.author', 'Author')}
              </Button>
            </>
          )}
        </footer>
      )}
    </div>
  );
}

/** The transient tab the plan opens in; opening it again only focuses it. */
export function planTab(): TransientTab {
  return {
    id: PLAN_TAB_ID,
    label: 'plan',
    translateLabel: (t: (key: string, fallback: string) => string) => t('plan.ui.plan', 'plan'),
    panel: PlanPanel,
  };
}
