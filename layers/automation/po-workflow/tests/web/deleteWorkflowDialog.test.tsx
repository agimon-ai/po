// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

import { DeleteWorkflowDialog } from '../../src/extensions/workspaces/sessions/(frontend)/_components/WorkflowRunParts';
import type { WorkflowRunView } from '../../src/types/webWorkflows';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => document.body.replaceChildren());

const run = (overrides: Partial<WorkflowRunView>): WorkflowRunView => ({
  runId: 'run-1',
  runKey: 'blog',
  workspace: 'default',
  displayName: 'Blog post',
  workflowPath: 'blog.yml',
  stage: 'running',
  startedAt: '2026-10-22T09:00:00.000Z',
  jobs: [],
  ...overrides,
});

it.each([
  ['a running run', {}, true],
  ['a run waiting on an approval', { stage: 'error', waiting: true }, true],
  ['a run whose process died', { stale: true }, false],
  ['a failed run', { stage: 'error', outcome: 'failed' }, false],
] as const)('offers to delete %s and says whether it is stopped first', async (_name, state, stopsFirst) => {
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  await act(async () =>
    root.render(<DeleteWorkflowDialog run={run(state)} sessionId="s" onClose={vi.fn()} onDeleted={vi.fn()} />),
  );
  const dialog = document.querySelector('[data-testid="delete-workflow-dialog"]')!;
  expect(dialog.textContent).toContain('Delete Blog post?');
  expect(dialog.textContent?.includes('Po stops it first')).toBe(stopsFirst);
  expect(dialog.querySelector<HTMLButtonElement>('[data-testid="delete-workflow-confirm"]')!.disabled).toBe(false);
  await act(async () => root.unmount());
});
