import { applyTheme, builtinTheme } from '@agimon-ai/po-theme';
/*
 * Plain CSF objects: the style-system renderer parses this file statically and
 * mounts the exported `render`, so no Storybook runtime is imported and the
 * default export is a bare `const meta`. The fixtures are the JSON the tool
 * really returns, which the card lays out rather than printing; the states
 * mirror ComputerExecToolCard.native.stories.tsx.
 */
import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import type { ReactNode } from 'react';

import { computerExecToolName } from '../_lib/computerExecToolRender';
import { ComputerExecToolCard } from './ComputerExecToolCard';

const props = (overrides: Omit<Parameters<typeof toolMessagePropsFixture>[0], 'toolName'>) =>
  toolMessagePropsFixture({ toolName: computerExecToolName, ...overrides }).props;

const text = (value: string) => ({
  content: [{ type: 'text', text: value }],
  details: null,
});

/** The final window as the desktop helper reports it. */
const OBSERVATION = {
  runId: 'run_7f3a',
  snapshotId: 'snap_0193',
  targetGeneration: 'gen_4',
  applicationName: 'Numbers',
  bundleId: 'com.apple.iWork.Numbers',
  windowTitle: 'Quarterly report, Acme Holdings 2026',
  elements: [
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
  ],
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
  observation: OBSERVATION,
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

/** A failed run's real answer: JSON naming the error and how far it got. */
const FAILURE = JSON.stringify({
  error: 'The element e7 is no longer in the window.',
  completedActions: 2,
  outcomeUncertain: true,
});

const script = { scriptPath: 'scripts/export-report.ts' };
/* A deep path: the folder truncates first, so the script name stays whole. */
const deepScript = {
  scriptPath:
    'workspace/automation/computer-use/reports/quarterly/finance/acme-holdings/archive/2026/export-quarterly-report.ts',
};

/* Opens the card once it mounts, so the render shows the expanded body. */
const openCard = (node: HTMLDivElement | null) => {
  const toggle = node?.querySelector<HTMLButtonElement>('[data-testid="tool-expand"][aria-expanded="false"]');
  toggle?.click();
};

function State({ caption, open = false, children }: { caption: string; open?: boolean; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-2" ref={open ? openCard : undefined}>
      <span className="text-2xs text-po-dim uppercase tracking-widest">{caption}</span>
      {children}
    </div>
  );
}

function Cards() {
  return (
    <div className="flex w-180 flex-col gap-6 bg-po-bg p-6">
      <State caption="collapsed · figures, result, first logs, final window">
        <ComputerExecToolCard {...props({ args: script, result: RUN })} />
      </State>
      <State caption="running · deep path keeps the script name">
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
    </div>
  );
}

const meta = {
  title: 'ComputerUse/ComputerExecToolCard',
  component: ComputerExecToolCard,
  tags: ['style-system'],
};

export default meta;

export const Playground = { render: () => <Cards /> };

export const Dark = {
  render: () => (
    <div ref={(node) => (node ? applyTheme(builtinTheme('po-nord-dark')!, node) : undefined)}>
      <Cards />
    </div>
  ),
};
