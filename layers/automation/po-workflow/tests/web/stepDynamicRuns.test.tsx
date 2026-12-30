// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

import { RUNNING_WORKFLOW } from '../../src/extensions/workspaces/sessions/(frontend)/_components/dynamicWorkflow.fixtures';
import { StepDynamicRuns } from '../../src/extensions/workspaces/sessions/(frontend)/_components/StepDynamicRuns';
import { dynamicWorkflows } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/dynamicWorkflowStore';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// The run graph measures its container; jsdom has no layout, so an inert observer is enough.
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
afterEach(() => dynamicWorkflows.reset());

it("holds the step session's channels and shows the runs its agent started under the step", async () => {
  const release = vi.fn();
  let receive: ((frame: Record<string, unknown>) => void) | undefined;
  const holdSessionChannels = vi.fn((_sessionId: string, listener?: (frame: Record<string, unknown>) => void) => {
    receive = listener;
    return release;
  });
  const openSession = vi.fn();
  const container = document.createElement('div');
  const root = createRoot(container);
  await act(async () =>
    root.render(createElement(StepDynamicRuns, { stepSessionId: 'step', holdSessionChannels, openSession })),
  );
  expect(holdSessionChannels).toHaveBeenCalledWith('step', expect.any(Function));
  // Nothing to show until the step session publishes a run.
  expect(container.querySelector('[data-testid="step-dynamic-runs"]')).toBeNull();

  // Another session's snapshot and an unrelated frame never land on this step.
  await act(async () => {
    receive?.({ type: 'workflow_runs', payload: {} });
    receive?.({
      type: 'dynamic_workflow_runs',
      payload: { version: 1, revision: 1, sessionId: 'other', runs: [RUNNING_WORKFLOW] },
    });
  });
  expect(container.querySelector('[data-testid="step-dynamic-runs"]')).toBeNull();

  await act(async () =>
    receive?.({
      type: 'dynamic_workflow_runs',
      payload: { version: 1, revision: 1, sessionId: 'step', runs: [RUNNING_WORKFLOW] },
    }),
  );
  // Folded, the step keeps the room for its conversation and says what ran.
  const toggle = container.querySelector<HTMLButtonElement>('[data-testid="step-dynamic-runs-toggle"]');
  expect(toggle?.getAttribute('aria-expanded')).toBe('false');
  expect(toggle?.textContent).toContain('1 dynamic run · 1 running');
  expect(container.querySelector('[data-testid="step-dynamic-runs"]')?.textContent).not.toContain(
    RUNNING_WORKFLOW.label,
  );
  await act(async () => toggle?.click());
  expect(toggle?.getAttribute('aria-expanded')).toBe('true');
  expect(container.querySelector('[data-testid="step-dynamic-runs"]')?.textContent).toContain(RUNNING_WORKFLOW.label);

  await act(async () => root.unmount());
  expect(release).toHaveBeenCalled();
});

it('offers unlinked-only snapshots and opens the exact child on its owning step, releasing on blur', async () => {
  const release = vi.fn();
  const openSession = vi.fn();
  const holdSessionChannels = vi.fn((_id: string, receive?: (frame: Record<string, unknown>) => void) => {
    receive?.({
      type: 'dynamic_workflow_runs',
      payload: {
        version: 1,
        revision: 2,
        sessionId: 'step',
        runs: [],
        unlinkedAgents: [{ runId: 'run-7f3a', status: 'running', session: true }],
      },
    });
    return release;
  });
  const container = document.createElement('div');
  const root = createRoot(container);
  const render = (visible: boolean) =>
    act(async () =>
      root.render(
        <StepDynamicRuns
          stepSessionId="step"
          openSession={openSession}
          holdSessionChannels={holdSessionChannels}
          surfaceVisible={visible}
        />,
      ),
    );
  await render(true);
  expect(container.textContent).toContain('Other agents in this session (1)');
  await act(async () => container.querySelector('button')!.click());
  await act(async () => container.querySelector<HTMLButtonElement>('details button')!.click());
  expect(openSession).toHaveBeenCalledWith('step', {
    transientTab: {
      version: 1,
      groupId: 'workflows',
      descriptor: { v: 1, kind: 'dynamic-workflow-agent', params: { runId: 'run-7f3a', session: true } },
    },
  });
  await render(false);
  expect(release).toHaveBeenCalledOnce();
  await act(async () => root.unmount());
});
