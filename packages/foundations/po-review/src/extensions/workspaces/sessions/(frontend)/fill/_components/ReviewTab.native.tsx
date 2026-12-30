import type { ReviewEscalation, ReviewView, WebPluginSlotProps } from '@agimon-ai/po-core/native';
import { useT } from '@agimon-ai/po-core/native';
import { Badge, Button, EmptyState, Input, LoadingState, Spinner, fontOf } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { needsYou, reviewerLabel } from '../../_lib/reviewModel';
import { runReviewAction, type ReviewAction, type ReviewActionOutcome } from '../../_lib/reviewStore.native';
import { useReviewView } from '../../_lib/useReviewView.native';
import { ReviewSuggestions } from './ReviewSuggestions.native';

type Translate = ReturnType<typeof useT>;
type Act = (action: ReviewAction, body: Record<string, unknown>) => Promise<ReviewActionOutcome>;
export type ReviewAccess = 'interactive' | 'read-only' | 'dormant' | 'offline';

export function reviewAccess(props: Pick<WebPluginSlotProps, 'ownerLiveStatus' | 'canInteract'>): ReviewAccess {
  const status = props.ownerLiveStatus;
  if (status?.authorization === 'read-only') return 'read-only';
  if (status && status.connection !== 'connected') return 'offline';
  if (status?.authorization === 'interactive' && props.canInteract === false) return 'dormant';
  return 'interactive';
}

function evidenceText(item: ReviewEscalation, t: Translate): string | undefined {
  const evidence = item.findings?.find((finding) => finding.evidence)?.evidence;
  if (!evidence) return undefined;
  if (evidence.kind === 'code')
    return (
      evidence.path +
      (evidence.line ? ':' + String(evidence.line) : '') +
      (evidence.excerpt ? '\n  ' + evidence.excerpt : '')
    );
  if (evidence.kind === 'score')
    return evidence.criteria.map((criterion) => (criterion.met ? '✓ ' : '○ ') + criterion.label).join('\n');
  return t('review.tab.capture', 'Capture {id}', { id: evidence.reviewId });
}

function NeedsYouItem({
  item,
  view,
  access,
  act,
  t,
}: {
  item: ReviewEscalation;
  view: ReviewView;
  access: ReviewAccess;
  act: Act;
  t: Translate;
}) {
  const [mode, setMode] = useState<'idle' | 'guidance' | 'confirm-accept'>('idle');
  const [text, setText] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const runaway = item.kind === 'runaway';
  const blocking = item.findings?.some((finding) => finding.severity === 'blocking') ?? true;
  const run = async (action: ReviewAction, body: Record<string, unknown>) => {
    setPending(true);
    setError(undefined);
    const outcome = await act(action, body);
    setPending(false);
    if (outcome.ok) {
      setMode('idle');
      setText('');
    } else if (outcome.status === 404 || outcome.status === 409)
      setError(t('review.tab.stale', 'This item changed. It now shows the latest state.'));
    else setError(outcome.error ?? t('review.tab.failed', 'That did not work. Try again.'));
  };
  const evidence = evidenceText(item, t);
  const status = item.guidance?.status;
  return (
    <View style={styles.item} testID="review-needs-you-item">
      <Text style={styles.label}>
        {runaway ? t('review.tab.allReviewers', 'All reviewers') : reviewerLabel(view, item.reviewerId)}
      </Text>
      <Text style={styles.hi}>
        {runaway ? t('review.card.runawayTitle', 'Po kept finding new problems') : (item.title ?? item.why)}
      </Text>
      <Text style={styles.dim}>{item.why}</Text>
      {item.rounds.length > 0 ? (
        <View style={styles.row}>
          {item.rounds.map((round) => (
            <Badge key={round}>{t('review.tab.round', 'Round {round}', { round: String(round) })}</Badge>
          ))}
        </View>
      ) : null}
      {evidence ? <Text style={styles.mono}>{evidence}</Text> : null}
      {status === 'queued' ? (
        <View style={styles.row}>
          <Spinner size="small" />
          <Text style={styles.dim}>{t('review.tab.queued', 'Queued for Po. Po reads it after the current turn.')}</Text>
        </View>
      ) : null}
      {status === 'failed' ? (
        <Text style={styles.error} accessibilityRole="alert">
          {t('review.tab.guidanceFailed', 'Po did not get your guidance: {error}', {
            error: item.guidance?.error ?? '',
          })}
        </Text>
      ) : null}
      {error ? (
        <Text style={styles.error} accessibilityRole="alert">
          {error}
        </Text>
      ) : null}
      {access === 'read-only' ? (
        <Text style={styles.dim}>{t('review.tab.readOnly', 'You can view this session but not act on it.')}</Text>
      ) : null}
      {access === 'dormant' ? (
        <Text style={styles.dim}>
          {t(
            'review.tab.dormant',
            'This session is asleep. Wake it from the conversation, then give Po guidance here.',
          )}
        </Text>
      ) : null}
      {access === 'offline' ? (
        <Text style={styles.dim}>{t('review.tab.offlineItem', 'Actions wait until the session is back online.')}</Text>
      ) : null}
      {access === 'interactive' && mode === 'guidance' ? (
        <View style={styles.stack}>
          <Input
            accessibilityLabel={t('review.tab.guidanceLabel', 'Guidance for Po')}
            value={text}
            onChangeText={setText}
            multiline
            placeholder={t('review.tab.guidancePlaceholder', 'Tell Po how to handle this')}
          />
          <Button
            variant="primary"
            size="md"
            disabled={!text.trim() || pending}
            onPress={() => void run('guidance', { escalationId: item.id, text })}
          >
            {pending ? t('review.tab.sending', 'Sending…') : t('review.tab.send', 'Send to Po')}
          </Button>
          <Button variant="ghost" size="md" onPress={() => setMode('idle')}>
            {t('review.tab.cancel', 'Cancel')}
          </Button>
        </View>
      ) : null}
      {access === 'interactive' && mode === 'confirm-accept' ? (
        <View style={styles.stack}>
          <Text style={styles.text}>
            {t('review.tab.confirmAccept', 'This finding blocks the review. Accept it for this session anyway?')}
          </Text>
          <Button
            variant="outline"
            size="md"
            disabled={pending}
            onPress={() =>
              void run('accept', { reviewerId: item.reviewerId, fingerprints: item.fingerprints, confirm: true })
            }
          >
            {t('review.tab.confirmAcceptYes', 'Accept for this session')}
          </Button>
          <Button variant="ghost" size="md" onPress={() => setMode('idle')}>
            {t('review.tab.cancel', 'Cancel')}
          </Button>
        </View>
      ) : null}
      {access === 'interactive' && mode === 'idle' && status !== 'queued' ? (
        <View style={styles.stack}>
          <Button variant="primary" size="md" onPress={() => setMode('guidance')}>
            {status === 'failed'
              ? t('review.tab.retry', 'Retry guidance')
              : t('review.tab.guidance', 'Give Po guidance')}
          </Button>
          {runaway ? (
            <Button
              variant="outline"
              size="md"
              disabled={pending}
              onPress={() => void run('request', { kind: 'continue', escalationId: item.id })}
            >
              {t('review.tab.continue', 'Let Po continue')}
            </Button>
          ) : (
            <>
              <Button
                variant="outline"
                size="md"
                disabled={pending}
                onPress={() =>
                  blocking
                    ? setMode('confirm-accept')
                    : void run('accept', { reviewerId: item.reviewerId, fingerprints: item.fingerprints })
                }
              >
                {t('review.tab.accept', 'Accept for this session')}
              </Button>
              <Button
                variant="ghost"
                size="md"
                disabled={pending}
                onPress={() =>
                  void run('request', {
                    kind: 'change-rule',
                    reviewerId: item.reviewerId,
                    fingerprints: item.fingerprints,
                    escalationId: item.id,
                  })
                }
              >
                {t('review.tab.changeRule', 'Change the rule')}
              </Button>
            </>
          )}
        </View>
      ) : null}
    </View>
  );
}

export function ReviewTabView({
  view,
  access,
  focusId,
  act,
}: {
  view: ReviewView | undefined;
  access: ReviewAccess;
  focusId?: string;
  act: Act;
}) {
  const t = useT();
  if (!view) return <LoadingState label={t('review.tab.loading', 'Loading Review')} />;
  const asks = needsYou(view);
  const waits = view.escalations.filter((item) => item.externalDecision);
  return (
    <ScrollView contentContainerStyle={styles.root} testID="review-tab">
      {access === 'offline' ? (
        <Text style={styles.dim} accessibilityRole="text">
          {t('review.tab.offline', 'Offline. This is the last view Po sent and may be out of date.')}
        </Text>
      ) : null}
      {asks.length > 0 || waits.length > 0 ? (
        <View style={styles.stack}>
          <Text style={styles.section}>{t('review.tab.needsYou', 'Needs you')}</Text>
          {asks.map((item) => (
            <NeedsYouItem key={item.id} item={item} view={view} access={access} act={act} t={t} />
          ))}
          {waits.map((item) => (
            <View key={item.id} style={styles.plain} testID="review-goal-waits">
              <Text style={styles.hi}>{reviewerLabel(view, item.reviewerId) + ': ' + (item.title ?? item.why)}</Text>
              <Text style={styles.dim}>{t('review.card.goalWaits', 'Goal waits in Approval')}</Text>
            </View>
          ))}
        </View>
      ) : (
        <EmptyState
          title={t('review.tab.emptyTitle', 'Nothing needs you')}
          description={t(
            'review.tab.emptyDescription',
            'Reviewers check every change on their own. You hear from them only if Po cannot fix something after a few rounds.',
          )}
        />
      )}
      {view.resumedAt !== undefined ? (
        <Text style={styles.ok}>{t('review.tab.resumed', 'Resumed after your guidance')}</Text>
      ) : null}
      <View style={styles.stack}>
        <Text style={styles.section}>{t('review.tab.handled', 'Handled by Po')}</Text>
        {view.reviewers.map((reviewer) => (
          <View key={reviewer.reviewerId} style={styles.row}>
            <Text style={styles.label}>{reviewer.label}</Text>
            <Text style={styles.text}>{reviewer.handled?.outcome ?? reviewer.summary}</Text>
          </View>
        ))}
      </View>
      <ReviewSuggestions view={view} access={access} {...(focusId ? { focusId } : {})} act={act} />
      {view.accepted.length > 0 ? (
        <View style={styles.stack}>
          {view.accepted.map((item) => (
            <View key={item.reviewerId + item.fingerprint} style={styles.row}>
              <Text style={styles.dim}>
                {t('review.tab.acceptedItem', 'Accepted for this session: {title}', { title: item.title })}
              </Text>
              {access === 'interactive' ? (
                <Button
                  variant="ghost"
                  size="sm"
                  onPress={() =>
                    void act('undoAccept', { reviewerId: item.reviewerId, fingerprints: [item.fingerprint] })
                  }
                >
                  {t('review.tab.undo', 'Undo')}
                </Button>
              ) : null}
            </View>
          ))}
        </View>
      ) : null}
      <Text style={styles.small}>
        {t(
          'review.tab.totals',
          'This session: {handled} handled by Po · {suggestions} optional · {needsYou} need you',
          {
            handled: String(view.totals.handled),
            suggestions: String(view.totals.suggestions),
            needsYou: String(view.totals.needsYou),
          },
        )}
      </Text>
    </ScrollView>
  );
}

export function ReviewTabPanel(props: WebPluginSlotProps & { focusId?: string }) {
  const view = useReviewView(props.sessionId);
  const sessionId = props.sessionId;
  const act: Act = (action, body) =>
    sessionId ? runReviewAction(sessionId, action, body) : Promise.resolve({ ok: false, status: 0 });
  return (
    <ReviewTabView
      view={view}
      access={reviewAccess(props)}
      {...(props.focusId ? { focusId: props.focusId } : {})}
      act={act}
    />
  );
}

const text = (theme: PoNativeTheme, color: string) => ({
  fontFamily: fontOf(theme.fontFamily.sans),
  fontSize: theme.fontSize.sm,
  lineHeight: theme.lineHeight.sm,
  color,
});

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  root: { gap: theme.spacing(5), padding: theme.spacing(4) },
  stack: { gap: theme.spacing(2) },
  row: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: theme.spacing(2) },
  item: {
    gap: theme.spacing(2),
    borderWidth: 1,
    borderRadius: theme.borderRadius.lg,
    borderColor: theme.colors['edge-magenta'],
    backgroundColor: theme.colors['tint-magenta'],
    padding: theme.spacing(4),
  },
  plain: {
    gap: theme.spacing(1),
    borderWidth: 1,
    borderRadius: theme.borderRadius.lg,
    borderColor: theme.colors['border-soft'],
    padding: theme.spacing(3),
  },
  section: { ...text(theme, theme.colors.hi), fontWeight: theme.fontWeight.semibold },
  label: { ...text(theme, theme.colors.hi), fontWeight: theme.fontWeight.medium },
  hi: text(theme, theme.colors.hi),
  text: text(theme, theme.colors.text),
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
