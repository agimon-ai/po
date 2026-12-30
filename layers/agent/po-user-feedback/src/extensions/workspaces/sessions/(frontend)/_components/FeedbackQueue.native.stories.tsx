import { PoNativeProvider } from '@agimon-ai/po-native-components';
import { View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import { CUSTOM_DRAFT, FIXED_NOW, MULTI, SINGLE, usePhoneFeedback } from './feedback.fixtures';
import { FeedbackQueue } from './FeedbackQueue.native';

const answer = async () => undefined;
function Target({
  item = SINGLE,
  scheme = 'light',
  many = false,
  busy = false,
  folded = false,
  dismissError = false,
  refused = false,
  custom = false,
  removed = false,
}: {
  item?: typeof SINGLE;
  scheme?: 'light' | 'dark';
  many?: boolean;
  busy?: boolean;
  folded?: boolean;
  dismissError?: boolean;
  refused?: boolean;
  custom?: boolean;
  removed?: boolean;
}) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  const content = removed ? (
    <FeedbackQueue items={[]} now={FIXED_NOW} onAnswer={answer} onDecline={answer} onDismiss={answer} />
  ) : (
    <FeedbackQueue
      items={many || custom ? [MULTI, SINGLE] : [item]}
      now={FIXED_NOW}
      startBusy={busy}
      {...(refused ? { startError: 'This answer could not be saved. Your draft is kept; try again.' } : {})}
      {...(custom ? { startDraft: CUSTOM_DRAFT } : {})}
      onAnswer={answer}
      onDecline={answer}
      onDismiss={answer}
      startCollapsed={folded}
      {...(dismissError ? { startError: 'Could not dismiss this question. Your draft is kept; try again.' } : {})}
    />
  );
  return (
    <PoNativeProvider>
      <View style={styles.frame}>{content}</View>
    </PoNativeProvider>
  );
}
const styles = StyleSheet.create((theme) => ({
  frame: { backgroundColor: theme.colors.bg, padding: theme.spacing(4), width: 390 },
}));
const meta = {
  title: 'Native/UserFeedback/FeedbackQueue',
  component: Target,
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;
export const Playground = { render: () => <Target /> };
export const Light = { render: () => <Target scheme="light" /> };
export const Dark = { render: () => <Target scheme="dark" /> };
export const SeveralQuestions = { render: () => <Target many /> };
export const CustomAndMultiSelect = { render: () => <Target custom /> };
export const Submitting = { render: () => <Target busy /> };
export const Refused = { render: () => <Target custom refused /> };
export const AfterAnswer = { render: () => <Target removed /> };
export const AfterDecline = { render: () => <Target removed /> };
export const AfterExpiry = { render: () => <Target removed /> };
export const AfterWithdraw = { render: () => <Target removed /> };

export const Folded = { render: () => <Target folded /> };
export const DismissBusy = { render: () => <Target folded busy /> };
export const DismissRefused = { render: () => <Target folded dismissError /> };

function PhoneTarget() {
  const item = usePhoneFeedback();
  return <Target item={item} />;
}
export const CapableAppAttached = { render: () => <PhoneTarget /> };
