import { fontOf, PoNativeProvider } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * finding a bare `const meta`, so it is not named at the point of definition.
 * The states and fixtures mirror the web story, ApprovalWithdrawToolMessage.stories.tsx.
 */
import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import type { ReactNode } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import { ApprovalWithdrawToolMessage } from './ApprovalWithdrawToolMessage.native';

const ID = 'appr_7f3c2a';

const outcome = (text: string, withdrawn: boolean) => ({
  content: [{ type: 'text', text }],
  details: { approvalId: ID, withdrawn },
});

const props = (overrides: Omit<Parameters<typeof toolMessagePropsFixture>[0], 'toolName'>) =>
  toolMessagePropsFixture({ toolName: 'approval_withdraw', ...overrides }).props;

const args = { id: ID };

/* Opens the card from a mount ref so the screenshot shows the body (react-native-web renders the header as a DOM button). */
const openCard = (node: unknown) =>
  (node as { querySelector?: (selector: string) => { click(): void } | null } | null)
    ?.querySelector?.('[role="button"]')
    ?.click();

function State({ caption, open = false, children }: { caption: string; open?: boolean; children: ReactNode }) {
  return (
    <View style={styles.state} {...(open ? { ref: openCard } : {})}>
      <Text style={styles.caption}>{caption}</Text>
      {children}
    </View>
  );
}

/* The theme is global to the runtime, so every export sets its own: the dark one too. */
function Cards({ scheme }: { scheme: 'dark' | 'light' }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <View style={styles.phone}>
        <View style={styles.cards}>
          <State caption="collapsed · the default">
            <ApprovalWithdrawToolMessage
              {...props({ args, result: outcome(`Withdrew approval ${ID}. bash will not run.`, true) })}
            />
          </State>
          <State caption="running" open>
            <ApprovalWithdrawToolMessage {...props({ args, running: true })} />
          </State>
          <State caption="expanded · withdrawn" open>
            <ApprovalWithdrawToolMessage
              {...props({ args, result: outcome(`Withdrew approval ${ID}. bash will not run.`, true) })}
            />
          </State>
          <State caption="expanded · already settled" open>
            <ApprovalWithdrawToolMessage
              {...props({
                args,
                result: outcome(
                  `Approval ${ID} is not pending in this session, so there was nothing to withdraw.`,
                  false,
                ),
              })}
            />
          </State>
        </View>
      </View>
    </PoNativeProvider>
  );
}

const meta = {
  title: 'Native/Approval/ApprovalWithdrawToolMessage',
  component: ApprovalWithdrawToolMessage,
  tags: ['style-system', 'native'],
};
export default meta;
export const Playground = { render: () => <Cards scheme="dark" /> };
export const PlaygroundLight = { render: () => <Cards scheme="light" /> };

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  phone: { width: 402, backgroundColor: theme.colors.bg },
  cards: { gap: theme.spacing(6), padding: theme.spacing(4) },
  state: { gap: theme.spacing(2) },
  caption: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize['2xs'],
    textTransform: 'uppercase',
    color: theme.colors.dim,
  },
}));
