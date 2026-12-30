import { useT } from '@agimon-ai/po-core/native';
import { Badge, Button, EmptyState, Input, LoadingState, Textarea, fontOf } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { PlanDecision, PlanDecisionsView } from '../../../../../../types/planDecisions';
import {
  isDraftComplete,
  madeOnEarlierRevision,
  supersededDecisions,
  type PlanDecisionDraft,
} from '../_lib/planDecisions';

/**
 * The phone's Decisions view: the same records, history, and correction
 * form as the web, laid out for one column. Standalone is how the plan tab
 * shows it, as its own view the reader opens on demand, so the plan stays the
 * primary surface. Presentational: the container fetches, posts, and owns the
 * draft.
 */
export interface PlanDecisionsProps {
  readonly view?: PlanDecisionsView;
  readonly loading?: boolean;
  readonly error?: string;
  readonly onRetry?: () => void;
  readonly draft?: PlanDecisionDraft;
  readonly submitting?: boolean;
  readonly submitError?: string;
  readonly onCorrect: (record: PlanDecision) => void;
  readonly onDraftChange: (draft: PlanDecisionDraft) => void;
  readonly onSubmit: () => void;
  readonly onCancel: () => void;
  /** Rendered as its own view: no collapsible header, always open. */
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
    <View testID="plan-decisions" style={styles.section}>
      {standalone ? null : (
        <Pressable
          testID="plan-decisions-toggle"
          accessibilityRole="button"
          accessibilityState={{ expanded: open }}
          onPress={() => setOpen((value) => !value)}
          style={styles.toggle}
        >
          <Text style={styles.chevron}>{open ? '▾' : '▸'}</Text>
          <Text style={styles.heading}>{t('plan.decisions.title', 'Decisions')}</Text>
          {view === undefined ? null : <Text style={styles.meta}>{view.active.length}</Text>}
        </Pressable>
      )}

      {standalone || open ? (
        view === undefined && error !== undefined ? (
          <EmptyState
            testID="plan-decisions-error"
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
              testID="plan-decisions-loading"
              size="inline"
              label={t('plan.decisions.loading', 'reading the decisions…')}
            />
          ) : null
        ) : view.active.length === 0 ? (
          <EmptyState
            testID="plan-decisions-empty"
            size="inline"
            surface="plain"
            title={t('plan.decisions.emptyTitle', 'No decisions recorded yet')}
            description={t(
              'plan.decisions.emptyDescription',
              'The agent records its decisions here as it plans. Each one can be corrected once it appears.',
            )}
          />
        ) : (
          <View style={styles.list}>
            {error === undefined ? null : <Text style={styles.error}>{error}</Text>}
            {view.active.map((record) =>
              draft?.supersedesId === record.id ? (
                <CorrectionForm
                  key={record.id}
                  draft={draft}
                  submitting={submitting}
                  submitError={submitError}
                  onDraftChange={onDraftChange}
                  onSubmit={onSubmit}
                  onCancel={onCancel}
                />
              ) : (
                <DecisionCard
                  key={record.id}
                  record={record}
                  earlier={madeOnEarlierRevision(record, view.revision)}
                  {...(draft === undefined ? { onCorrect: () => onCorrect(record) } : {})}
                />
              ),
            )}
            {history.length === 0 ? null : (
              <View style={styles.list}>
                <View style={styles.start}>
                  <Button
                    variant="ghost"
                    size="xs"
                    testID="plan-decisions-history-toggle"
                    accessibilityState={{ expanded: historyOpen }}
                    onPress={() => setHistoryOpen((value) => !value)}
                  >
                    {historyOpen
                      ? t('plan.decisions.hideHistory', 'hide history')
                      : t('plan.decisions.showHistory', 'show history ({{count}})', { count: history.length })}
                  </Button>
                </View>
                {historyOpen ? (
                  <View testID="plan-decisions-history" style={[styles.list, styles.faded]}>
                    {history.map((record) => (
                      <DecisionCard key={record.id} record={record} earlier={false} superseded />
                    ))}
                  </View>
                ) : null}
              </View>
            )}
          </View>
        )
      ) : null}
    </View>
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
    <View testID={superseded ? 'plan-decision-superseded' : 'plan-decision'} style={styles.card}>
      <View style={styles.row}>
        <Text style={superseded ? styles.topicSuperseded : styles.topic}>{record.topic}</Text>
        <Badge tone={record.author === 'person' ? 'magenta' : 'neutral'} testID="plan-decision-author">
          {record.author === 'person' ? t('plan.decisions.person', 'you') : t('plan.decisions.agent', 'agent')}
        </Badge>
      </View>
      <Text style={styles.body}>{record.decision}</Text>
      <Text style={styles.meta}>{record.rationale}</Text>
      {record.alternatives === undefined || record.alternatives.length === 0 ? null : (
        <View>
          <Text style={styles.label}>{t('plan.decisions.alternatives', 'alternatives')}</Text>
          {record.alternatives.map((alternative) => (
            <Text key={alternative} style={styles.meta}>
              {'• '}
              {alternative}
            </Text>
          ))}
        </View>
      )}
      {earlier ? (
        <Text testID="plan-decision-earlier" style={styles.earlier}>
          {t('plan.decisions.earlierRevision', 'made on an earlier plan version')}
        </Text>
      ) : null}
      {onCorrect === undefined ? null : (
        <View style={styles.start}>
          <Button variant="outline" size="xs" testID="plan-decision-correct" onPress={onCorrect}>
            {t('plan.decisions.correct', 'Correct')}
          </Button>
        </View>
      )}
    </View>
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
  submitError?: string | undefined;
  onDraftChange: (draft: PlanDecisionDraft) => void;
  onSubmit: () => void;
  onCancel: () => void;
}) {
  const t = useT();
  return (
    <View testID="plan-decision-form" style={styles.card}>
      <Text style={styles.label}>{t('plan.decisions.topic', 'topic')}</Text>
      <Input
        accessibilityLabel={t('plan.decisions.topic', 'topic')}
        value={draft.topic}
        onChangeText={(topic) => onDraftChange({ ...draft, topic })}
      />
      <Text style={styles.label}>{t('plan.decisions.decision', 'decision')}</Text>
      <Textarea
        accessibilityLabel={t('plan.decisions.decision', 'decision')}
        rows={2}
        value={draft.decision}
        onChangeText={(decision) => onDraftChange({ ...draft, decision })}
      />
      <Text style={styles.label}>{t('plan.decisions.rationale', 'rationale')}</Text>
      <Textarea
        accessibilityLabel={t('plan.decisions.rationale', 'rationale')}
        rows={2}
        value={draft.rationale}
        onChangeText={(rationale) => onDraftChange({ ...draft, rationale })}
      />
      {submitError === undefined ? null : <Text style={styles.error}>{submitError}</Text>}
      <View style={styles.actions}>
        <Button
          variant="primary"
          size="xs"
          testID="plan-decision-form-submit"
          loading={submitting}
          disabled={!isDraftComplete(draft) || submitting}
          onPress={onSubmit}
        >
          {t('plan.decisions.saveCorrection', 'Save correction')}
        </Button>
        <Button variant="ghost" size="xs" testID="plan-decision-form-cancel" onPress={onCancel}>
          {t('plan.decisions.cancel', 'cancel')}
        </Button>
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  section: { gap: theme.spacing(2) },
  toggle: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2), paddingVertical: theme.spacing(1) },
  chevron: { fontSize: theme.fontSize.sm, color: theme.colors.dim },
  heading: {
    flex: 1,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    fontWeight: '600',
    color: theme.colors.hi,
  },
  list: { gap: theme.spacing(3) },
  faded: { opacity: 0.7 },
  start: { alignSelf: 'flex-start' },
  card: {
    gap: theme.spacing(1.5),
    padding: theme.spacing(3),
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: theme.spacing(1),
    backgroundColor: theme.colors.panel,
  },
  row: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
  topic: {
    flex: 1,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    fontWeight: '600',
    color: theme.colors.hi,
  },
  topicSuperseded: {
    flex: 1,
    fontSize: theme.fontSize.sm,
    color: theme.colors.dim,
    textDecorationLine: 'line-through',
  },
  body: { fontSize: theme.fontSize.sm, lineHeight: theme.lineHeight.sm, color: theme.colors.text },
  meta: { fontSize: theme.fontSize.sm, lineHeight: theme.lineHeight.sm, color: theme.colors.dim },
  label: { fontSize: theme.fontSize.xs, color: theme.colors.dim, textTransform: 'uppercase', letterSpacing: 1 },
  earlier: { fontSize: theme.fontSize.sm, color: theme.colors.yellow },
  error: { fontSize: theme.fontSize.sm, color: theme.colors.red },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.spacing(2) },
}));
