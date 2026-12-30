import { applyTheme, builtinTheme } from '@agimon-ai/po-theme';
/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * looking for a bare `const meta`, so the export is not named at the point of
 * definition. The fixtures are the report shapes help_status and
 * diagnose_setup return, the same ones the native story uses.
 */
import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import type { ReactNode } from 'react';

import { HelpStatusCard } from './HelpStatusCard';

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

/** More skills than the card lists on expand, so it shows "and N more". */
const MANY = json({
  activation: 'active',
  ready: true,
  revision: 21,
  counts: { skills: 14, tools: 3 },
  skills: Array.from({ length: 14 }, (_, index) => ({
    name: `help-how-to-topic-${String(index + 1)}`,
    source: '@agimon-ai/po-help',
    active: true,
  })),
  tools: [],
  diagnostics: [],
  packages: [],
  truncated: false,
});

const props = (overrides: Omit<Parameters<typeof toolMessagePropsFixture>[0], 'toolName'> & { toolName?: string }) =>
  toolMessagePropsFixture({ toolName: 'help_status', ...overrides }).props;

/* The card is collapsed until clicked and the renderer only screenshots, so open it from a mount ref. */
const openCard = (node: HTMLDivElement | null) =>
  node?.querySelector<HTMLButtonElement>('[data-testid="tool-expand"]')?.click();

function State({ caption, open = false, children }: { caption: string; open?: boolean; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-2" {...(open ? { ref: openCard } : {})}>
      <span className="text-2xs text-po-dim uppercase tracking-widest">{caption}</span>
      {children}
    </div>
  );
}

const meta = {
  title: 'Help/HelpStatusCard',
  component: HelpStatusCard,
  tags: ['style-system'],
};

export default meta;

function Cards() {
  return (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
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
      <State caption="expanded · long skill list, capped" open>
        <HelpStatusCard {...props({ output: MANY })} />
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
    </div>
  );
}

export const Playground = { render: () => <Cards /> };

/* The po-plugin preset pins light, so the dark scheme is applied to a wrapper the way the approval dock story does. */
export const Dark = {
  render: () => (
    <div ref={(node) => (node ? applyTheme(builtinTheme('po-nord-dark')!, node) : undefined)}>
      <Cards />
    </div>
  ),
};
