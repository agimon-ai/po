import { fontOf, PoNativeProvider } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * finding a bare `const meta`, so it is not named at the point of definition.
 * The fixtures mirror the web story, HelpStatusCard.stories.tsx, with the
 * full report shapes help_status and diagnose_setup return.
 */
import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import type { ReactNode } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import { HelpStatusCard } from './HelpStatusCard.native';

const json = (value: unknown) => JSON.stringify(value, null, 2);

const ACTIVE = json({
  activation: 'active',
  ready: true,
  revision: 14,
  counts: { skills: 8, tools: 2 },
  skills: [
    { name: 'help-how-to-config', source: '@agimon-ai/po-help', active: true },
    { name: 'help-how-to-preset', source: '@agimon-ai/po-help', active: true },
    { name: 'help-how-to-mcp', source: '@agimon-ai/po-mcp', active: true },
    { name: 'help-how-to-workflow', source: '@agimon-ai/po-workflow', active: true },
  ],
  tools: [
    { name: 'help_status', source: '@agimon-ai/po-help', active: true },
    { name: 'diagnose_setup', source: '@agimon-ai/po-cli', active: true },
  ],
  diagnostics: [],
  packages: [],
  truncated: false,
});

const DEGRADED = json({
  activation: 'degraded',
  ready: true,
  revision: 15,
  counts: { skills: 7, tools: 3 },
  skills: [
    { name: 'help-how-to-config', source: '@agimon-ai/po-help', active: true },
    { name: 'help-how-to-sandbox', source: '@fixture/missing-resource', active: false, reason: 'unavailable' },
  ],
  tools: [{ name: 'help_status', source: '@agimon-ai/po-help', active: true }],
  diagnostics: [{ source: '@fixture/missing-resource', code: 'HELP_UNAVAILABLE' }],
  packages: [
    {
      scope: 'workspace:po-studio',
      packageName: '@acme/po-calendar-sync',
      stage: 'apply',
      reason: 'Its server plugin threw while registering the calendar.sync tool.',
      previous: 'restored',
      at: '2026-03-04T09:12:00.000Z',
    },
  ],
  truncated: false,
});

const INACTIVE = json({
  activation: 'inactive',
  ready: true,
  revision: 3,
  counts: { skills: 0, tools: 0 },
  skills: [],
  tools: [],
  diagnostics: [],
  packages: [],
  truncated: false,
});

const SETUP = json({
  scope: 'current-session',
  configurationRoot: '/Users/me/workspace/po',
  appliedSelection: { preset: 'coding', domains: ['design', 'calendar'], profile: 'work' },
  status: 'issues-found',
  checks: [
    { area: 'config.yaml', status: 'passed', problemCount: 0, guidance: 'help-how-to-config' },
    { area: 'presets.yaml', status: 'passed', problemCount: 0, guidance: 'help-how-to-preset' },
    { area: 'domains.yaml', status: 'failed', problemCount: 2, guidance: 'help-how-to-domain' },
    { area: 'packages', status: 'passed', problemCount: 0, guidance: 'help-how-to-help' },
  ],
  skipped: ['global web build'],
  limitations:
    'These are saved configuration and installation checks, not a network authentication or agent health test.',
});

const props = (overrides: Omit<Parameters<typeof toolMessagePropsFixture>[0], 'toolName'> & { toolName?: string }) =>
  toolMessagePropsFixture({ toolName: 'help_status', ...overrides }).props;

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
            <HelpStatusCard {...props({ output: ACTIVE })} />
          </State>
          <State caption="running">
            <HelpStatusCard {...props({ running: true })} />
          </State>
          <State caption="expanded · help active" open>
            <HelpStatusCard {...props({ output: ACTIVE })} />
          </State>
          <State caption="expanded · degraded, a package failed" open>
            <HelpStatusCard {...props({ output: DEGRADED })} />
          </State>
          <State caption="empty · help mode off">
            <HelpStatusCard {...props({ output: INACTIVE })} />
          </State>
          <State caption="expanded · diagnose_setup, issues found" open>
            <HelpStatusCard {...props({ toolName: 'diagnose_setup', output: SETUP })} />
          </State>
          <State caption="unparsed output · raw lines">
            <HelpStatusCard {...props({ output: 'Help skills: 8\nDiagnostic tools: 3' })} />
          </State>
          <State caption="failed · help mode not active">
            <HelpStatusCard {...props({ output: 'Help mode is not active.', isError: true })} />
          </State>
        </View>
      </View>
    </PoNativeProvider>
  );
}

const meta = {
  title: 'Native/Help/HelpStatusCard',
  component: HelpStatusCard,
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
