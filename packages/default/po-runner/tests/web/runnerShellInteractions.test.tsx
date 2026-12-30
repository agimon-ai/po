import { renderPlugin, slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import type { ComponentProps } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RunnerShellPanel } from '../../src/extensions/workspaces/sessions/(frontend)/_components/RunnerShellPanel';
import { runnerRunsChannel, runners } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/runnersStore';
import { sendRunnerInput } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/screenApi';
import type { RunnerRunView } from '../../src/types/webRunners';

vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_lib/screenApi', () => ({
  decodeChunk: vi.fn(),
  sendRunnerInput: vi.fn().mockResolvedValue(true),
  watchRunnerScreen: vi.fn(),
}));

vi.mock('@agimon-ai/po-web-components', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agimon-ai/po-web-components')>();
  return {
    ...actual,
    Button: ({ onClick, children, ...props }: ComponentProps<'button'>) => {
      onClick?.({ stopPropagation: vi.fn() } as never);
      return <button {...props}>{children}</button>;
    },
    TerminalView: ({ onData, onReady, ...props }: { onData: (text: string) => void; onReady: () => void }) => {
      onData('a');
      onData('b');
      onReady();
      return <div {...props} />;
    },
  };
});

const run: RunnerRunView = {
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

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  runners.reset();
});

describe('the attached shell controls', () => {
  it('batches ctrl-c and terminal data in dispatch order', async () => {
    runnerRunsChannel.apply('s1', runnerRunsChannel.parse({ runs: [run] })!);
    const { props } = slotPropsFixture({ sessionId: 's1' });

    const rendered = renderPlugin(RunnerShellPanel, { ...props, runId: 'tty' });
    await vi.runAllTimersAsync();

    expect(rendered.error).toBeUndefined();
    expect(sendRunnerInput).toHaveBeenCalledWith('s1', 'tty', '\u0003ab');
  });

  it('searches through the log tab on its own, and through the embedding panel when it has one', () => {
    runnerRunsChannel.apply('s1', runnerRunsChannel.parse({ runs: [run] })!);
    const { props } = slotPropsFixture({ sessionId: 's1' });
    const openTransientTab = vi.fn();
    const sendSessionFrame = vi.fn();

    renderPlugin(RunnerShellPanel, { ...props, openTransientTab, sendSessionFrame, runId: 'tty' });
    expect(openTransientTab).toHaveBeenCalledWith(expect.objectContaining({ id: 'runner-log-tty' }));
    // The mocked buttons all fire, so Stop has asked for the stop as well.
    expect(sendSessionFrame).toHaveBeenCalledOnce();

    const onSearch = vi.fn();
    openTransientTab.mockClear();
    renderPlugin(RunnerShellPanel, { ...props, openTransientTab, runId: 'tty', onSearch });
    expect(onSearch).toHaveBeenCalledOnce();
    expect(openTransientTab).not.toHaveBeenCalled();
  });

  it('does not send terminal input without a focused session', async () => {
    const { props } = slotPropsFixture({ sessionId: null });

    const rendered = renderPlugin(RunnerShellPanel, { ...props, runId: 'tty' });
    await vi.runAllTimersAsync();

    expect(rendered.error).toBeUndefined();
    expect(sendRunnerInput).not.toHaveBeenCalled();
  });
});
