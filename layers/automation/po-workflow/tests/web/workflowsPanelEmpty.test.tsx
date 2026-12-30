// @vitest-environment jsdom
import { registerLocaleCatalog, setLocale } from '@agimon-ai/po-core/web';
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

import { WorkflowCatalogDrawer } from '../../src/extensions/workspaces/sessions/(frontend)/_components/WorkflowCatalogDrawer';
import { WorkflowsPanel } from '../../src/extensions/workspaces/sessions/(frontend)/_components/WorkflowsPanel';
import { catalog, workflowCatalogChannel } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/catalogStore';
import { workflowRunsChannel } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/workflowsStore';
import {
  failed,
  NOW,
  running,
} from '../../src/extensions/workspaces/sessions/(frontend)/dock/_components/workflowDock.fixtures';
import { WorkflowLauncherDialog } from '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/WorkflowLauncherOverlay';
import { WorkflowsActivitySection } from '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/WorkflowsActivitySection';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const roots: Array<() => void> = [];
afterEach(() => {
  for (const unmount of roots.splice(0)) act(unmount);
});

async function mount(sessionId: string): Promise<HTMLElement> {
  const container = document.createElement('div');
  const root = createRoot(container);
  roots.push(() => root.unmount());
  await act(async () =>
    root.render(
      createElement(WorkflowsPanel, {
        ...slotPropsFixture({ sessionId }).props,
        sessionContext: { sessionId },
        now: NOW,
      }),
    ),
  );
  return container;
}
const byTestId = (container: HTMLElement, id: string) => container.querySelectorAll(`[data-testid="${id}"]`);

it('updates already-open workflow controls when the selected language changes', async () => {
  const remove = registerLocaleCatalog('zh-CN', {
    'workflow.ui.noWorkflowRunsYet': '暂无工作流运行',
    'workflow.ui.launchWorkflow': '启动工作流',
  });
  try {
    setLocale('en');
    const container = await mount('workflows-language-switch');
    expect(container.textContent).toContain('No workflow runs yet');
    await act(async () => setLocale('zh-CN'));
    expect(container.textContent).toContain('暂无工作流运行');
    expect(byTestId(container, 'workflows-launch')[0]?.textContent).toContain('启动工作流');
    await act(async () => setLocale('en'));
    expect(container.textContent).toContain('No workflow runs yet');
  } finally {
    await act(async () => setLocale('en'));
    await act(async () => remove());
  }
});

it('offers the only launch inside the empty card while the session has no runs', async () => {
  const container = await mount('workflows-empty-session');
  expect(byTestId(container, 'workflows-empty')).toHaveLength(1);
  const launch = byTestId(container, 'workflows-launch');
  expect(launch).toHaveLength(1);
  expect(byTestId(container, 'workflows-empty')[0]!.contains(launch[0]!)).toBe(true);
  await act(async () => (launch[0] as HTMLButtonElement).click());
  expect(catalog.select(catalog.store.state, 'workflows-empty-session').open).toBe(true);
});

it('disables workflow launch without a session and explains why', async () => {
  const container = document.createElement('div');
  const root = createRoot(container);
  roots.push(() => root.unmount());
  await act(async () => root.render(<WorkflowsActivitySection {...slotPropsFixture({ sessionId: null }).props} />));
  const launch = byTestId(container, 'activity-workflow-launch')[0] as HTMLButtonElement;
  expect(launch.disabled).toBe(true);
  expect(launch.title).toBe('Open a session to launch a workflow.');
});

it('disables workflow launch for a session not confirmed by the hub', async () => {
  const container = document.createElement('div');
  const root = createRoot(container);
  roots.push(() => root.unmount());
  await act(async () =>
    root.render(<WorkflowsActivitySection {...slotPropsFixture({ sessionId: 'unknown' }).props} />),
  );
  const launch = byTestId(container, 'activity-workflow-launch')[0] as HTMLButtonElement;
  expect(launch.disabled).toBe(true);
  expect(launch.title).toBe('Workflow launch is unavailable in this session.');
});

it('opens a local run in a transient tab instead of navigating to another session', async () => {
  const sessionId = 'workflow-activity-local';
  workflowRunsChannel.apply(sessionId, { runs: [{ ...running, ownerSessionId: sessionId }] });
  const openTransientTab = vi.fn();
  const openSession = vi.fn();
  const container = document.createElement('div');
  const root = createRoot(container);
  roots.push(() => root.unmount());
  await act(async () =>
    root.render(
      <WorkflowsActivitySection
        {...slotPropsFixture({ sessionId }).props}
        openTransientTab={openTransientTab}
        openSession={openSession}
      />,
    ),
  );
  await act(async () => (byTestId(container, `activity-workflow-${running.runKey}`)[0] as HTMLButtonElement).click());
  expect(openTransientTab).toHaveBeenCalledWith(expect.objectContaining({ label: running.displayName }));
  expect(openSession).not.toHaveBeenCalled();
});

it('clears the status filter and search when nothing matches', async () => {
  const sessionId = 'workflows-no-match-session';
  workflowRunsChannel.apply(sessionId, { runs: [running, failed] });
  const container = await mount(sessionId);
  expect(byTestId(container, 'workflows-launch')).toHaveLength(1);
  await act(async () => (byTestId(container, 'workflows-filter-paused')[0] as HTMLButtonElement).click());
  expect(byTestId(container, 'workflows-no-match')).toHaveLength(1);
  await act(async () => (byTestId(container, 'workflows-clear-filters')[0] as HTMLButtonElement).click());
  expect(byTestId(container, 'workflows-no-match')).toHaveLength(0);
  expect(byTestId(container, 'workflows-grid')).toHaveLength(1);
  expect(byTestId(container, 'workflows-filter-all')[0]!.getAttribute('aria-pressed')).toBe('true');
});

it('shows a loading state in the catalog until its first list lands, then the empty card', async () => {
  const sessionId = 'workflows-catalog-loading-session';
  const container = document.createElement('div');
  const root = createRoot(container);
  roots.push(() => root.unmount());
  await act(async () =>
    root.render(
      createElement(WorkflowCatalogDrawer, { sessionId, onClose: () => undefined, onLaunch: () => undefined }),
    ),
  );
  expect(container.querySelector('[role="status"]')?.textContent).toContain('Loading workflows');
  expect(byTestId(container, 'catalog-empty')).toHaveLength(0);
  await act(async () => workflowCatalogChannel.apply(sessionId, { cwd: '/repo', workflows: [] }));
  expect(container.querySelector('[role="status"]')).toBeNull();
  expect(byTestId(container, 'catalog-empty')[0]?.textContent).toContain('No workflows found');
});

it('browses workflows, configures typed inputs, previews the command, and submits via WorkflowLauncherDialog', async () => {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(() => {
    root.unmount();
    container.remove();
  });
  const onLaunch = vi.fn();
  const onClose = vi.fn();
  const entries = [
    {
      path: '/repo/automations/workflows/release.workflow.yaml',
      relativePath: 'automations/workflows/release.workflow.yaml',
      name: 'Release',
      description: 'Build and publish a release.',
      tags: ['release'],
      triggers: ['workflow_dispatch'],
      inputs: [{ name: 'version', required: true, type: 'string', description: 'Semver tag' }],
      jobs: [{ name: 'Build', steps: ['Compile'] }],
      artifacts: [{ path: 'dist/', kind: 'directory' as const, description: 'Built bundle', producedBy: ['Build'] }],
    },
    {
      path: '/repo/automations/workflows/broken.workflow.yaml',
      relativePath: 'automations/workflows/broken.workflow.yaml',
      name: 'Broken',
      description: '',
      tags: [],
      triggers: [],
      inputs: [],
      jobs: [],
      artifacts: [],
      error: 'Invalid YAML syntax',
    },
  ];
  await act(async () =>
    root.render(
      createElement(WorkflowLauncherDialog, {
        open: true,
        entries,
        loaded: true,
        cwd: '/repo',
        onClose,
        onLaunch,
      }),
    ),
  );
  const dialog = document.body.querySelector('[data-testid="workflow-launcher-dialog"]')!;
  expect(dialog).not.toBeNull();
  expect(dialog.textContent).toContain('Browse workflows');
  expect(dialog.textContent).toContain('Build and publish a release.');

  await act(async () => dialog.querySelector<HTMLButtonElement>('[data-testid="workflow-choice-Broken"]')!.click());
  expect(dialog.querySelector<HTMLButtonElement>('[data-testid="launch-configure"]')!.disabled).toBe(true);

  await act(async () => dialog.querySelector<HTMLButtonElement>('[data-testid="workflow-choice-Release"]')!.click());
  const configureBtn = dialog.querySelector<HTMLButtonElement>('[data-testid="launch-configure"]')!;
  expect(configureBtn.disabled).toBe(false);
  await act(async () => configureBtn.click());

  expect(dialog.textContent).toContain('Configure workflow');
  const submitBtn = dialog.querySelector<HTMLButtonElement>('[data-testid="launch-submit"]')!;
  await act(async () => submitBtn.click());
  expect(onLaunch).not.toHaveBeenCalled();
  expect(dialog.querySelector('[data-testid="launch-problems"]')).not.toBeNull();

  const versionInput = dialog.querySelector<HTMLInputElement>('[data-testid="launch-input-version"]')!;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    setter.call(versionInput, '1.2.0');
    versionInput.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => submitBtn.click());
  expect(onLaunch).toHaveBeenCalledWith(
    expect.stringContaining('version=1.2.0'),
    '/repo/automations/workflows/release.workflow.yaml',
  );
});
