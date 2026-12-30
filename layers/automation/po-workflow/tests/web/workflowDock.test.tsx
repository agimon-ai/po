// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

import {
  failed,
  running,
  waiting,
} from '../../src/extensions/workspaces/sessions/(frontend)/dock/_components/workflowDock.fixtures';
import {
  WorkflowDockView,
  WorkflowJobTree,
} from '../../src/extensions/workspaces/sessions/(frontend)/dock/_components/WorkflowDockPanel';
import type { WorkflowRunView } from '../../src/types/webWorkflows';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const run: WorkflowRunView = {
  ...running,
  jobs: [
    { name: 'build', phase: 'job', status: 'completed', steps: [{ name: 'parent step', status: 'completed' }] },
    ...['one', 'two'].map((id) => ({
      name: `review:${id}`,
      phase: 'job' as const,
      status: 'failed' as const,
      steps: [{ name: 'check', status: 'failed' as const, reason: `failure ${id}` }],
    })),
  ],
  children: [
    {
      lead: 'build',
      continuations: 0,
      maxContinuations: 3,
      criteria: [],
      invocations: ['one', 'two'].map((id) => ({
        job: 'review',
        invocationId: id,
        state: 'failed',
        sessionIds: [],
        startedAt: running.startedAt,
      })),
    },
  ],
};

it('shows a run parked on approval as waiting, in rose, with no failure or recover wording', async () => {
  const container = document.createElement('div');
  const root = createRoot(container);
  const noop = (): void => undefined;
  await act(async () =>
    root.render(
      createElement(WorkflowDockView, {
        runs: [waiting],
        run: waiting,
        sessionId: 'workflow-dock',
        onSelectRun: noop,
        onOpenStep: noop,
        onDeleted: noop,
      }),
    ),
  );
  expect(container.querySelector('[data-testid="workflow-dock-state"]')?.getAttribute('data-run-state')).toBe(
    'waiting',
  );
  const banner = container.querySelector('[data-testid="workflow-dock-attention"]')!;
  expect(banner.getAttribute('data-attention')).toBe('waiting');
  expect(banner.className).toContain('border-po-edge-magenta');
  expect(banner.textContent).toContain('step "Gate" is waiting for your approval');
  expect(banner.textContent).toContain('it carries on once you answer');
  expect(container.textContent).not.toMatch(/failed|recover/);
  await act(async () => root.unmount());
});
it('nests repeated invocations, counts only roots and routes exact parent and child step identities', async () => {
  const container = document.createElement('div');
  const root = createRoot(container);
  const onOpenStep = vi.fn();
  await act(async () => root.render(createElement(WorkflowJobTree, { run, onOpenStep })));
  expect(container.textContent).toContain('Jobs1/1');
  const children = container.querySelector('[aria-label="Child jobs of build"]')!;
  expect(children.querySelectorAll('[data-child-invocation]')).toHaveLength(2);
  expect(children.textContent).toContain('failure one');
  expect(children.textContent).toContain('failure two');
  for (const button of container.querySelectorAll<HTMLButtonElement>('[data-step-status]')) {
    await act(async () => button.click());
  }
  expect(onOpenStep.mock.calls).toEqual([
    ['build', 'parent step'],
    ['review:one', 'check'],
    ['review:two', 'check'],
  ]);
  const parent = container.querySelector<HTMLButtonElement>('[data-testid="job-row-build"]')!;
  await act(async () => parent.click());
  expect(parent.getAttribute('aria-expanded')).toBe('false');
  expect(container.querySelector('[data-child-invocation]')).toBeNull();
  await act(async () => parent.click());
  const child = container.querySelector<HTMLButtonElement>('[data-testid="job-row-review:one"]')!;
  await act(async () => child.click());
  expect(child.getAttribute('aria-expanded')).toBe('false');
  expect(container.textContent).not.toContain('failure one');
  expect(container.textContent).toContain('failure two');
  await act(async () => root.unmount());
});

it('retains cyclic ownership evidence without dropping progress or recursing forever', async () => {
  const container = document.createElement('div');
  const root = createRoot(container);
  const cyclic: WorkflowRunView = {
    ...run,
    children: run.children![0]!.invocations.map((child, index) => ({
      ...run.children![0]!,
      lead: index === 0 ? 'review:two' : 'review:one',
      invocations: [child],
    })),
  };
  await act(async () => root.render(createElement(WorkflowJobTree, { run: cyclic, onOpenStep: vi.fn() })));
  expect(container.textContent).toContain('Jobs1/1');
  expect(container.textContent).toContain('Cyclic child ownership');
  expect(container.textContent).toContain('failure one');
  expect(container.textContent).toContain('failure two');
  await act(async () => root.unmount());
});

it('keeps missing progress, orphan ownership and corrupt journal evidence visible', async () => {
  const container = document.createElement('div');
  const root = createRoot(container);
  const orphan: WorkflowRunView = {
    ...run,
    jobs: [run.jobs[0]!, run.jobs[1]!, { ...run.jobs[2]!, name: 'legitimate:root' }],
    children: [
      run.children![0]!,
      {
        ...run.children![0]!,
        lead: 'missing',
        invocations: [
          {
            ...run.children![0]!.invocations[0]!,
            invocationId: 'orphan',
            error: 'child interrupted',
          },
        ],
      },
    ],
    childStatusErrors: [{ lead: 'build', message: 'Corrupt journal' }],
  };
  await act(async () => root.render(createElement(WorkflowJobTree, { run: orphan, onOpenStep: vi.fn() })));
  expect(container.textContent).toContain('review:two: Failed. No progress recorded.');
  expect(container.textContent).toContain('Unattached child review:orphan: parent missing');
  expect(container.textContent).toContain('child interrupted');
  expect(container.querySelector('[data-testid="job-row-legitimate:root"]')).not.toBeNull();
  expect(container.textContent).toContain('Incomplete child hierarchy');
  expect(container.textContent).toContain('Child journal (build): Corrupt journal');
  expect(container.textContent).toContain('Jobs1/2');
  await act(async () => root.unmount());
});

it('offers Stop confirmation and Review approval on a waiting run, and 1-click recover on a failed run', async () => {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const noop = (): void => undefined;
  const onReviewApproval = vi.fn();
  const onRecover = vi.fn();
  const onOpenStep = vi.fn();

  await act(async () =>
    root.render(
      createElement(WorkflowDockView, {
        runs: [waiting],
        run: waiting,
        sessionId: 'workflow-dock',
        canControl: true,
        onSelectRun: noop,
        onOpenStep,
        onDeleted: noop,
        onReviewApproval,
      }),
    ),
  );
  expect(container.querySelector('[data-testid="delete-workflow"]')).toBeNull();
  const reviewBtn = container.querySelector<HTMLButtonElement>('[data-testid="workflow-dock-review-approval"]')!;
  expect(reviewBtn).not.toBeNull();
  await act(async () => reviewBtn.click());
  expect(onReviewApproval).toHaveBeenCalledOnce();

  const stopBtn = container.querySelector<HTMLButtonElement>('[data-testid="stop-workflow"]')!;
  expect(stopBtn).not.toBeNull();
  await act(async () => stopBtn.click());
  const dialog = document.body.querySelector('[data-testid="stop-workflow-dialog"]')!;
  expect(dialog).not.toBeNull();
  expect(dialog.textContent).toContain('Stop waiting workflow?');
  expect(dialog.textContent).toContain('Stop and withdraw approval');
  await act(async () =>
    document.body.querySelector<HTMLButtonElement>('[data-testid="stop-workflow-cancel"]')!.click(),
  );
  expect(document.body.querySelector('[data-testid="stop-workflow-dialog"]')).toBeNull();

  await act(async () =>
    root.render(
      createElement(WorkflowDockView, {
        runs: [failed],
        run: failed,
        sessionId: 'workflow-dock',
        canControl: true,
        onSelectRun: noop,
        onOpenStep,
        onDeleted: noop,
        onRecover,
      }),
    ),
  );
  const recoverBtn = container.querySelector<HTMLButtonElement>('[data-testid="workflow-dock-recover"]')!;
  expect(recoverBtn).not.toBeNull();
  await act(async () => recoverBtn.click());
  expect(onRecover).toHaveBeenCalledOnce();

  const inspectBtn = container.querySelector<HTMLButtonElement>('[data-testid="workflow-dock-inspect-failed"]')!;
  expect(inspectBtn).not.toBeNull();
  await act(async () => inspectBtn.click());
  expect(onOpenStep).toHaveBeenCalledWith('test', 'e2e');

  await act(async () => root.unmount());
  container.remove();
});

it('renders persisted description, jobProgress, scrollable prompt, and hides controls when read-only', async () => {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const described = {
    runKey: 'release-1',
    workspace: 'po',
    displayName: 'release-1',
    workflowName: 'Release pipeline',
    workflowDescription: 'Builds and publishes release artifacts.',
    workflowPath: '/repo/release.workflow.yml',
    prompt: 'Ship v2.4 with changelog.',
    jobProgress: { settled: 2, completed: 2, failed: 0, total: 3, plannedJobs: 3 },
    stage: 'running' as const,
    executionState: 'paused' as const,
    startedAt: '2026-01-01T00:00:00.000Z',
    jobs: [],
  };
  try {
    await act(async () =>
      root.render(
        createElement(WorkflowDockView, {
          runs: [described],
          run: described,
          sessionId: 'workflow-dock',
          canControl: false,
          onSelectRun: () => undefined,
          onOpenStep: () => undefined,
          onDeleted: () => undefined,
        }),
      ),
    );
    expect(container.querySelector('[data-testid="workflow-dock-description"]')?.textContent).toContain(
      'Builds and publishes release artifacts.',
    );
    expect(container.querySelector('[data-testid="workflow-dock-job-progress"]')?.textContent).toBe('2/3');
    expect(container.querySelector('[data-testid="workflow-dock-prompt"]')?.textContent).toContain(
      'Ship v2.4 with changelog.',
    );
    expect(container.querySelector('[data-testid="stop-workflow"]')).toBeNull();
    expect(container.querySelector('[data-testid="workflow-dock-readonly-note"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
