import { fontOf, PoNativeProvider } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * finding a bare `const meta`, so it is not named at the point of definition.
 * The states mirror the web story, ComputerStateToolCard.stories.tsx; the fixtures are
 * the JSON the tool really returns, which this card lays out rather than printing.
 */
import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import type { ReactNode } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import { ComputerStateToolCard } from './ComputerStateToolCard.native';

const text = (value: string) => ({
  content: [{ type: 'text', text: value }],
  details: null,
});

const props = (overrides: Omit<Parameters<typeof toolMessagePropsFixture>[0], 'toolName'>) =>
  toolMessagePropsFixture({ toolName: 'computer_state', ...overrides }).props;

/** The Numbers window as the desktop helper reports it: refs, AX roles, labels, enabled and secure flags. */
const ELEMENTS = [
  {
    ref: 'e1',
    role: 'AXButton',
    label: 'Save',
    enabled: true,
    secure: false,
    actions: ['press'],
  },
  {
    ref: 'e2',
    role: 'AXButton',
    label: 'Publish',
    enabled: false,
    secure: false,
    actions: [],
  },
  {
    ref: 'e3',
    role: 'AXTextField',
    label: 'Search customers, invoices and quarterly reports',
    enabled: true,
    secure: false,
    actions: ['focus', 'set_value'],
  },
  {
    ref: 'e4',
    role: 'AXRow',
    label: 'Q1 revenue',
    enabled: true,
    secure: false,
    actions: ['press'],
  },
  {
    ref: 'e5',
    role: 'AXRow',
    label: 'Q2 revenue',
    enabled: true,
    secure: false,
    actions: ['press'],
  },
  {
    ref: 'e6',
    role: 'AXSecureTextField',
    value: '',
    label: 'Account password',
    enabled: true,
    secure: true,
    actions: ['focus'],
  },
  {
    ref: 'e7',
    role: 'AXPopUpButton',
    label: 'Range',
    enabled: true,
    secure: false,
    actions: ['press', 'perform'],
  },
  {
    ref: 'e8',
    role: 'AXStaticText',
    value: 'saved 14:32',
    enabled: true,
    secure: false,
    actions: [],
  },
];

const OBSERVATION = {
  runId: 'run_7f3a',
  snapshotId: 'snap_0192',
  targetGeneration: 'gen_4',
  applicationName: 'Numbers',
  bundleId: 'com.apple.iWork.Numbers',
  windowTitle: 'Quarterly report, Acme Holdings 2026',
  elements: ELEMENTS,
};

/** The tool's real answer: the observation as one JSON text block, the screenshot as an image block the card drops. */
const observed = (value: object) => ({
  content: [
    { type: 'text', text: JSON.stringify(value) },
    { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' },
  ],
  details: null,
});

const FULL = observed(OBSERVATION);
/** A filtered page that filled up, with the screenshot saved as an artifact. */
const PAGED = observed({
  ...OBSERVATION,
  elements: ELEMENTS.slice(0, 2),
  truncated: true,
  nextOffset: 2,
  screenshotArtifact: 'artifact:computer-use/run_7f3a/screenshot-0192.png',
});
/** A window with nothing to act on. */
const EMPTY = observed({
  ...OBSERVATION,
  windowTitle: 'Untitled',
  elements: [],
});
/** Not JSON the card knows: it falls back to the text. */
const PLAIN = text('Desktop returned an empty accessibility tree.\nTry again once the window has finished loading.');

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
          <State caption="collapsed · first elements, more to show">
            <ComputerStateToolCard {...props({ args: {}, result: FULL })} />
          </State>
          <State caption="running">
            <ComputerStateToolCard {...props({ args: {}, running: true })} />
          </State>
          <State caption="expanded · every element" open>
            <ComputerStateToolCard {...props({ args: {}, result: FULL })} />
          </State>
          <State caption="complete · page filled, screenshot saved">
            <ComputerStateToolCard {...props({ args: { limit: 2 }, result: PAGED })} />
          </State>
          <State caption="empty · no elements">
            <ComputerStateToolCard {...props({ args: {}, result: EMPTY })} />
          </State>
          <State caption="complete · plain text fallback">
            <ComputerStateToolCard {...props({ args: {}, result: PLAIN })} />
          </State>
          <State caption="failed · no window authorized">
            <ComputerStateToolCard
              {...props({
                args: {},
                result: text('Computer use is not active for this session.'),
                output: 'Computer use is not active for this session.',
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
  title: 'Native/ComputerUse/ComputerStateToolCard',
  component: ComputerStateToolCard,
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

export const TargetAndRequest = {
  tags: ['style-system', 'mockup'],
  render: () => {
    UnistylesRuntime.setAdaptiveThemes(false);
    UnistylesRuntime.setTheme('dark');
    return (
      <PoNativeProvider>
        <View style={styles.phone}>
          <View style={styles.cards}>
            <ComputerStateToolCard
              {...toolMessagePropsFixture({
                toolName: 'computer_targets',
                result: { content: [{ type: 'text', text: 'Notes window' }], details: null },
              }).props}
            />
            <ComputerStateToolCard
              {...toolMessagePropsFixture({
                toolName: 'computer_request',
                isError: true,
                result: { content: [{ type: 'text', text: 'The person declined the request.' }], details: null },
              }).props}
            />
          </View>
        </View>
      </PoNativeProvider>
    );
  },
};
