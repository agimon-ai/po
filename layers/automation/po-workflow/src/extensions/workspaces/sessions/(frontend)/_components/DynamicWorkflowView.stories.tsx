import { builtinTheme, themeCssText } from '@agimon-ai/po-theme';
import { useState } from 'react';

import type { DynamicWorkflowRun } from '../../../../../types/dynamicWorkflow';
import {
  FIXTURE_NOW,
  LONG_LABEL_WORKFLOW,
  MIXED_WORKFLOW,
  RUNNING_WORKFLOW,
  STOPPED_WORKFLOW,
} from './dynamicWorkflow.fixtures';
import { DynamicWorkflowActivity, DynamicWorkflowView } from './DynamicWorkflowView';

function Target({
  run,
  expanded = [],
  connected = true,
  scheme = 'light',
}: {
  run?: DynamicWorkflowRun;
  expanded?: string[];
  connected?: boolean;
  scheme?: 'light' | 'dark';
}) {
  const [transcript, setTranscript] = useState<string | null>(null);
  const [opened, setOpened] = useState(false);
  const runs = run ? [run] : [];
  return (
    <div className="min-h-screen w-screen bg-po-bg p-6 font-sans text-po-text">
      <style>{themeCssText(builtinTheme(scheme === 'dark' ? 'po-nord-dark' : 'po-one-light')!)}</style>
      <div className="mb-6 max-w-sm rounded-md border border-po-border bg-po-rail p-2">
        <h2 className="px-3 pt-2 text-lg font-semibold text-po-hi">Dynamic workflow</h2>
        <DynamicWorkflowActivity
          runs={run === RUNNING_WORKFLOW ? [run, MIXED_WORKFLOW] : runs}
          connected={connected}
          onOpen={() => setOpened(true)}
        />
      </div>
      <div className="max-w-3xl overflow-hidden rounded-md border border-po-border">
        <h1 className="border-b border-po-border bg-po-rail px-4 py-3 text-lg font-semibold text-po-hi">
          Dynamic workflows
        </h1>
        <DynamicWorkflowView
          runs={runs}
          now={FIXTURE_NOW}
          connected={connected}
          defaultExpandedKeys={expanded}
          onOpenAgent={setTranscript}
        />
      </div>
      {opened && (
        <output className="mt-3 block text-sm text-po-dim">
          The Activity card opened the workflows tab shown above.
        </output>
      )}
      {transcript && (
        <aside
          aria-label="Agent transcript preview"
          className="mt-4 max-w-3xl rounded-md border border-po-border bg-po-rail p-4"
        >
          <h2 className="text-base font-semibold text-po-hi">Agent transcript</h2>
          <p className="text-sm text-po-dim">The host opens the live agent conversation in a temporary tab.</p>
          <p className="mt-2 break-all font-mono text-sm text-po-text">{transcript}</p>
        </aside>
      )}
    </div>
  );
}

const meta = {
  title: 'Dynamic workflow/Runs',
  component: DynamicWorkflowView,
  tags: ['style-system', 'mockup', 'web'],
};
export default meta;

export const Playground = { render: () => <Target run={RUNNING_WORKFLOW} /> };
export const Idle = { render: () => <Target /> };
export const Running = { render: () => <Target run={RUNNING_WORKFLOW} /> };
export const RunningDark = { render: () => <Target run={RUNNING_WORKFLOW} scheme="dark" /> };
export const MixedOutcomes = { render: () => <Target run={MIXED_WORKFLOW} /> };
export const MixedOutcomesDark = { render: () => <Target run={MIXED_WORKFLOW} scheme="dark" /> };
export const Stopped = { render: () => <Target run={STOPPED_WORKFLOW} /> };
export const ExpandedWithTranscript = { render: () => <Target run={RUNNING_WORKFLOW} expanded={['asset-1']} /> };
export const ExpandedWithTranscriptDark = {
  render: () => <Target run={RUNNING_WORKFLOW} expanded={['asset-1']} scheme="dark" />,
};
export const LongLabels = { render: () => <Target run={LONG_LABEL_WORKFLOW} /> };
export const Disconnected = { render: () => <Target run={RUNNING_WORKFLOW} connected={false} /> };

const OVERFLOW_WORKFLOW: DynamicWorkflowRun = {
  ...RUNNING_WORKFLOW,
  key: 'asset-research-overflow',
  label: 'Research 30 assets (overflow cap)',
  groups: [
    RUNNING_WORKFLOW.groups[0]!,
    {
      ...RUNNING_WORKFLOW.groups[1]!,
      total: 30,
      counts: { pending: 10, running: 4, completed: 14, failed: 2, stopped: 0, skipped: 0 },
      items: Array.from({ length: 30 }, (_, index) => {
        const base = RUNNING_WORKFLOW.groups[1]!.items[index % RUNNING_WORKFLOW.groups[1]!.items.length]!;
        const status = index < 14 ? 'completed' : index < 16 ? 'failed' : index < 20 ? 'running' : 'pending';
        return {
          ...base,
          key: `asset-${index}`,
          label: `Asset ${index + 1}`,
          index,
          status,
        };
      }),
    },
  ],
};

export const OverflowGroup = { render: () => <Target run={OVERFLOW_WORKFLOW} /> };
export const OverflowGroupDark = { render: () => <Target run={OVERFLOW_WORKFLOW} scheme="dark" /> };
