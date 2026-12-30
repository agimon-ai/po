import { renderPlugin, slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import type { ComponentProps } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RunnersPanel } from '../../src/extensions/workspaces/sessions/(frontend)/_components/RunnersPanel';
import { runnerRunsChannel, runners } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/runnersStore';
import type { RunnerRunView } from '../../src/types/webRunners';

const interaction = vi.hoisted(() => ({ targets: new Set<string>() }));

vi.mock('@agimon-ai/po-web-components', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agimon-ai/po-web-components')>();
  return {
    ...actual,
    Button: ({
      onClick,
      children,
      'data-testid': testId,
      ...props
    }: ComponentProps<'button'> & { 'data-testid'?: string }) => {
      if (typeof testId === 'string' && interaction.targets.delete(testId))
        (onClick as ((event: { stopPropagation: () => void }) => void) | undefined)?.({ stopPropagation: vi.fn() });
      return (
        <button data-testid={testId} {...props}>
          {children}
        </button>
      );
    },
  };
});

const run = (id: string, interactive = false): RunnerRunView =>
  ({
    id,
    name: id,
    command: `pnpm ${id}`,
    cwd: '/workspace/repo',
    state: 'running',
    pid: 900,
    backend: 'rmux',
    interactive,
    startedAt: new Date(0).toISOString(),
    logPath: `/logs/${id}.log`,
  }) as RunnerRunView;

/** The `/runners` line a frame carried, wherever the frame keeps it. */
function sentLine(send: ReturnType<typeof vi.fn>): string {
  return JSON.stringify(send.mock.calls[0]);
}

beforeEach(() => {
  interaction.targets.clear();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  runners.reset();
});

describe('the runners panel controls', () => {
  it('opens a login shell when Run is pressed with nothing typed', () => {
    interaction.targets.add('runners-panel-run');
    const fixture = slotPropsFixture({ sessionId: 's1' });
    const sendSessionFrame = vi.fn();

    const rendered = renderPlugin(RunnersPanel, { ...fixture.props, sendSessionFrame });

    expect(rendered.error).toBeUndefined();
    expect(rendered.includes('Open shell')).toBe(true);
    expect(sendSessionFrame).toHaveBeenCalledOnce();
    expect(sentLine(sendSessionFrame)).toContain('interactive=true');
  });

  it('shows a terminal runner as its terminal and a plain one as its log', () => {
    runnerRunsChannel.apply('s1', runnerRunsChannel.parse({ runs: [run('tty', true)] })!);
    const fixture = slotPropsFixture({ sessionId: 's1' });
    const terminal = renderPlugin(RunnersPanel, fixture.props);
    expect(terminal.html).toContain('runner-shell-panel');
    expect(terminal.html).not.toContain('runner-log-panel');

    runnerRunsChannel.apply('s1', runnerRunsChannel.parse({ runs: [run('build')] })!);
    const plain = renderPlugin(RunnersPanel, fixture.props);
    expect(plain.html).toContain('runner-log-panel');
    expect(plain.html).not.toContain('runner-shell-panel');
  });

  it('stops the selected terminal runner from its own header', () => {
    runnerRunsChannel.apply('s1', runnerRunsChannel.parse({ runs: [run('tty', true)] })!);
    interaction.targets.add('runner-shell-stop');
    const fixture = slotPropsFixture({ sessionId: 's1' });
    const sendSessionFrame = vi.fn();

    const rendered = renderPlugin(RunnersPanel, { ...fixture.props, sendSessionFrame });

    expect(rendered.error).toBeUndefined();
    expect(sendSessionFrame).toHaveBeenCalledOnce();
  });

  it('names the session folder and says why the last start did not happen', () => {
    runnerRunsChannel.apply(
      's1',
      runnerRunsChannel.parse({
        runs: [],
        sessionDirectory: '/workspace/po',
        startFailure: { id: 'f1', message: 'That folder does not exist: pkgs' },
      })!,
    );
    const fixture = slotPropsFixture({ sessionId: 's1' });

    const rendered = renderPlugin(RunnersPanel, fixture.props);

    expect(rendered.html).toContain('runners-panel-problem');
    expect(rendered.includes('That folder does not exist: pkgs')).toBe(true);
    expect(rendered.includes('po')).toBe(true);
    expect(rendered.includes('session directory')).toBe(false);
  });
});
