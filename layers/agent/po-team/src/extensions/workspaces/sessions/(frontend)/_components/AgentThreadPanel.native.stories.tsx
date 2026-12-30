import { PoNativeProvider } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { useEffect, type ReactNode } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import { subagents } from '../_lib/subagentsStore.native';
import { AgentThreadPanel, SubagentsPanel } from './SubagentsPanel.native';
import { threadScenario } from './threadScenario.fixture';
const meta = {
  title: 'Team/AgentThreadPanel (native)',
  component: AgentThreadPanel,
  tags: ['style-system', 'native', 'mockup'],
};
export default meta;
const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  frame: { height: 800 },
  copy: { color: theme.colors.text, padding: theme.spacing(4), fontSize: theme.fontSize.base },
}));
const thread = () => <Text style={styles.copy}>Checked the session history. Two files still need review.</Text>;

function StoryFrame({ dark, children }: { dark: boolean; children: ReactNode }) {
  useEffect(() => {
    UnistylesRuntime.setAdaptiveThemes(false);
    UnistylesRuntime.setTheme(dark ? 'dark' : 'light');
  }, [dark]);
  return (
    <PoNativeProvider>
      <View style={styles.frame}>{children}</View>
    </PoNativeProvider>
  );
}
function scenario(name: string, dark = false) {
  const data = threadScenario(name);
  const sessionId = 'thread-' + name;
  subagents.update(sessionId, (state) => ({ ...state, ...data.fleet }));
  const props = {
    ...slotPropsFixture({ sessionId, thread }).props,
    canInteract: data.status.authorization === 'interactive',
    ownerLiveStatus: data.status,
    renderChildConversation: undefined,
  };
  return {
    render: () => (
      <StoryFrame dark={dark}>
        {data.overview ? (
          <SubagentsPanel {...props} />
        ) : (
          <AgentThreadPanel
            {...props}
            runId="run-8f21"
            initialReceipt={data.receipt}
            initialInfoOpen={name === 'PromptWithheld'}
            initialConfirm={name === 'StopConfirmation'}
            initialRun={name === 'StoppingFeedGap' ? data.run : undefined}
          />
        )}
      </StoryFrame>
    ),
  };
}
export const IdenticalTasks = scenario('IdenticalTasks');
export const PromptWithheld = scenario('PromptWithheld');
export const ReadOnlyViewer = scenario('ReadOnlyViewer');
export const ReadRevoked = scenario('ReadRevoked');
export const SteerDelivered = scenario('SteerDelivered');
export const SteerLegacyResumed = scenario('SteerLegacyResumed');
export const SteerUnconfirmed = scenario('SteerUnconfirmed');
export const SteerLostResponse = scenario('SteerLostResponse');
export const SteerRejected = scenario('SteerRejected');
export const StopConfirmation = scenario('StopConfirmation');
export const StopUncertain = scenario('StopUncertain');
export const StoppingFeedGap = scenario('StoppingFeedGap');
export const FailedOnlyFleet = scenario('FailedOnlyFleet');
export const Offline = scenario('Offline');
export const Finished = scenario('Finished');
export const Gone = scenario('Gone');

export const ReadOnlyViewerDark = scenario('ReadOnlyViewer', true);

export const StopConfirmationDark = scenario('StopConfirmation', true);

export const SteerUnconfirmedDark = scenario('SteerUnconfirmed', true);
