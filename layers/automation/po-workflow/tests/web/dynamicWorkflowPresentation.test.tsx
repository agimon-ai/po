// @vitest-environment jsdom
import { formatMessage } from '@agimon-ai/po-core/locale';
import { registerLocaleCatalog, setLocale } from '@agimon-ai/po-core/web';
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  FIXTURE_NOW,
  MIXED_WORKFLOW,
  RUNNING_WORKFLOW,
  STOPPED_WORKFLOW,
} from '../../src/extensions/workspaces/sessions/(frontend)/_components/dynamicWorkflow.fixtures';
import {
  DynamicWorkflowPanel,
  dynamicWorkflowTab,
  workflowAgentTab,
} from '../../src/extensions/workspaces/sessions/(frontend)/_components/DynamicWorkflowPanel';
import {
  workflowDuration,
  workflowGraph,
  stepRunsSummary,
} from '../../src/extensions/workspaces/sessions/(frontend)/_components/dynamicWorkflowPresentation';
import {
  WorkflowNode,
  DynamicWorkflowActivity,
  DynamicWorkflowView,
} from '../../src/extensions/workspaces/sessions/(frontend)/_components/DynamicWorkflowView';
import {
  dynamicWorkflows,
  dynamicWorkflowRunsChannel,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/dynamicWorkflowStore';
import { formatRunDuration } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/runDuration';
import workflowsActivityGroup from '../../src/extensions/workspaces/sessions/(frontend)/activity-group/workflows.web';
import { WorkflowsActivitySection } from '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/WorkflowsActivitySection';

// React Flow mounts nodes only after layout. Exercise the actual workflow node renderer
// separately from the viewport, rather than treating an empty SSR canvas as node evidence.
function renderedNodes(run: typeof RUNNING_WORKFLOW) {
  return workflowGraph(run, t)
    .nodes.map((node) =>
      renderToStaticMarkup(
        <WorkflowNode data={node.data} labels={new Map()} now={FIXTURE_NOW} expanded={[]} onOpenAgent={vi.fn()} />,
      ),
    )
    .join('');
}
beforeEach(() => dynamicWorkflows.reset());

describe('web workflow wiring', () => {
  it('lights the Workflows group while a dynamic workflow of the session runs', () => {
    const activity = workflowsActivityGroup;
    expect(activity.activeSource?.isActive('s')).toBe(false);
    const listener = vi.fn();
    const stop = activity.activeSource!.subscribe(listener);
    dynamicWorkflowRunsChannel.apply('s', { version: 1, revision: 1, sessionId: 's', runs: [RUNNING_WORKFLOW] });
    expect(activity.activeSource?.isActive('s')).toBe(true);
    expect(listener).toHaveBeenCalled();
    stop();
    expect(dynamicWorkflowTab()).toEqual({
      id: 'dynamic-workflow-runs',
      label: 'Dynamic workflows',
      panel: DynamicWorkflowPanel,
      retainComposer: true,
    });
  });

  it('summarises a step fan-out in one line, failures counted apart', () => {
    expect(stepRunsSummary([RUNNING_WORKFLOW], t)).toEqual({ text: '1 dynamic run · 1 running', failed: 0 });
    expect(stepRunsSummary([MIXED_WORKFLOW, STOPPED_WORKFLOW], t)).toEqual({ text: '2 dynamic runs', failed: 1 });
  });

  it('opens the stable temporary tab from the card and routes each transcript to the host', async () => {
    const onOpen = vi.fn();
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const container = document.createElement('div');
    const root = createRoot(container);
    await act(async () => root.render(<DynamicWorkflowActivity runs={[]} onOpen={onOpen} />));
    await act(async () => container.querySelector('button')!.click());
    await act(async () => root.unmount());
    expect(onOpen).toHaveBeenCalledOnce();
    const tab = workflowAgentTab('child/a?b');
    expect(tab.id).toBe('dynamic-workflow-agent-thread-child%2Fa%3Fb');
    expect(workflowAgentTab('child/a?b').id).toBe(tab.id);
    expect(workflowAgentTab('different').id).not.toBe(tab.id);
    const renderThread = vi.fn(() => 'Live child transcript');
    const props = { ...slotPropsFixture().props, renderThread };
    const Panel = tab.panel;
    expect(renderToStaticMarkup(<Panel {...props} />)).toContain('Live child transcript');
    expect(renderThread).toHaveBeenCalledWith('child/a?b');
  });

  it('renders the real store in the Workflows card and the tab, not a story fixture', () => {
    const props = slotPropsFixture({ sessionId: 's' }).props;
    expect(renderToStaticMarkup(<WorkflowsActivitySection {...props} />)).toContain('Idle');
    expect(renderToStaticMarkup(<DynamicWorkflowPanel {...props} />)).toContain('No workflows yet');
    const run = { ...RUNNING_WORKFLOW, label: 'Actual server label' };
    dynamicWorkflowRunsChannel.apply('s', { version: 1, revision: 2, sessionId: 's', runs: [run] });
    const card = renderToStaticMarkup(<WorkflowsActivitySection {...props} />);
    expect(card).toContain('Actual server label');
    expect(card).not.toContain('Idle');
    expect(renderToStaticMarkup(<DynamicWorkflowPanel {...props} />)).toContain('Actual server label');
  });
});

describe('workflow presentation states', () => {
  it('translates progress accessibility copy while preserving the workflow label', () => {
    const unregister = registerLocaleCatalog('zh-CN', {
      'workflow.ui.progressCounts': '已完成 {done} 项，运行中 {running} 项，共 {total} 项',
    });
    setLocale('zh-CN');
    try {
      const html = renderToStaticMarkup(
        <DynamicWorkflowActivity runs={[{ ...RUNNING_WORKFLOW, label: 'Customer workflow' }]} onOpen={vi.fn()} />,
      );
      expect(html).toContain('Customer workflow');
      expect(html).toMatch(/aria-label="已完成 \d+ 项，运行中 \d+ 项，共 \d+ 项"/);
      expect(html).not.toContain('done,');
    } finally {
      setLocale('en');
      unregister();
    }
  });
  it('renders a read-only graph with foreach item triggers and viewport controls', () => {
    const html = renderToStaticMarkup(
      <DynamicWorkflowView runs={[RUNNING_WORKFLOW]} now={FIXTURE_NOW} onOpenAgent={vi.fn()} />,
    );
    expect(html).toContain('react-flow');
    const nodes = renderedNodes(RUNNING_WORKFLOW);
    expect(nodes).toContain('gather-sources');
    expect(nodes).toContain('fetch-prices');
    expect(nodes).toContain('6 items · up to 3 at once');
    expect(nodes).toContain('Asset 2, Running');
    expect(nodes).toContain('aria-haspopup="dialog"');
    expect(nodes).toContain('Branch');
    expect(html).toContain('Zoom In');
    expect(html).toContain('Fit View');
    expect(html).not.toContain('react-flow__minimap');
    // Radix portals and React Flow edges need a browser, SSR is not popover acceptance.
  });

  it('hides raw reasons while real failures remain red and announced', () => {
    const stopped = structuredClone(STOPPED_WORKFLOW);
    stopped.error = 'Stopped intentionally';
    const phase = stopped.groups[0]!.items[0]!.phases[0]!;
    phase.status = 'stopped';
    phase.error = 'Phase was cancelled';
    const html = renderToStaticMarkup(
      <DynamicWorkflowView
        runs={[stopped]}
        now={FIXTURE_NOW}
        defaultExpandedKeys={[stopped.groups[0]!.items[0]!.key]}
        onOpenAgent={vi.fn()}
      />,
    );
    expect(html).not.toContain('Stopped intentionally');
    expect(html).not.toContain('Phase was cancelled');
    expect(html).not.toContain('text-po-red');
    expect(html).not.toContain('role="alert"');
    const failed = { ...stopped, status: 'failed' as const, error: 'Real failure' };
    const failedHtml = renderToStaticMarkup(
      <DynamicWorkflowView runs={[failed]} now={FIXTURE_NOW} onOpenAgent={vi.fn()} />,
    );
    expect(failedHtml).not.toContain('Real failure');
    expect(failedHtml).toContain('finish this workflow run.');
    expect(failedHtml).toContain('text-po-red');
    expect(failedHtml).toContain('role="alert"');
    const disconnected = renderToStaticMarkup(
      <DynamicWorkflowView runs={[MIXED_WORKFLOW]} now={FIXTURE_NOW} connected={false} onOpenAgent={vi.fn()} />,
    );
    expect(disconnected).toContain('Connection paused.');
    expect(disconnected).toContain(MIXED_WORKFLOW.label);
  });

  it('renders failed progress segment, accessible counts, and an interactive +N more overflow trigger', () => {
    const activityHtml = renderToStaticMarkup(<DynamicWorkflowActivity runs={[MIXED_WORKFLOW]} onOpen={vi.fn()} />);
    expect(activityHtml).toContain('bg-po-red');
    expect(activityHtml).toContain('role="img"');
    expect(activityHtml).toMatch(/aria-label="[^"]*failed[^"]*total"/);

    // 26 items triggers the "+2 more" interactive popover button (MAX_GRAPH_ITEM_CELLS = 24).
    const big = structuredClone(RUNNING_WORKFLOW);
    const group = big.groups[1]!;
    while (group.items.length < 26) {
      const idx = group.items.length;
      group.items.push({
        key: `item-${idx + 1}`,
        index: idx,
        label: `Asset ${idx + 1}`,
        status: 'pending',
        phases: [
          {
            key: `p-${idx + 1}`,
            label: 'Fetch',
            status: 'pending',
            executionStatus: 'pending',
            agents: [],
          },
        ],
      });
    }
    group.total = 26;
    const bigHtml = renderToStaticMarkup(<DynamicWorkflowView runs={[big]} now={FIXTURE_NOW} onOpenAgent={vi.fn()} />);
    expect(renderedNodes(big)).toContain(`data-testid="dynamic-group-more-${group.key}"`);
    expect(renderedNodes(big)).toContain('+2 more');
    expect(bigHtml).toContain('Started ');
  });
});
const t = (_key: string, english: string, vars?: Readonly<Record<string, string | number>>) =>
  formatMessage(english, vars);

describe('localized duration and generated fallback labels', () => {
  const translated = (key: string, english: string, vars?: Readonly<Record<string, string | number>>) =>
    `${key}:${formatMessage(english, vars)}`;

  it('localizes minute and second precision, keeping default English formatting', () => {
    expect(formatRunDuration(0, translated)).toBe('workflow.duration.lessThanMinute:<1m');
    expect(formatRunDuration(120_000, translated)).toBe('workflow.duration.minutes:2m');
    expect(formatRunDuration(3_660_000, translated)).toBe('workflow.duration.hoursMinutes:1h 01m');
    expect(formatRunDuration(3_660_000)).toBe('1h 01m');
    expect(workflowDuration(undefined, undefined, 0, translated)).toBe('workflow.artifacts.pending:Not started');
    expect(workflowDuration(0, 59_000, 0, translated)).toBe('workflow.duration.seconds:59s');
    expect(workflowDuration(0, 61_000, 0, translated)).toBe('workflow.duration.minutesSeconds:1m 1s');
    expect(workflowDuration(0, 61_000)).toBe('1m 1s');
  });

  it('translates generated branch labels without changing authored labels or run data', () => {
    const before = structuredClone(RUNNING_WORKFLOW);
    const graph = workflowGraph(RUNNING_WORKFLOW, translated);
    expect(graph.nodes.find((node) => node.data.kind === 'branch')?.data.label).toBe('workflow.extra.branch:Branch');
    expect(graph.nodes.find((node) => node.id.endsWith(':plan'))?.data.label).toBe(
      workflowGraph(RUNNING_WORKFLOW).nodes.find((node) => node.id.endsWith(':plan'))?.data.label,
    );
    expect(RUNNING_WORKFLOW).toEqual(before);
  });
});
