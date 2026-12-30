// @vitest-environment jsdom
import { WORKFLOW_STEP_SESSION_PROVENANCE } from '@agimon-ai/po-core/hubChannel';
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

import { workflowRunIdentity } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/workflowActivity';
import { workflows } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/workflowsStore';
import { running } from '../../src/extensions/workspaces/sessions/(frontend)/dock/_components/workflowDock.fixtures';
import { StepParentFill } from '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/StepParentFill';
import { STEP_SESSION_PROVENANCE } from '../../src/types/webWorkflows';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const roots: Array<ReturnType<typeof createRoot>> = [];

afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  workflows.reset();
  document.body.innerHTML = '';
});

function mount(sessionId: string, provenance?: string, overrides: Partial<Parameters<typeof StepParentFill>[0]> = {}) {
  const fixture = slotPropsFixture({ sessionId });
  const props = {
    ...fixture.props,
    ...overrides,
    sessionContext: { sessionId, parentSessionId: 'workflow-dock', ...(provenance ? { provenance } : {}) },
  };
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  roots.push(root);
  act(() => root.render(createElement(StepParentFill, props)));
  return { host, fixture };
}

it('repeats the server provenance a step session carries', () => {
  expect(STEP_SESSION_PROVENANCE).toBe(WORKFLOW_STEP_SESSION_PROVENANCE);
});

it('draws nothing for an ordinary session, even one a run lists', () => {
  workflows.update('step-1', (current) => ({ ...current, parentRuns: [running] }));
  expect(mount('step-1').host.innerHTML).toBe('');
});

it('names the run and job a step session belongs to, and goes back to that run', () => {
  workflows.update('step-1', (current) => ({ ...current, parentRuns: [running] }));
  const { host, fixture } = mount('step-1', STEP_SESSION_PROVENANCE);
  expect(host.textContent).toContain(`Step of ${running.displayName} · build`);
  act(() => (host.querySelector('[data-testid="step-parent-back"]') as HTMLButtonElement).click());
  expect(fixture.actions).toContainEqual({ action: 'openSession', target: 'workflow-dock' });
  expect(workflows.select(workflows.store.state, 'workflow-dock').focusedRun).toBe(workflowRunIdentity(running));
});

it('reports loading while resolving a missing parent through durable history', () => {
  const { host } = mount('step-9', STEP_SESSION_PROVENANCE);
  expect(host.textContent).toContain('Loading parent workflow');
  act(() => workflows.update('step-9', (current) => ({ ...current, parentRuns: [] })));
  expect(host.textContent).toContain('Loading parent workflow');
  expect(host.querySelector('[data-testid="step-parent-back"]')).toBeNull();
});

it('does not subscribe to the parent session runs channel when the step has no parentRuns', () => {
  // A po-session agentRunner child shares the parent session without belonging to its YAML workflow run.
  workflows.update('workflow-dock', (current) => ({ ...current, runs: [running] }));
  const { host } = mount('step-1', STEP_SESSION_PROVENANCE);
  expect(host.textContent).toContain('Loading parent workflow');
  expect(workflows.select(workflows.store.state, 'step-1').parentRuns).toEqual([]);
});

it('retries durable lookup after error and distinguishes unavailable from denied', async () => {
  const lookupParent = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([]);
  const { host } = mount('step-1', STEP_SESSION_PROVENANCE, { lookupParent });
  await act(async () => {});
  expect(host.textContent).toContain('Could not load parent workflow');
  await act(async () => host.querySelector('button')!.click());
  expect(lookupParent).toHaveBeenCalledTimes(2);
  expect(host.textContent).toContain('Parent workflow unavailable.');
});

it('withholds cached parent metadata and does not fetch the registry on denied parent reads', () => {
  workflows.update('step-1', (state) => ({ ...state, parentRuns: [running] }));
  const lookupParent = vi.fn();
  const resolveSessionLiveStatus = vi.fn(() => ({
    authorization: 'denied' as const,
    authGeneration: '1',
    connection: 'connected' as const,
    freshness: 'live' as const,
  }));
  const { host } = mount('step-1', STEP_SESSION_PROVENANCE, { lookupParent, resolveSessionLiveStatus });
  expect(resolveSessionLiveStatus).toHaveBeenCalledWith('workflow-dock');
  expect(host.textContent).toBe('Parent workflow access denied.');
  expect(lookupParent).not.toHaveBeenCalled();
});
