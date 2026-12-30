import { PoNativeProvider } from '@agimon-ai/po-native-components';
import { useState } from 'react';
import { View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import { FIXED_NOW, useTripQuestion } from './feedback.fixtures';
import { FeedbackQueue } from './FeedbackQueue.native';
function Target({
  away = false,
  revised = false,
  scheme = 'light',
}: {
  away?: boolean;
  revised?: boolean;
  scheme?: 'light' | 'dark';
}) {
  const item = useTripQuestion(away, revised, true);
  const [done, setDone] = useState(false);
  const finish = async () => {
    setDone(true);
    return undefined;
  };
  const question = (
    <FeedbackQueue items={done ? [] : [item]} now={FIXED_NOW} onAnswer={finish} onDecline={finish} onDismiss={finish} />
  );
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <View style={styles.frame}>{question}</View>
    </PoNativeProvider>
  );
}
const styles = StyleSheet.create((theme) => ({
  frame: { backgroundColor: theme.colors.bg, width: 393, minHeight: 852, padding: theme.spacing(4) },
}));
const meta = { title: 'Native/UserFeedback/InlineQuestion', component: Target, tags: ['style-system', 'native'] };
export default meta;
export const Playground = { render: () => <Target /> };
export const InlineQuestionLight = { render: () => <Target /> };
export const InlineQuestionDark = { render: () => <Target scheme="dark" /> };
export const QuestionAwayLight = { render: () => <Target away /> };
export const QuestionAwayDark = { render: () => <Target away scheme="dark" /> };
export const Revised = { render: () => <Target revised /> };
