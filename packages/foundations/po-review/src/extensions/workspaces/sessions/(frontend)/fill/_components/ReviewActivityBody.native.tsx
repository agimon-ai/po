import type { ReviewerState, ReviewView, WebPluginSlotProps } from '@agimon-ai/po-core/native';
import { useT } from '@agimon-ai/po-core/native';
import { EmptyState, Spinner, fontOf } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { cardState, fixingRound, needsYou, reviewerLabel, suggestionCount } from '../../_lib/reviewModel';
import { useReviewView } from '../../_lib/useReviewView.native';

type Translate = ReturnType<typeof useT>;

const STATE_LABEL: Record<ReviewerState, [string, string]> = {
  clean: ['review.card.reviewer.clean', 'clean'],
  checking: ['review.card.reviewer.checking', 'checking'],
  fixing: ['review.card.reviewer.fixing', 'fixing'],
  'needs-you': ['review.card.reviewer.needsYou', 'needs you'],
  off: ['review.card.reviewer.off', 'off'],
};

/** One dot per registered reviewer. */
export function ReviewerStrip({ view, t }: { view: ReviewView; t: Translate }) {
  if (view.reviewers.length === 0) return null;
  return (
    <View style={styles.strip} testID="review-reviewer-strip">
      {view.reviewers.map((reviewer) => {
        const [key, fallback] = STATE_LABEL[reviewer.state];
        return (
          <View
            key={reviewer.reviewerId}
            style={styles.reviewer}
            accessible
            accessibilityLabel={reviewer.label + ': ' + t(key, fallback)}
          >
            <View style={styles.dot(reviewer.state)} />
            <Text style={styles.small}>{reviewer.label}</Text>
          </View>
        );
      })}
    </View>
  );
}

export function ReviewActivityBodyView({ view, t }: { view: ReviewView | undefined; t: Translate }) {
  const state = cardState(view);
  if (!view) return <Text style={styles.dim}>{t('review.card.waiting', 'Waiting for the first review')}</Text>;
  const strip = <ReviewerStrip view={view} t={t} />;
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
      <View style={styles.root} testID="review-card-body">
        <View style={styles.inset}>
          <Text style={styles.hi}>{title}</Text>
          {reason ? <Text style={styles.dim}>{reason}</Text> : null}
          <Text style={styles.ask}>{t('review.card.openToDecide', 'Open Review to decide')}</Text>
        </View>
        {strip}
      </View>
    );
  }
  if (state === 'off') {
    return (
      <EmptyState
        size="inline"
        title={t('review.card.offTitle', 'No reviewer is on')}
        description={t('review.card.offDescription', 'Turn one on in Reviews settings')}
      />
    );
  }
  const round = fixingRound(view);
  const suggestions = suggestionCount(view);
  let line;
  if (state === 'fixing' || state === 'checking') {
    line = (
      <View style={styles.inline}>
        <Spinner size="small" />
        <Text style={styles.text}>
          {state === 'fixing'
            ? t('review.card.fixing', 'Po is fixing what reviewers found')
            : t('review.card.checking', 'Checking your changes')}
        </Text>
        {state === 'fixing' && round ? (
          <Text style={styles.dim}>
            {t('review.card.round', 'round {round} of {of}', { round: String(round.round), of: String(round.of) })}
          </Text>
        ) : null}
      </View>
    );
  } else if (state === 'waits-in-approval') {
    line = <Text style={styles.text}>{t('review.card.goalWaits', 'Goal waits in Approval')}</Text>;
  } else {
    line = (
      <Text style={styles.text}>
        {t('review.card.allClear', 'All clear')}
        {suggestions > 0 ? (
          <Text style={styles.dim}>
            {' · '}
            {suggestions === 1
              ? t('review.card.suggestion', '1 optional suggestion')
              : t('review.card.suggestions', '{count} optional suggestions', { count: String(suggestions) })}
          </Text>
        ) : null}
      </Text>
    );
  }
  return (
    <View style={styles.root} testID="review-card-body">
      {line}
      {strip}
    </View>
  );
}

export function ReviewActivityBody({ sessionId }: WebPluginSlotProps) {
  const t = useT();
  return <ReviewActivityBodyView view={useReviewView(sessionId)} t={t} />;
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  root: { gap: theme.spacing(3) },
  inline: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', columnGap: theme.spacing(2) },
  strip: { flexDirection: 'row', flexWrap: 'wrap', columnGap: theme.spacing(3), rowGap: theme.spacing(1) },
  reviewer: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(1.5) },
  dot: (state: ReviewerState) => ({
    width: 6,
    height: 6,
    borderRadius: 3,
    backgroundColor:
      state === 'needs-you'
        ? theme.colors.magenta
        : state === 'off'
          ? theme.colors.border
          : state === 'checking'
            ? theme.colors.dim
            : theme.colors.green,
  }),
  inset: {
    gap: theme.spacing(1),
    borderWidth: 1,
    borderRadius: 6,
    borderColor: theme.colors['edge-magenta'],
    backgroundColor: theme.colors['tint-magenta'],
    paddingHorizontal: theme.spacing(3),
    paddingVertical: theme.spacing(2),
  },
  text: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.text,
  },
  hi: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.hi,
  },
  dim: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
  ask: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.magenta,
  },
  small: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xs,
    lineHeight: theme.lineHeight.xs,
    color: theme.colors.dim,
  },
}));
