// @vitest-environment jsdom
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { act, type ReactNode, type Ref, useImperativeHandle } from 'react';
import { afterEach, expect, it, vi } from 'vitest';

import { RunnerShellPanel } from '../../src/extensions/workspaces/sessions/(frontend)/_components/RunnerShellPanel';
import { runnerRunsChannel, runners } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/runnersStore';
import { sendRunnerInput, watchRunnerScreen } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/screenApi';
import type { RunnerRunView } from '../../src/types/webRunners';

const domClient = 'react-dom/client';
const {
  createRoot,
}: {
  createRoot(container: Element): { render(children: ReactNode): void; unmount(): void };
} = await import(domClient);

const terminal = vi.hoisted(() => ({
  reset: vi.fn(),
  write: vi.fn(),
  data: undefined as ((text: string) => void) | undefined,
}));

vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_lib/screenApi', () => ({
  decodeChunk: vi.fn(),
  sendRunnerInput: vi.fn(),
  watchRunnerScreen: vi.fn(() => ({ close: vi.fn() })),
}));

vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_lib/logApi', () => ({
  fetchRunnerLog: vi.fn(async () => ({ error: 'offline', kind: 'offline' })),
  followRunnerLog: vi.fn(() => ({ close: vi.fn() })),
  downloadRunnerLog: vi.fn(),
}));

vi.mock('@agimon-ai/po-web-components', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agimon-ai/po-web-components')>();
  const { useEffect } = await import('react');
  return {
    ...actual,
    TerminalView: ({
      ref,
      onData,
      onReady,
    }: {
      ref: Ref<{ reset(): void; write(): void }>;
      onData: (text: string) => void;
      onReady: () => void;
    }) => {
      useImperativeHandle(ref, () => terminal);
      terminal.data = onData;
      useEffect(() => onReady(), [onReady]);
      return <div />;
    },
  };
});

const run = {
  id: 'tty',
  name: 'tty',
  command: 'shell',
  cwd: '/workspace',
  state: 'running',
  pid: 42,
  backend: 'rmux',
  interactive: true,
  startedAt: new Date(0).toISOString(),
  logPath: '/logs/tty.log',
} as RunnerRunView;

afterEach(() => {
  runners.reset();
  vi.clearAllMocks();
  vi.useRealTimers();
});

async function mountShell(canInteract = true) {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const element = document.createElement('div');
  const root = createRoot(element);
  runnerRunsChannel.apply('s1', runnerRunsChannel.parse({ runs: [run] })!);
  const { props } = slotPropsFixture({ sessionId: 's1', canInteract });
  await act(async () => root.render(<RunnerShellPanel {...props} runId="tty" />));
  const find = (id: string) => element.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  const rerender = async (nextCanInteract: boolean) => {
    const next = slotPropsFixture({ sessionId: 's1', canInteract: nextCanInteract });
    await act(async () => root.render(<RunnerShellPanel {...next.props} runId="tty" />));
  };
  return { find, rerender, unmount: () => act(async () => root.unmount()) };
}

it('reconnects a dropped terminal from a cleared screen, so no output is drawn twice', async () => {
  const view = await mountShell();
  try {
    const watch = vi.mocked(watchRunnerScreen);
    expect(watch).toHaveBeenCalledOnce();
    await act(async () => watch.mock.calls[0]![3].onLost());
    expect(view.find('runner-shell-lost')).not.toBeNull();

    await act(async () => view.find('runner-shell-reconnect')!.click());

    expect(terminal.reset).toHaveBeenCalledOnce();
    expect(watch).toHaveBeenCalledTimes(2);
    expect(watch.mock.calls[1]![2]).toBe(0);
    expect(view.find('runner-shell-lost')).toBeNull();
  } finally {
    await view.unmount();
  }
});

it('shows a refused Interrupt as an alert instead of failing silently', async () => {
  vi.useFakeTimers();
  vi.mocked(sendRunnerInput).mockRejectedValue(new Error('offline'));
  const view = await mountShell();
  try {
    expect(view.find('runner-shell-interrupt')?.textContent).toContain('Interrupt');
    await act(async () => view.find('runner-shell-interrupt')!.click());
    await act(async () => vi.advanceTimersByTimeAsync(30));
    expect(sendRunnerInput).toHaveBeenCalledWith('s1', 'tty', '\u0003');
    expect(view.find('runner-shell-input-error')?.textContent).toContain('Could not send keys to tty');
  } finally {
    await view.unmount();
  }
});

it('falls back to read-only log on view-only entry and cancels buffered input on live canInteract downgrade', async () => {
  vi.useFakeTimers();
  vi.mocked(sendRunnerInput).mockResolvedValue(true);

  // Entry with canInteract: false immediately renders RunnerLogPanel with no Stop/Interrupt/terminal.
  const viewOnly = await mountShell(false);
  try {
    expect(viewOnly.find('runner-shell-panel')).toBeNull();
    expect(viewOnly.find('runner-log-panel')).not.toBeNull();
    expect(viewOnly.find('runner-log-stop')).toBeNull();
    expect(viewOnly.find('runner-shell-interrupt')).toBeNull();
  } finally {
    await viewOnly.unmount();
  }

  // Live downgrade: queue buffered keystrokes inside the 30ms flush window, then downgrade canInteract to false.
  const live = await mountShell(true);
  try {
    expect(live.find('runner-shell-panel')).not.toBeNull();
    await act(async () => terminal.data?.('ls\n'));
    await live.rerender(false);
    await act(async () => vi.advanceTimersByTimeAsync(100));
    expect(sendRunnerInput).not.toHaveBeenCalled();
    expect(live.find('runner-shell-panel')).toBeNull();
    expect(live.find('runner-log-panel')).not.toBeNull();
  } finally {
    await live.unmount();
  }
});
