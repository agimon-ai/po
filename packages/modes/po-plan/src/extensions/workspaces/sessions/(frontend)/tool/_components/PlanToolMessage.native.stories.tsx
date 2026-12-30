import { fontOf, PoNativeProvider } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * finding a bare `const meta`, so it is not named at the point of definition.
 * The states and fixtures mirror the web story, PlanToolMessage.stories.tsx.
 */
import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import type { ReactNode } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import type {} from '../../../../../../types/unistyles.native';
import { PlanToolMessage } from './PlanToolMessage.native';

const props = (overrides: Parameters<typeof toolMessagePropsFixture>[0]) => toolMessagePropsFixture(overrides).props;

const text = (value: string) => ({ content: [{ type: 'text', text: value }], details: null });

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
          <State caption="write_plan · written">
            <PlanToolMessage
              {...props({
                toolName: 'write_plan',
                args: {},
                result: {
                  content: [],
                  details: { written: true, path: '.po/plans/story-coverage.md', durationMs: 42 },
                },
              })}
            />
          </State>
          <State caption="complete_plan · exited">
            <PlanToolMessage
              {...props({
                toolName: 'complete_plan',
                args: { decision: 'exit plan mode' },
                result: { ...text('implementation starts now'), details: { exited: true } },
                output: 'implementation starts now',
              })}
            />
          </State>
          <State caption="complete_plan · running, waiting for review">
            <PlanToolMessage {...props({ toolName: 'complete_plan', args: {}, result: null, running: true })} />
          </State>
          <State caption="write_plan · failed">
            <PlanToolMessage
              {...props({
                toolName: 'write_plan',
                args: {},
                result: text('the plan file moved under the editor'),
                output: 'the plan file moved under the editor',
                isError: true,
              })}
            />
          </State>
        </View>
      </View>
    </PoNativeProvider>
  );
}

const meta = {
  title: 'Native/Plan/PlanToolMessage',
  component: PlanToolMessage,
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
