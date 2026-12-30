import { fontOf, PoNativeProvider } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * finding a bare `const meta`, so it is not named at the point of definition.
 * The states mirror the web story, ComputerActionToolCard.stories.tsx; the fixtures are
 * the JSON the tool really returns, which this card lays out rather than printing.
 */
import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import type { ReactNode } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import { ComputerActionToolCard } from './ComputerActionToolCard.native';

const text = (value: string) => ({
  content: [{ type: 'text', text: value }],
  details: null,
});

const props = (overrides: Omit<Parameters<typeof toolMessagePropsFixture>[0], 'toolName'>) =>
  toolMessagePropsFixture({ toolName: 'computer_action', ...overrides }).props;

/** The tool's real answers: the desktop helper's result, pretty-printed JSON. */
const json = (value: object) => text(JSON.stringify(value, null, 2));

const APPLIED = json({ applied: true });
const LAUNCHED = json({
  launched: true,
  bundleId: 'com.apple.iWork.Numbers',
  applicationName: 'Numbers',
});

const press = { kind: 'press', elementRef: 'e1' };
/* A long element ref: the action stays whole and the ref truncates. */
const setValue = {
  kind: 'set_value',
  elementRef: 'textbox:Search customers, invoices and quarterly reports',
};

/* Opens the card from a mount ref so the screenshot shows the body (react-native-web renders the header as a DOM button). */
const openCard = (node: unknown) =>
  (
    node as {
      querySelector?: (selector: string) => { click(): void } | null;
    } | null
  )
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
          <State caption="collapsed · applied">
            <ComputerActionToolCard {...props({ args: press, result: APPLIED })} />
          </State>
          <State caption="running · long target truncates">
            <ComputerActionToolCard {...props({ args: setValue, running: true })} />
          </State>
          <State caption="result · app opened, nothing more to expand">
            <ComputerActionToolCard {...props({ args: { kind: 'launch' }, result: LAUNCHED })} />
          </State>
          <State caption="empty · no result text">
            <ComputerActionToolCard {...props({ args: press, result: text('') })} />
          </State>
          <State caption="failed · target rejected the action">
            <ComputerActionToolCard
              {...props({
                args: { kind: 'press', elementRef: 'e2' },
                result: text('The target rejected the semantic action (AX error -25205).'),
                output: 'The target rejected the semantic action (AX error -25205).',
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
  title: 'Native/ComputerUse/ComputerActionToolCard',
  component: ComputerActionToolCard,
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
