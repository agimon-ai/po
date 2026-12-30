import { fontOf, PoNativeProvider } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * finding a bare `const meta`, so it is not named at the point of definition.
 * The states mirror the web story, ComputerExecToolCard.stories.tsx; the fixtures are
 * the JSON the tool really returns, which this card lays out rather than printing.
 */
import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import type { ReactNode } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import { ComputerExecToolCard } from './ComputerExecToolCard.native';

const text = (value: string) => ({
  content: [{ type: 'text', text: value }],
  details: null,
});

const props = (overrides: Omit<Parameters<typeof toolMessagePropsFixture>[0], 'toolName'>) =>
  toolMessagePropsFixture({ toolName: 'computer_exec', ...overrides }).props;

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

/** The tool's real answer: the run as one JSON text block, the final screenshot as an image block the card drops. */
const ran = (value: object) => ({
  content: [
    { type: 'text', text: JSON.stringify(value) },
    { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' },
  ],
  details: null,
});

const RUN = ran({
  result: {
    exported: '~/Downloads/report.csv',
    rows: 412,
    checksum: '4f1c9ab2',
    sheets: ['Q1', 'Q2'],
  },
  observation: { ...OBSERVATION, elements: ELEMENTS.slice(0, 3) },
  logs: [
    'opened the report tab',
    'set the range to last 30 days',
    'triggered the export',
    'waited for the sheet to close',
    'wrote ~/Downloads/report.csv',
  ],
  metrics: { actions: 4, observations: 3, durationMs: 3420, outputBytes: 1830 },
});

/** A script that returned nothing and logged nothing: only its figures. */
const QUIET = ran({
  logs: [],
  metrics: { actions: 1, observations: 1, durationMs: 610, outputBytes: 0 },
});

const script = { scriptPath: 'scripts/export-report.ts' };
/* A deep path: it loses its middle, so the folder and the script name both stay. */
const deepScript = {
  scriptPath: 'workspace/automation/computer-use/reports/quarterly/export-report.ts',
};

/** A failed run's real answer: JSON naming the error and how far it got. */
const FAILURE = JSON.stringify({
  error: 'The element e7 is no longer in the window.',
  completedActions: 2,
  outcomeUncertain: true,
});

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
          <State caption="collapsed · figures, result, first logs">
            <ComputerExecToolCard {...props({ args: script, result: RUN })} />
          </State>
          <State caption="running · deep path keeps both ends">
            <ComputerExecToolCard {...props({ args: deepScript, running: true })} />
          </State>
          <State caption="expanded · every log line" open>
            <ComputerExecToolCard {...props({ args: script, result: RUN })} />
          </State>
          <State caption="empty · no return value, no logs">
            <ComputerExecToolCard {...props({ args: script, result: QUIET })} />
          </State>
          <State caption="failed · stopped part way">
            <ComputerExecToolCard
              {...props({
                args: script,
                result: text(FAILURE),
                output: FAILURE,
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
  title: 'Native/ComputerUse/ComputerExecToolCard',
  component: ComputerExecToolCard,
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
