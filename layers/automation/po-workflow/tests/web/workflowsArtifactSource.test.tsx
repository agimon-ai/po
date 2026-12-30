// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

import { workflows } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/workflowsStore';
import { WorkflowsBody } from '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/WorkflowsArtifactSource';
import type { ArtifactSourcePanelProps } from '../../src/types/artifactSource';
import type { WorkflowRunView } from '../../src/types/webWorkflows';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => workflows.reset());

const file = (path: string) => ({ path, name: path.split('/').at(-1)!, size: 5, modifiedAt: 1 });
const run = (runKey: string, overrides: Partial<WorkflowRunView>): WorkflowRunView => ({
  runKey,
  workspace: 'default',
  displayName: runKey,
  workflowName: 'Blog post',
  workflowPath: 'blog.yml',
  stage: 'running',
  startedAt: '2026-10-22T09:00:00.000Z',
  jobs: [],
  ...overrides,
});

it('opens an undeclared result and a failed run log, and remembers what the person opened', async () => {
  const opened = vi.fn();
  const items = ['live/DRAFT.md', 'live/engine.log', 'broken/engine.log'].map((path) =>
    file(`workflows/default/${path}`),
  );
  workflows.update('s', (current) => ({
    ...current,
    runs: [run('live', {}), run('broken', { stage: 'error', failedJob: 'research' })],
  }));
  const Row: ArtifactSourcePanelProps['Row'] = ({ item, label }) =>
    createElement('button', { type: 'button', 'data-file': label, onClick: () => opened(item.path) });
  const props = { sessionId: 's', items, now: 2, query: '', Row } as unknown as ArtifactSourcePanelProps;
  const container = document.createElement('div');
  const mount = async () => {
    const root = createRoot(container);
    await act(async () => root.render(createElement(WorkflowsBody, props)));
    return root;
  };
  const files = () => [...container.querySelectorAll<HTMLElement>('[data-file]')].map((row) => row.dataset.file);
  const root = await mount();
  const triggers = () => [...container.querySelectorAll<HTMLButtonElement>('[aria-expanded]')];
  const trigger = (text: string) => triggers().find((entry) => entry.textContent?.includes(text))!;

  expect(files()).toEqual(['Draft']);
  await act(async () => container.querySelector<HTMLElement>('[data-file="Draft"]')!.click());
  expect(opened).toHaveBeenLastCalledWith('workflows/default/live/DRAFT.md');
  await act(async () => trigger('Logs and working files').click());
  expect(files()).toEqual(['Draft', 'Run log']);

  await act(async () => trigger('Failed at Research').click());
  await act(async () => trigger('Running').click());
  expect(files()).toEqual(['Run log']);
  await act(async () => container.querySelector<HTMLElement>('[data-file="Run log"]')!.click());
  expect(opened).toHaveBeenLastCalledWith('workflows/default/broken/engine.log');

  await act(async () => root.unmount());
  const again = await mount();
  expect(files()).toEqual(['Run log']);
  await act(async () => again.unmount());
});
