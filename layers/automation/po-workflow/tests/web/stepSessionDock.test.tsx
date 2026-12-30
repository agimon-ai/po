// @vitest-environment jsdom
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

import workflowFace from '../../src/extensions/workspaces/(frontend)/dock/workflow.web';
import { stepTerminalTab } from '../../src/extensions/workspaces/sessions/(frontend)/_components/StepTerminalPanel';
import { focusRun, workflows } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/workflowsStore';
import { running } from '../../src/extensions/workspaces/sessions/(frontend)/dock/_components/workflowDock.fixtures';
import { WorkflowDockPanel } from '../../src/extensions/workspaces/sessions/(frontend)/dock/_components/WorkflowDockPanel';
import { StepParentFill } from '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/StepParentFill';
import { STEP_SESSION_PROVENANCE } from '../../src/types/webWorkflows';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const roots: Array<ReturnType<typeof createRoot>> = [];

afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  workflows.reset();
  document.body.innerHTML = '';
});

function mount(sessionId: string) {
  const fixture = slotPropsFixture({ sessionId });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  roots.push(root);
  act(() => root.render(createElement(WorkflowDockPanel, fixture.props)));
  return { host, fixture };
}

it('shows a step session the run it belongs to, read-only, with its own step marked', () => {
  // `running` lists `step-1` as the session of build › edit token.ts.
  workflows.update('step-1', (current) => ({ ...current, parentRuns: [running] }));
  const visibility = (workflowFace as { visibility: { isVisible(id: string | null): boolean } }).visibility;
  expect(visibility.isVisible('step-1')).toBe(true);
  expect(visibility.isVisible('someone-else')).toBe(false);

  const { host, fixture } = mount('step-1');
  const here = host.querySelector('[data-here="true"]');
  expect(here?.getAttribute('data-testid')).toBe('step-row-edit token.ts');
  expect(here?.textContent).toContain('You are here');
  expect(host.querySelector('[data-testid="stop-workflow"]')).toBeNull();
  expect(host.querySelector('[data-testid="workflow-dock-viewer-note"]')).not.toBeNull();

  // A sibling agent step opens its own session; a command step keeps its terminal tab.
  act(() => (host.querySelector('[data-testid="step-row-edit session.ts"]') as HTMLButtonElement).click());
  expect(fixture.actions).toContainEqual({ action: 'openSession', target: 'step-2' });
  act(() => (host.querySelector('[data-testid="step-row-typecheck"]') as HTMLButtonElement).click());
  expect(fixture.actions.filter((entry) => entry.action === 'openTransientTab')).toHaveLength(1);
});

it('keeps the owner on its own run with its controls', () => {
  workflows.update('workflow-dock', (current) => ({ ...current, runs: [running] }));
  const { host } = mount('workflow-dock');
  expect(host.querySelector('[data-here="true"]')).toBeNull();
  expect(host.querySelector('[data-testid="stop-workflow"]')).not.toBeNull();
});

it('renders StepParentFill with run status badge, verified dockFace jump, fallback label, and null for po-session children', () => {
  const heldSessions: string[] = [];
  const openCalls: Array<{ id: string; options?: { destination?: string; dockFace?: string } }> = [];
  const baseProps = {
    ...slotPropsFixture({ sessionId: 'step-1' }).props,
    sessionContext: { sessionId: 'step-1', parentSessionId: 'workflow-dock', provenance: STEP_SESSION_PROVENANCE },
    holdSessionChannels: (id: string) => {
      heldSessions.push(id);
      return () => undefined;
    },
    openSession: (id: string, options?: { destination?: string; dockFace?: string }) => {
      openCalls.push({ id, options });
    },
    supportsSessionDockFace: true as const,
  };

  // po-session child with no matching YAML run renders null cleanly.
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  roots.push(root);
  const fetchSpy = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(new Response(JSON.stringify({ runs: [] }), { status: 200 }));
  act(() => root.render(createElement(StepParentFill, baseProps)));
  expect(host.querySelector('[data-testid="step-parent-strip"]')).toBeNull();
  // Never subscribes to the owner's channel.
  expect(heldSessions).toEqual(['step-1']);
  fetchSpy.mockRestore();

  // With parentRuns, shows status badge and "Open run" -> { dockFace: 'workflow' }.
  const runWithId = { ...running, runId: 'gen-1' };
  workflows.update('step-1', (current) => ({ ...current, parentRuns: [runWithId] }));
  act(() => root.render(createElement(StepParentFill, baseProps)));
  expect(host.querySelector('[data-testid="step-parent-status"]')?.textContent).toContain('Run:');
  const jumpButton = host.querySelector('[data-testid="step-parent-back"]') as HTMLButtonElement;
  expect(jumpButton.textContent).toContain('Open run');
  act(() => jumpButton.click());
  expect(openCalls).toEqual([{ id: 'workflow-dock', options: { dockFace: 'workflow' } }]);
  expect(workflows.select(workflows.store.state, 'workflow-dock').focusedRunId).toBe('gen-1');

  // Without supportsSessionDockFace, falls back to "Open owner session" and plain openSession(owner).
  openCalls.length = 0;
  act(() => root.render(createElement(StepParentFill, { ...baseProps, supportsSessionDockFace: undefined })));
  const fallbackButton = host.querySelector('[data-testid="step-parent-back"]') as HTMLButtonElement;
  expect(fallbackButton.textContent).toContain('Open owner session');
  act(() => fallbackButton.click());
  expect(openCalls).toEqual([{ id: 'workflow-dock', options: undefined }]);
});

it('shows generation replacement notice when focusedRunId has ended on the owner dock', () => {
  const newer = { ...running, runId: 'gen-2' };
  workflows.update('workflow-dock', (current) => ({ ...current, runs: [newer] }));
  focusRun('workflow-dock', `${newer.workspace}/${newer.routeKey ?? newer.runKey}`, 'gen-1');
  const { host } = mount('workflow-dock');
  expect(host.querySelector('[data-testid="workflow-dock-generation-replaced"]')?.textContent).toContain(
    'That workflow generation has ended; showing the latest run.',
  );
});

it('retains the web step conversation across refresh and atomically replaces the exact child', async () => {
  const owner = 'workflow-dock';
  const run = { ...running, runId: 'gen-1' };
  const tab = stepTerminalTab(run, 'build', 'edit token.ts');
  expect(tab).toMatchObject({ targetSessionId: 'step-1', retainComposer: false, presentation: 'childConversation' });
  const status = {
    authorization: 'interactive',
    connection: 'connected',
    freshness: 'live',
    authGeneration: 'actor',
  } as const;
  const retargetTransientTab = vi.fn();
  const setTransientTabSession = vi.fn();
  const renderChildConversation = vi.fn(
    (spec: import('@agimon-ai/po-core/web').ChildConversationSpec) => spec.identity.name,
  );
  const host = document.createElement('div');
  const root = createRoot(host);
  roots.push(root);
  act(() =>
    root.render(
      createElement(tab.panel, {
        ...slotPropsFixture({ sessionId: owner }).props,
        ownerLiveStatus: status,
        resolveSessionLiveStatus: () => status,
        retargetTransientTab,
        setTransientTabSession,
        renderChildConversation,
      }),
    ),
  );
  expect(renderChildConversation.mock.calls.at(-1)![0].source).toEqual({ kind: 'session', sessionId: 'step-1' });
  expect(renderChildConversation.mock.calls.at(-1)![0].steer).toBeUndefined();
  act(() => workflows.update(owner, (state) => ({ ...state, runs: [run] })));
  const previous = renderChildConversation.mock.calls.at(-1)![0].steer!;
  const initial = previous.draftTarget;
  expect(initial?.key).toContain('gen-1');
  const next = structuredClone(run);
  next.runId = 'gen-2';
  const step = next.jobs.find((job) => job.name === 'build')!.steps.find((s) => s.name === 'edit token.ts')!;
  step.ref = { kind: 'session', id: 'step-new' };
  act(() => workflows.update(owner, (state) => ({ ...state, runs: [next] })));
  expect(retargetTransientTab).toHaveBeenLastCalledWith(tab.id, {
    targetSessionId: 'step-new',
    retainComposer: false,
    presentation: 'childConversation',
  });
  expect(setTransientTabSession).not.toHaveBeenCalled();
  expect(renderChildConversation.mock.calls.at(-1)![0].steer?.draftTarget.key).toContain('gen-2');
  expect(await previous.send('old guidance')).toMatchObject({ status: 'unavailable' });
});
