import type { MetricsBucket } from '../../../../../types/webMetrics';
import { TimelineChart } from './TimelineChart';

const buckets: MetricsBucket[] = [12000, 36000, 0, 18000, 54000, 27000, 9000].map((totalTokens, index) => ({
  label: `2026-09-${String(index + 1).padStart(2, '0')}`,
  totalTokens,
  inputTokens: totalTokens * 0.75,
  outputTokens: totalTokens * 0.25,
}));

const meta = {
  title: 'Metrics/TimelineChart',
  component: TimelineChart,
  tags: ['style-system'],
};

export default meta;

export const Playground = {
  render: () => (
    <div className="flex max-w-2xl flex-col gap-6 bg-po-bg p-6">
      <section className="flex flex-col gap-2">
        <h2 className="text-sm text-po-hi">Daily usage, including an inactive day</h2>
        <TimelineChart buckets={buckets} bucketUnit="day" />
      </section>
      <section className="flex flex-col gap-2">
        <h2 className="text-sm text-po-hi">One bucket</h2>
        <TimelineChart buckets={buckets.slice(0, 1)} bucketUnit="day" />
      </section>
      <section className="flex flex-col gap-2">
        <h2 className="text-sm text-po-hi">No usage</h2>
        <TimelineChart
          buckets={buckets.map((bucket) => ({ ...bucket, totalTokens: 0, inputTokens: 0, outputTokens: 0 }))}
        />
      </section>
    </div>
  ),
};

export const Empty = {
  render: () => (
    <div className="max-w-2xl bg-po-bg p-6">
      <TimelineChart buckets={[]} />
    </div>
  ),
};

export const MultiBucketRoving = {
  render: () => (
    <div className="flex max-w-2xl flex-col gap-3 bg-po-bg p-6">
      <TimelineChart buckets={buckets} bucketUnit="day" />
      <details open className="rounded-md border border-po-border bg-po-panel p-3 text-xs text-po-dim">
        <summary className="cursor-pointer font-medium text-po-hi">
          Timeline table (Bucket, Total, Input, Output)
        </summary>
        <table className="mt-2 w-full text-left">
          <thead>
            <tr className="border-b border-po-border text-po-dim">
              <th className="py-1">Bucket</th>
              <th className="py-1 text-right">Total</th>
              <th className="py-1 text-right">Input</th>
              <th className="py-1 text-right">Output</th>
            </tr>
          </thead>
          <tbody>
            {buckets.slice(0, 3).map((b) => (
              <tr key={b.label} className="border-b border-po-border/50 text-po-hi">
                <td className="py-1 font-mono">{b.label}</td>
                <td className="py-1 text-right">{b.totalTokens.toLocaleString()}</td>
                <td className="py-1 text-right">{b.inputTokens.toLocaleString()}</td>
                <td className="py-1 text-right">{b.outputTokens.toLocaleString()}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </div>
  ),
};

export const PartialTimeline = {
  render: () => (
    <div className="flex max-w-2xl flex-col gap-3 bg-po-bg p-6">
      <p className="rounded-md border border-po-edge-yellow bg-po-tint-yellow px-3 py-2 text-xs text-po-yellow">
        Showing the earliest 1,000 timeline buckets recorded in this window. Earlier or later buckets beyond the cap are
        not drawn.
      </p>
      <TimelineChart buckets={buckets} bucketUnit="week" />
    </div>
  ),
};

export const SingleBucket = {
  render: () => (
    <div className="flex max-w-2xl flex-col gap-3 bg-po-bg p-6">
      <TimelineChart buckets={buckets.slice(0, 1)} bucketUnit="day" />
    </div>
  ),
};

export const Mobile390 = {
  render: () => (
    <div className="w-[390px] max-w-full bg-po-bg p-4">
      <TimelineChart buckets={buckets} bucketUnit="day" />
    </div>
  ),
};
