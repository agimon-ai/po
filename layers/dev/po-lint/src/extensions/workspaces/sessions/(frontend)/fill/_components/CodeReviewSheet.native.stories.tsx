/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * looking for a bare `const meta`. One sheet per story: the bottom sheet covers
 * the whole screen, so a second state beside it would land on the same pixels.
 */
import { PoNativeProvider } from '@agimon-ai/po-native-components';
import { View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import {
  cleanView,
  errorsOnlyView,
  findings,
  longPathsView,
  pausedView,
  settledView,
  unavailableFindingsView,
} from './codeReview.fixture';
import { CodeReviewSheetView, type CodeReviewSheetViewProps } from './CodeReviewSheet.native';

const meta = {
  title: 'Vibe lint/CodeReviewSheet (native)',
  component: CodeReviewSheetView,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;

const noop = () => undefined;
const picked = new Set(
  findings
    .filter((item) => item.ruleId === 'no-console-log')
    .slice(0, 2)
    .map((item) => item.key),
);
const consoleKeys = findings
  .filter((item) => item.ruleId === 'no-console-log' && !item.changed)
  .map((item) => item.key);
const errorRules = new Set(['no-any-type', 'handle-errors']);

function Sheet(props: Partial<CodeReviewSheetViewProps>) {
  return (
    <PoNativeProvider>
      <View style={styles.screen}>
        <CodeReviewSheetView
          view={settledView}
          tab="warnings"
          onTabChange={noop}
          selected={picked}
          onSelectedChange={noop}
          expanded={new Set(['no-console-log'])}
          onToggleRule={noop}
          onAsk={noop}
          onToggleCode={noop}
          {...props}
        />
      </View>
    </PoNativeProvider>
  );
}

export const Playground = {
  render: () => <Sheet />,
};

/** One finding opened to the lines around it. */
export const CodeExpanded = {
  render: () => <Sheet openCode={new Set([[...picked][1] ?? ''])} />,
};

export const Errors = {
  render: () => <Sheet tab="errors" selected={new Set()} expanded={new Set(['no-any-type', 'handle-errors'])} />,
};

export const RequestFailed = {
  render: () => <Sheet error="None of these findings are current any more." />,
};

export const Empty = {
  render: () => <Sheet view={cleanView} selected={new Set()} expanded={new Set()} />,
};

export const ErrorsOnly = {
  render: () => <Sheet view={errorsOnlyView} tab="errors" selected={new Set()} expanded={errorRules} />,
};

export const RuleRequest = {
  render: () => <Sheet selected={new Set()} pendingRule={{ keys: consoleKeys, ruleIds: ['no-console-log'] }} />,
};

export const RuleRequestMultiRule = {
  render: () => (
    <Sheet
      pendingRule={{
        keys: [...picked, 'prefer-named-export:src/alpha/index.ts:'],
        ruleIds: ['no-console-log', 'prefer-named-export'],
      }}
    />
  ),
};

export const Sending = {
  render: () => <Sheet busy comment="Keep the debug log in worker.ts." />,
};

export const Received = {
  render: () => <Sheet selected={new Set()} receipt="Sent to Po: 2 findings" />,
};

export const PartiallyReceived = {
  render: () => <Sheet selected={new Set()} receipt="Po received 1 of 2. The rest changed since the review." />,
};

export const ReceivedListEmpty = {
  render: () => <Sheet view={cleanView} selected={new Set()} expanded={new Set()} receipt="Sent to Po: 2 findings" />,
};

export const FollowUpsPaused = {
  render: () => <Sheet view={pausedView} tab="errors" selected={new Set()} expanded={errorRules} />,
};

export const UnavailableErrors = {
  render: () => <Sheet view={unavailableFindingsView} tab="errors" selected={new Set()} expanded={errorRules} />,
};

export const LongPaths = {
  render: () => <Sheet view={longPathsView} selected={new Set()} />,
};

const styles = StyleSheet.create((theme) => ({
  screen: { flex: 1, minHeight: 852, backgroundColor: theme.colors.bg },
}));
