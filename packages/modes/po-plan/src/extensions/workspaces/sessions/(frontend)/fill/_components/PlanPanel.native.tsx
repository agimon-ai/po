import { useT } from '@agimon-ai/po-core/native';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/native';
import {
  Button,
  CloseIcon,
  EmptyState,
  Markdown,
  SegmentedControl,
  Textarea,
  fontOf,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useEffect, useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { PLAN_STATUS_KEY, type PlanDetailView } from '../../../../../../types/planApi';
import type { PlanDecisionsView } from '../../../../../../types/planDecisions';
import { correctDecision, fetchDecisions, fetchPlan, savePlan } from '../_lib/planApi.native';
import { correctionInput, draftFor, type PlanDecisionDraft } from '../_lib/planDecisions';
import { PlanDecisions } from './PlanDecisions.native';

/**
 * The plan's tab on the phone, mirroring the web: the plan is the surface it
 * opens on, and the agent's decisions are a separate view the reader opens on
 * demand instead of a section stacked above the plan. Edits are guarded by the
 * plan's on-disk hash, never a caller-supplied path.
 */
type PlanView = 'preview' | 'source' | 'decisions';

const PLAN_VIEWS: ReadonlySet<string> = new Set<PlanView>(['preview', 'source', 'decisions']);

function isPlanView(value: string): value is PlanView {
  return PLAN_VIEWS.has(value);
}

export const PLAN_TAB_ID = 'plan-document';

export function PlanPanel({
  sessionId,
  statuses,
  canInteract,
  closeTransientTab,
  fileTabFor,
  openTransientTab,
}: WebPluginSlotProps) {
  const t = useT();
  const readOnly = canInteract === false;
  const [detail, setDetail] = useState<PlanDetailView>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [view, setView] = useState<PlanView>('preview');
  const [draft, setDraft] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [note, setNote] = useState<string>();
  // Retry bumps this to run the same fetch again.
  const [attempt, setAttempt] = useState(0);
  const revision = statuses[PLAN_STATUS_KEY];
  useEffect(() => {
    if (sessionId === null) return;
    let cancelled = false;
    void fetchPlan(sessionId)
      .then((result) => {
        if (cancelled) return;
        setLoading(false);
        if (result.ok) {
          setDetail(result.detail);
          setError(undefined);
          setDraft(undefined);
          setNote(undefined);
        } else {
          setDetail(undefined);
          setError(result.error);
        }
      })
      .catch((failure: unknown) => {
        if (!cancelled) {
          setLoading(false);
          setError(failure instanceof Error ? failure.message : String(failure));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, revision, attempt]);

  // Decisions refetch on the same revision signal as the plan. A read-only
  // viewer cannot correct them, so, as on the web, they are not fetched at all.
  const [decisions, setDecisions] = useState<PlanDecisionsView>();
  const [decisionsError, setDecisionsError] = useState<string>();
  const [decisionsLoading, setDecisionsLoading] = useState(true);
  const [decisionsAttempt, setDecisionsAttempt] = useState(0);
  const [decisionDraft, setDecisionDraft] = useState<PlanDecisionDraft>();
  const [correcting, setCorrecting] = useState(false);
  const [correctError, setCorrectError] = useState<string>();
  useEffect(() => {
    if (readOnly || sessionId === null) return;
    let cancelled = false;
    void fetchDecisions(sessionId)
      .then((result) => {
        if (cancelled) return;
        setDecisionsLoading(false);
        if (result.ok) {
          setDecisions(result.view);
          setDecisionsError(undefined);
        } else setDecisionsError(result.error);
      })
      .catch((failure: unknown) => {
        if (!cancelled) {
          setDecisionsLoading(false);
          setDecisionsError(failure instanceof Error ? failure.message : String(failure));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [readOnly, sessionId, revision, decisionsAttempt]);

  const submitCorrection = async () => {
    if (readOnly || sessionId === null || decisionDraft === undefined || correcting) return;
    setCorrecting(true);
    try {
      const result = await correctDecision(sessionId, correctionInput(decisionDraft));
      if (!result.ok) {
        setCorrectError(result.error);
        return;
      }
      setDecisionDraft(undefined);
      setCorrectError(undefined);
      setDecisionsAttempt((count) => count + 1);
    } catch (failure) {
      setCorrectError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setCorrecting(false);
    }
  };

  const save = async () => {
    if (readOnly || sessionId === null || !detail || draft === undefined || detail.unavailable || saving) return;
    setSaving(true);
    try {
      const result = await savePlan(sessionId, detail.hash, draft);
      if (!result.ok) {
        setNote(result.error);
        return;
      }
      setNote('saved');
      const refreshed = await fetchPlan(sessionId);
      if (refreshed.ok) {
        setDetail(refreshed.detail);
        setDraft(undefined);
      } else setError(refreshed.error);
    } catch (failure) {
      setNote(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setSaving(false);
    }
  };

  const showDecisions = !readOnly && view === 'decisions' && sessionId !== null;
  const decisionsLabel =
    decisions === undefined
      ? t('plan.decisions.title', 'Decisions')
      : `${t('plan.decisions.title', 'Decisions')} · ${decisions.active.length}`;

  return (
    <ScrollView contentContainerStyle={styles.panel} testID="plan-panel">
      <View style={styles.header}>
        <Text testID="plan-title" style={styles.title} numberOfLines={2}>
          {detail?.title ?? t('plan.ui.plan', 'plan')}
        </Text>
        <Button
          variant="ghost"
          size="xs"
          testID="plan-close"
          accessibilityLabel={t('plan.ui.close', 'close')}
          onPress={() => closeTransientTab(PLAN_TAB_ID)}
        >
          <CloseIcon size={12} color="faint" />
        </Button>
      </View>
      {readOnly ? null : (
        <SegmentedControl
          accessibilityLabel={t('plan.ui.planView', 'plan view')}
          options={[
            { value: 'preview', label: t('plan.ui.preview', 'preview') },
            { value: 'source', label: t('plan.ui.source', 'source') },
            { value: 'decisions', label: decisionsLabel },
          ]}
          value={view}
          onValueChange={(next) => {
            if (isPlanView(next)) setView(next);
          }}
        />
      )}
      {sessionId === null ? (
        <Text style={styles.meta}>{t('plan.ui.selectASession', 'Select a session.')}</Text>
      ) : loading && !detail ? (
        <Text testID="plan-loading" style={styles.meta}>
          {t('plan.ui.readingThisSessionSPlan', "reading this session's plan…")}
        </Text>
      ) : null}
      {error && !detail ? (
        <EmptyState
          testID="plan-error"
          tone="error"
          title={t('plan.ui.couldnTReadThisPlan', "Couldn't read this plan")}
          description={error}
          action={{ label: t('plan.controls.retry', 'Retry'), onAction: () => setAttempt((count) => count + 1) }}
        />
      ) : error ? (
        <Text testID="plan-error" accessibilityRole="alert" style={styles.error}>
          {error}
        </Text>
      ) : null}
      {showDecisions ? (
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
      ) : detail ? (
        detail.unavailable ? (
          <Text testID="plan-unavailable" style={styles.meta}>
            {detail.reason ?? t('plan.ui.thisPlanCannotBeShown', 'this plan cannot be shown')}
          </Text>
        ) : readOnly || view !== 'source' ? (
          <View testID="plan-preview" style={styles.document}>
            <Markdown
              text={readOnly ? detail.content : (draft ?? detail.content)}
              onFileLink={(path) => {
                const tab = fileTabFor(path);
                return tab ? () => openTransientTab(tab) : undefined;
              }}
            />
          </View>
        ) : (
          <>
            <Textarea
              testID="plan-source"
              accessibilityLabel={t('plan.ui.planSource', 'plan source')}
              value={draft ?? detail.content}
              onChangeText={setDraft}
              numberOfLines={12}
            />
            <View style={styles.actions}>
              <Button
                variant="outline"
                size="sm"
                testID="plan-save"
                loading={saving}
                disabled={draft === undefined || saving}
                onPress={() => void save()}
              >
                {t('plan.ui.saveToDisk', 'save to disk')}
              </Button>
              {draft !== undefined ? (
                <Button variant="ghost" size="sm" testID="plan-revert" onPress={() => setDraft(undefined)}>
                  {t('plan.ui.discardEdits', 'discard edits')}
                </Button>
              ) : null}
            </View>
            {note ? (
              <Text testID="plan-save-note" style={note === 'saved' ? styles.success : styles.error}>
                {note === 'saved' ? t('plan.controls.saved', 'saved') : note}
              </Text>
            ) : null}
          </>
        )
      ) : null}
      {detail ? (
        <Text testID="plan-source-path" selectable numberOfLines={1} ellipsizeMode="head" style={styles.path}>
          {detail.path}
        </Text>
      ) : null}
    </ScrollView>
  );
}

export function planTab(): Parameters<WebPluginSlotProps['openTransientTab']>[0] {
  return {
    id: PLAN_TAB_ID,
    label: 'plan',
    translateLabel: (t: (key: string, fallback: string) => string) => t('plan.ui.plan', 'plan'),
    panel: PlanPanel,
  };
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  panel: { padding: theme.spacing(4), gap: theme.spacing(3) },
  header: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
  // The plan reads as one quiet document card, as the web preview does.
  document: {
    padding: theme.spacing(4),
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: theme.spacing(2),
    backgroundColor: theme.colors.panel,
  },
  title: {
    flex: 1,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.lg,
    lineHeight: theme.lineHeight.lg,
    fontWeight: '600',
    color: theme.colors.hi,
  },
  meta: { fontSize: theme.fontSize.sm, lineHeight: theme.lineHeight.sm, color: theme.colors.dim },
  path: { fontFamily: fontOf(theme.fontFamily.mono), fontSize: theme.fontSize.sm, color: theme.colors.dim },
  error: { fontSize: theme.fontSize.sm, color: theme.colors.red },
  success: { fontSize: theme.fontSize.sm, color: theme.colors.green },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.spacing(2) },
}));
