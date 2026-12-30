// @vitest-environment jsdom
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { act, type ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';

import { RunnersPanel } from '../../src/extensions/workspaces/sessions/(frontend)/_components/RunnersPanel';
import { runnerRunsChannel, runners } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/runnersStore';

// react-dom is installed here without its optional declaration package.
const domClient = 'react-dom/client';
const {
  createRoot,
}: {
  createRoot(container: Element): { render(children: ReactNode): void; unmount(): void };
} = await import(domClient);

// A running runner mounts its log panel; the read stays pending so no hub is needed.
vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_lib/logApi', () => ({
  fetchRunnerLog: () => new Promise(() => undefined),
  followRunnerLog: () => ({ close: () => undefined }),
}));

afterEach(() => {
  runners.reset();
});

async function mountPanel(sendSessionFrame = vi.fn()) {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const element = document.createElement('div');
  const root = createRoot(element);
  runnerRunsChannel.apply('s1', runnerRunsChannel.parse({ runs: [], sessionDirectory: '/workspace/po' })!);
  const { props } = slotPropsFixture({ sessionId: 's1' });
  await act(async () => root.render(<RunnersPanel {...props} sendSessionFrame={sendSessionFrame} />));
  const find = (id: string) => element.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  return { find, unmount: () => act(async () => root.unmount()) };
}

it('starts one runner on a double press and waits visibly while it starts', async () => {
  const sendSessionFrame = vi.fn();
  const panel = await mountPanel(sendSessionFrame);

  await act(async () => {
    panel.find('runners-panel-run')!.click();
    panel.find('runners-panel-run')!.click();
  });

  expect(sendSessionFrame).toHaveBeenCalledOnce();
  expect(panel.find('runners-panel-run')!.textContent).toContain('Starting');
  expect(panel.find('runners-panel-command')).not.toBeNull();
  await panel.unmount();
});

it('marks only the field the start failure names', async () => {
  const panel = await mountPanel();

  await act(async () => {
    panel.find('runners-panel-run')!.click();
  });
  await act(async () => {
    runnerRunsChannel.apply(
      's1',
      runnerRunsChannel.parse({
        runs: [],
        sessionDirectory: '/workspace/po',
        startFailure: { id: 'f1', message: 'That folder does not exist: pkgs', code: 'folder_missing' },
      })!,
    );
  });

  expect(panel.find('runners-panel-cwd')!.getAttribute('aria-invalid')).toBe('true');
  expect(panel.find('runners-panel-command')!.getAttribute('aria-invalid')).toBeNull();
  expect(panel.find('runners-panel-run')!.textContent).not.toContain('Starting');

  await act(async () => {
    runnerRunsChannel.apply(
      's1',
      runnerRunsChannel.parse({
        runs: [],
        sessionDirectory: '/workspace/po',
        startFailure: { id: 'f2', message: 'no terminal', code: 'start_failed' },
      })!,
    );
  });

  expect(panel.find('runners-panel-cwd')!.getAttribute('aria-invalid')).toBeNull();
  expect(panel.find('runners-panel-command')!.getAttribute('aria-invalid')).toBe('true');
  await panel.unmount();
});

it('stops every runner not already stopping with one stop --all, only after confirming', async () => {
  const sendSessionFrame = vi.fn();
  const panel = await mountPanel(sendSessionFrame);
  const live = (id: string) => ({
    id,
    name: id,
    command: `pnpm ${id}`,
    cwd: '/workspace/po',
    state: 'running',
    startedAt: new Date(0).toISOString(),
  });
  await act(async () => {
    runnerRunsChannel.apply('s1', runnerRunsChannel.parse({ runs: [live('a')] })!);
  });
  expect(panel.find('runners-panel-stop-all')).toBeNull();

  await act(async () => {
    runnerRunsChannel.apply('s1', runnerRunsChannel.parse({ runs: [live('a'), live('b'), live('c')] })!);
    runners.update('s1', (current) => ({ ...current, stopRequested: ['c'] }));
  });
  await act(async () => panel.find('runners-panel-stop-all')!.click());
  expect(sendSessionFrame).not.toHaveBeenCalled();
  const confirm = document.querySelector<HTMLElement>('[data-testid="runners-panel-stop-all-confirm"]');
  expect(document.body.textContent).toContain('Stop 2 runners?');

  await act(async () => confirm!.click());
  const lines = sendSessionFrame.mock.calls.map(([, frame]) => (frame as { message: string }).message);
  expect(lines).toEqual(['/runners stop --all']);
  expect([...runners.select(runners.store.state, 's1').stopRequested].sort()).toEqual(['a', 'b', 'c']);
  expect(panel.find('runners-panel-stop-all')).toBeNull();
  await panel.unmount();
});
