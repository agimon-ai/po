import { Badge } from '@agimon-ai/po-web-components';

import type { MetricsGroup } from '../../../../../types/webMetrics';
import { GroupBars } from './GroupBars';

const groups: MetricsGroup[] = [
  {
    key: 'provider/primary-model',
    totalTokens: 120000,
    inputTokens: 100000,
    outputTokens: 20000,
    issueCount: 0,
    failed: false,
  },
  {
    key: 'provider/a-long-model-name-that-needs-to-truncate-in-a-narrow-panel',
    totalTokens: 64000,
    inputTokens: 50000,
    outputTokens: 14000,
    issueCount: 12,
    failed: true,
  },
  { key: 'idle model', totalTokens: 0, inputTokens: 0, outputTokens: 0, issueCount: 0, failed: false },
];

const meta = {
  title: 'Metrics/GroupBars',
  component: GroupBars,
  tags: ['style-system'],
};

export default meta;

export const Playground = {
  render: () => (
    <div className="flex max-w-xl flex-col gap-6 bg-po-bg p-6">
      <section className="flex flex-col gap-2">
        <h2 className="text-sm text-po-hi">Interactive groups with a selected row</h2>
        <GroupBars groups={groups} focus={groups[1]!.key} onFocus={() => undefined} />
      </section>
      <section className="flex flex-col gap-2">
        <h2 className="text-sm text-po-hi">Read-only groups</h2>
        <GroupBars groups={groups} />
      </section>
    </div>
  ),
};

export const Empty = {
  render: () => (
    <div className="max-w-xl bg-po-bg p-6">
      <GroupBars groups={[]} />
    </div>
  ),
};

export const Unattributed = {
  render: () => (
    <div className="w-screen max-w-sm bg-po-bg p-4">
      <GroupBars
        groups={[
          { key: 'unknown', totalTokens: 178845, inputTokens: 25428, outputTokens: 969, issueCount: 1, failed: false },
        ]}
        totalTokens={178845}
        onFocus={() => undefined}
      />
    </div>
  ),
};
export const ManyGroups = {
  render: () => (
    <div className="w-screen max-w-sm bg-po-bg p-4">
      <GroupBars
        groups={Array.from({ length: 12 }, (_, i) => ({
          key: `session-hash-with-a-long-identifier-${i}`,
          totalTokens: 12000 - i * 1000,
          inputTokens: 0,
          outputTokens: 0,
          issueCount: i % 3,
          failed: false,
        }))}
        totalTokens={78000}
        onFocus={() => undefined}
      />
    </div>
  ),
};

export const LiveSessionKeyMatches = {
  render: () => (
    <div className="flex w-full max-w-xl flex-col gap-3 bg-po-bg p-6">
      <div className="flex flex-col gap-2 rounded-lg border border-po-border bg-po-panel p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="text-sm font-medium text-po-hi">Build fix</span>
            <Badge tone="green">Key match</Badge>
          </div>
          <span className="text-xs text-po-dim">54% of total</span>
        </div>
        <p className="text-xs text-po-dim">Live name matches this key · id_a1b2c3d4 · po-studio · idle</p>
        <div className="h-2 w-full overflow-hidden rounded-full bg-po-bg">
          <div className="h-full w-1/2 bg-po-blue" />
        </div>
      </div>
      <div className="flex flex-col gap-2 rounded-lg border border-po-border bg-po-panel p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-mono text-sm text-po-hi">id_deadbeef</span>
          <span className="text-xs text-po-dim">22% of total</span>
        </div>
        <p className="text-xs text-po-dim">Multiple live sessions match this key (name omitted)</p>
      </div>
      <div className="flex flex-col gap-2 rounded-lg border border-po-border bg-po-panel p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-mono text-sm text-po-hi">id_00ff1122</span>
          <span className="text-xs text-po-dim">12% of total</span>
        </div>
        <p className="text-xs text-po-dim">Ended or other session</p>
      </div>
    </div>
  ),
};
