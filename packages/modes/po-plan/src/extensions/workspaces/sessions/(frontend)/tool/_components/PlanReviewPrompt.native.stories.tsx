import type { ToolPromptRenderProps } from '@agimon-ai/po-core/native';
import { PoNativeProvider } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import { PLAN_REVIEW_OPTIONS, PLAN_REVIEW_TITLE } from '../../../../../../types/planApi';
import { PlanReviewPrompt } from './PlanReviewPrompt.native';

const noop = (): void => undefined;
const promptProps = (): ToolPromptRenderProps => ({
  ...toolMessagePropsFixture({ toolName: 'complete_plan', running: true }).props,
  dialog: {
    id: 'prompt-1',
    method: 'select',
    title: PLAN_REVIEW_TITLE,
    message: '',
    options: PLAN_REVIEW_OPTIONS,
    placeholder: '',
    prefill: '',
  },
  answer: noop,
  cancel: noop,
});

function Target({ collapsed = false, scheme = 'light' }: { collapsed?: boolean; scheme?: 'light' | 'dark' }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <View testID="plan-review-target-native" style={styles.phone}>
        <PlanReviewPrompt {...promptProps()} defaultExpanded={!collapsed} />
      </View>
    </PoNativeProvider>
  );
}

const meta = {
  title: 'Native/Plan/PlanReviewPrompt',
  component: PlanReviewPrompt,
  tags: ['style-system', 'native', 'mockup'],
};
export default meta;
export const Playground = { render: () => <Target /> };
export const PlaygroundDark = { render: () => <Target scheme="dark" /> };
export const Collapsed = { render: () => <Target collapsed /> };
export const CollapsedDark = { render: () => <Target collapsed scheme="dark" /> };

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  phone: { width: '100%', maxWidth: 402, backgroundColor: theme.colors.bg },
}));
