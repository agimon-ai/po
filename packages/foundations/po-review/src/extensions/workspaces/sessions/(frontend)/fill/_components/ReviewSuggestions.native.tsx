import type { ReviewFindingView, ReviewView } from '@agimon-ai/po-core/native';
import { useT } from '@agimon-ai/po-core/native';
import { Button, ChevronDownIcon, ChevronRightIcon, fontOf } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { findingLocation, suggestionRows, type SuggestionRow } from '../../_lib/reviewModel';
import type { ReviewAction, ReviewActionOutcome } from '../../_lib/reviewStore.native';
import type { ReviewAccess } from './ReviewTab.native';

type Translate = ReturnType<typeof useT>;
type Act = (action: ReviewAction, body: Record<string, unknown>) => Promise<ReviewActionOutcome>;

function evidenceText(finding: ReviewFindingView, t: Translate): string | undefined {
  const evidence = finding.evidence;
  if (!evidence) return undefined;
  if (evidence.kind === 'code') return evidence.excerpt;
  if (evidence.kind === 'score')
    return evidence.criteria.map((criterion) => (criterion.met ? '✓ ' : '○ ') + criterion.label).join('\n');
  return t('review.tab.capture', 'Capture {id}', { id: evidence.reviewId });
}

function SuggestionAction({
  label,
  help,
  onPress,
  disabled,
  variant,
}: {
  label: string;
  help: string;
  onPress: () => void;
  disabled: boolean;
  variant: 'outline' | 'ghost';
}) {
  return (
    <View style={styles.action}>
      <Button variant={variant} size="md" disabled={disabled} onPress={onPress} style={styles.actionButton}>
        {label}
      </Button>
      <Text style={styles.dim}>{help}</Text>
    </View>
  );
}

function SuggestionItem({
  row,
  access,
  initiallyOpen,
  act,
  t,
}: {
  row: SuggestionRow;
  access: ReviewAccess;
  initiallyOpen: boolean;
  act: Act;
  t: Translate;
}) {
  const { reviewer, finding } = row;
  const [open, setOpen] = useState(initiallyOpen);
  const [pending, setPending] = useState(false);
  const [receipt, setReceipt] = useState<string | undefined>();
  const [error, setError] = useState<string | undefined>();
  const where = findingLocation(finding);
  const code = evidenceText(finding, t);
  const target = { reviewerId: reviewer.reviewerId, fingerprints: [finding.fingerprint] };
  const run = async (action: ReviewAction, body: Record<string, unknown>, done: string) => {
    setPending(true);
    setError(undefined);
    setReceipt(undefined);
    const outcome = await act(action, body);
    setPending(false);
    if (outcome.ok) setReceipt(done);
    else setError(outcome.error ?? t('review.tab.failed', 'That did not work. Try again.'));
  };
  return (
    <View style={styles.item} testID="review-suggestion">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={finding.title}
        onPress={() => setOpen((value) => !value)}
        style={styles.toggle}
        testID="review-suggestion-toggle"
      >
        {open ? <ChevronDownIcon size={16} color="dim" /> : <ChevronRightIcon size={16} color="dim" />}
        <Text style={open ? styles.titleOpen : styles.title} numberOfLines={open ? undefined : 2}>
          {finding.title}
        </Text>
        <Text style={styles.small}>{reviewer.label}</Text>
      </Pressable>
      {open ? (
        <View style={styles.detail} testID="review-suggestion-detail">
          {where ? (
            <View style={styles.fact}>
              <Text style={styles.factLabel}>{t('review.tab.where', 'Where')}</Text>
              <Text style={styles.factMono}>{where}</Text>
            </View>
          ) : null}
          {finding.ruleRef ? (
            <View style={styles.fact}>
              <Text style={styles.factLabel}>{t('review.tab.rule', 'Rule')}</Text>
              <Text style={styles.factMono}>{finding.ruleRef.id}</Text>
            </View>
          ) : null}
          <View style={styles.fact}>
            <Text style={styles.factLabel}>{t('review.tab.reviewer', 'Reviewer')}</Text>
            <Text style={styles.factText}>{reviewer.label}</Text>
          </View>
          {code ? (
            <Text style={styles.mono} testID="review-suggestion-code">
              {code}
            </Text>
          ) : (
            <Text style={styles.dim}>
              {t('review.tab.noEvidence', 'The reviewer did not attach code for this one.')}
            </Text>
          )}
          {access === 'interactive' ? (
            <View style={styles.actions}>
              <Text style={styles.heading}>{t('review.tab.whatYouCanDo', 'What you can do')}</Text>
              <SuggestionAction
                variant="outline"
                disabled={pending}
                label={pending ? t('review.tab.sending', 'Sending…') : t('review.tab.fixThis', 'Ask Po to fix this')}
                help={t('review.tab.fixThisHelp', 'Po changes the code, then the reviewer checks it again.')}
                onPress={() =>
                  void run(
                    'request',
                    { kind: 'fix-suggestions', ...target },
                    t('review.tab.fixSent', 'Sent to Po. The reviewer checks the change again.'),
                  )
                }
              />
              <SuggestionAction
                variant="ghost"
                disabled={pending}
                label={t('review.tab.accept', 'Accept for this session')}
                help={t(
                  'review.tab.acceptHelp',
                  'Keep the code as it is. Po stops suggesting this until the session ends.',
                )}
                onPress={() => void run('accept', target, t('review.tab.acceptedSent', 'Accepted for this session.'))}
              />
              {finding.ruleRef ? (
                <SuggestionAction
                  variant="ghost"
                  disabled={pending}
                  label={t('review.tab.changeRule', 'Change the rule')}
                  help={t(
                    'review.tab.changeRuleHelp',
                    'The rule is wrong here. Po proposes a rule change instead of changing the code.',
                  )}
                  onPress={() =>
                    void run(
                      'request',
                      { kind: 'change-rule', ...target, ruleId: finding.ruleRef?.id },
                      t('review.tab.ruleSent', 'Sent to Po. It proposes a rule change for you to approve.'),
                    )
                  }
                />
              ) : null}
            </View>
          ) : (
            <Text style={styles.small}>
              {t(
                'review.tab.inspectOnly',
                'You can inspect this here. Actions open when the session is live and yours to change.',
              )}
            </Text>
          )}
          {receipt ? (
            <Text style={styles.ok} accessibilityLiveRegion="polite">
              {receipt}
            </Text>
          ) : null}
          {error ? (
            <Text style={styles.error} accessibilityRole="alert">
              {error}
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

/** Optional suggestions on the phone: each row opens to show the code, the reviewer's reason and what the person can do. */
export function ReviewSuggestions({
  view,
  access,
  focusId,
  act,
}: {
  view: ReviewView;
  access: ReviewAccess;
  focusId?: string;
  act: Act;
}) {
  const t = useT();
  const rows = suggestionRows(view);
  if (rows.length === 0) return null;
  return (
    <View style={styles.stack} testID="review-suggestions">
      <Text style={styles.section}>
        {t('review.tab.suggestions', 'Optional suggestions')} <Text style={styles.dim}>{rows.length}</Text>
      </Text>
      <Text style={styles.dim}>
        {t(
          'review.tab.suggestionsIntro',
          'None of these block your work. Open one to see the code and why the reviewer flagged it, then ask Po to fix it or keep it as it is.',
        )}
      </Text>
      <View>
        {rows.map((row) => (
          <SuggestionItem
            key={row.key}
            row={row}
            access={access}
            initiallyOpen={focusId === row.finding.fingerprint}
            act={act}
            t={t}
          />
        ))}
      </View>
    </View>
  );
}

const text = (theme: PoNativeTheme, color: string) => ({
  fontFamily: fontOf(theme.fontFamily.sans),
  fontSize: theme.fontSize.sm,
  lineHeight: theme.lineHeight.sm,
  color,
});

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  stack: { gap: theme.spacing(2) },
  item: { borderTopWidth: 1, borderColor: theme.colors['border-soft'], paddingVertical: theme.spacing(2) },
  toggle: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: theme.spacing(2),
    minHeight: 44,
    paddingVertical: theme.spacing(1),
  },
  title: { ...text(theme, theme.colors.text), flex: 1 },
  titleOpen: { ...text(theme, theme.colors.hi), flex: 1 },
  detail: {
    gap: theme.spacing(3),
    marginLeft: theme.spacing(3),
    paddingLeft: theme.spacing(3),
    borderLeftWidth: 1,
    borderColor: theme.colors['border-soft'],
    paddingVertical: theme.spacing(1),
  },
  fact: { flexDirection: 'row', gap: theme.spacing(3) },
  factLabel: {
    ...text(theme, theme.colors.dim),
    fontSize: theme.fontSize.xs,
    lineHeight: theme.lineHeight.xs,
    width: 64,
  },
  factText: {
    ...text(theme, theme.colors.text),
    fontSize: theme.fontSize.xs,
    lineHeight: theme.lineHeight.xs,
    flex: 1,
  },
  factMono: {
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.xs,
    lineHeight: theme.lineHeight.xs,
    color: theme.colors.text,
    flex: 1,
  },
  actions: { gap: theme.spacing(2) },
  action: { gap: theme.spacing(1) },
  actionButton: { alignSelf: 'flex-start' },
  heading: {
    ...text(theme, theme.colors.hi),
    fontSize: theme.fontSize.xs,
    lineHeight: theme.lineHeight.xs,
    fontWeight: theme.fontWeight.semibold,
  },
  section: { ...text(theme, theme.colors.hi), fontWeight: theme.fontWeight.semibold },
  dim: text(theme, theme.colors.dim),
  ok: text(theme, theme.colors.green),
  error: text(theme, theme.colors.red),
  small: { ...text(theme, theme.colors.dim), fontSize: theme.fontSize.xs, lineHeight: theme.lineHeight.xs },
  mono: {
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.xs,
    lineHeight: theme.lineHeight.xs,
    color: theme.colors.text,
    backgroundColor: theme.colors.deep,
    borderRadius: theme.borderRadius.sm,
    padding: theme.spacing(2),
  },
}));
