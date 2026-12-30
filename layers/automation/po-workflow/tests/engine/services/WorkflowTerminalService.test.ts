import { describe, expect, it } from 'vitest';

import type { WorkflowRunRecord } from '../../../src/schemas/workflowEngine';
import { WorkflowTerminalService } from '../../../src/services/WorkflowTerminalService';
import { renderGridLines } from '../../../src/services/WorkflowTerminalService/renderGrid';
import {
  type TerminalCommandResult,
  type TerminalCommandRunner,
} from '../../../src/services/WorkflowTerminalService/types';
import { createTestWorkflowRuntime } from '../../helpers/workflowRuntime';

interface Call {
  command: string;
  args: string[];
}

/** A runner that records what was asked and answers from a script. */
function recorder(answers: Partial<Record<string, TerminalCommandResult>> = {}): {
  calls: Call[];
  run: TerminalCommandRunner;
} {
  const calls: Call[] = [];
  const run: TerminalCommandRunner = (command, args) => {
    calls.push({ command, args: [...args] });
    const key = `${command} ${args[0] ?? ''}`;
    return Promise.resolve(answers[key] ?? { code: 0, stdout: '', stderr: '' });
  };
  return { calls, run };
}

function record(overrides: Partial<WorkflowRunRecord> = {}): WorkflowRunRecord {
  return {
    displayName: 'dev-feature',
    dryRun: false,
    runKey: 'dev-feature-1',
    stage: 'running',
    startedAt: new Date(0).toISOString(),
    workflowPath: '/repo/automations/workflows/dev-feature.workflow.yml',
    workspace: 'repo',
    ...overrides,
  } as WorkflowRunRecord;
}

const tmuxRun = record({ launcher: { type: 'tmux', sessionName: 'workflow-dev-feature', paneId: '%7' } });
const cmuxRun = record({ launcher: { type: 'cmux', workspaceId: 'ws-1' } });

describe('WorkflowTerminalService capabilities', () => {
  it('reports a run with no recorded launcher as unreachable, with the reason', () => {
    const capabilities = new WorkflowTerminalService(
      createTestWorkflowRuntime({
        cwd: '/repo',
        homeDirectory: '/home/test',
        temporaryDirectory: '/tmp',
        baseEnvironment: {},
      }),
      { env: {} },
    ).capabilities(record());
    expect(capabilities).toMatchObject({ readable: false, writable: false, resizable: false });
    expect(capabilities.reason).toContain('No durable launcher identity');
  });

  it('reports tmux as fully addressable', () => {
    expect(
      new WorkflowTerminalService(
        createTestWorkflowRuntime({
          cwd: '/repo',
          homeDirectory: '/home/test',
          temporaryDirectory: '/tmp',
          baseEnvironment: {},
        }),
        { env: {} },
      ).capabilities(tmuxRun),
    ).toEqual({
      readable: true,
      writable: true,
      resizable: true,
    });
  });

  // cmux resizes by direction, never by column count, so a surface must be told
  // the run keeps its own geometry rather than silently showing a clipped view.
  it('reports cmux as readable and writable but not resizable', () => {
    const capabilities = new WorkflowTerminalService(
      createTestWorkflowRuntime({
        cwd: '/repo',
        homeDirectory: '/home/test',
        temporaryDirectory: '/tmp',
        baseEnvironment: {},
      }),
      { env: {} },
    ).capabilities(cmuxRun);
    expect(capabilities).toMatchObject({ readable: true, writable: true, resizable: false });
    expect(capabilities.reason).toContain('cmux resizes by direction');
  });

  // Reading it back would show the reader their own screen, and writing would
  // race their own keyboard.
  it('refuses a run that points at the caller own terminal', () => {
    const service = new WorkflowTerminalService(
      createTestWorkflowRuntime({
        cwd: '/repo',
        homeDirectory: '/home/test',
        temporaryDirectory: '/tmp',
        baseEnvironment: {},
      }),
      { env: { TMUX_PANE: '%7' } },
    );
    expect(service.capabilities(tmuxRun).readable).toBe(false);
    expect(service.targetsCurrentTerminal(tmuxRun)).toBe(true);
  });

  it('treats a natively hosted run as unreachable until it exposes a socket', () => {
    const native = record({ launcher: { type: 'native', pid: 4321 } });
    const capabilities = new WorkflowTerminalService(
      createTestWorkflowRuntime({
        cwd: '/repo',
        homeDirectory: '/home/test',
        temporaryDirectory: '/tmp',
        baseEnvironment: {},
      }),
      { env: {} },
    ).capabilities(native);
    expect(capabilities.readable).toBe(false);
    expect(capabilities.reason).toContain('terminal socket');
  });

  it('reports a natively hosted run with a socket and a bridge as addressable', () => {
    const native = record({ launcher: { type: 'native', pid: 4321 }, terminalSocket: '/tmp/wf/abc.sock' });
    const service = new WorkflowTerminalService(
      createTestWorkflowRuntime({
        cwd: '/repo',
        homeDirectory: '/home/test',
        temporaryDirectory: '/tmp',
        baseEnvironment: {},
      }),
      {
        env: {},
        native: {
          snapshot: () => Promise.resolve(['hosted']),
          write: () => Promise.resolve(),
          resize: () => Promise.resolve(),
        },
      },
    );
    expect(service.capabilities(native)).toEqual({ readable: true, writable: true, resizable: true });
  });
});

describe('WorkflowTerminalService screen', () => {
  // `-e` is the whole reason a cockpit can show colour: without it tmux drops
  // every attribute at the source.
  it('captures a tmux pane with escapes and scrollback', async () => {
    const { calls, run } = recorder({
      'tmux capture-pane': { code: 0, stdout: 'one\ntwo\n', stderr: '' },
    });
    const lines = await new WorkflowTerminalService(
      createTestWorkflowRuntime({
        cwd: '/repo',
        homeDirectory: '/home/test',
        temporaryDirectory: '/tmp',
        baseEnvironment: {},
      }),
      { run, env: {} },
    ).screen(tmuxRun, { lines: 5 });
    expect(lines).toEqual(['one', 'two']);
    expect(calls[0]).toEqual({
      command: 'tmux',
      args: ['capture-pane', '-p', '-e', '-t', '%7', '-S', '-5'],
    });
  });

  it('answers with the failure reason rather than throwing when tmux cannot read the pane', async () => {
    const { run } = recorder({
      'tmux capture-pane': { code: 1, stderr: "can't find pane %7", stdout: '' },
    });
    const lines = await new WorkflowTerminalService(
      createTestWorkflowRuntime({
        cwd: '/repo',
        homeDirectory: '/home/test',
        temporaryDirectory: '/tmp',
        baseEnvironment: {},
      }),
      { run, env: {} },
    ).screen(tmuxRun);
    expect(lines).toEqual(["Unable to read dev-feature-1: can't find pane %7"]);
  });

  it('prefers the cmux render grid, which is the only cmux surface carrying colour', async () => {
    const grid = {
      render_grid: {
        styles: [{ id: 1, foreground: '#ff0000', foreground_source: 'palette' }],
        row_spans: [{ row: 0, column: 0, text: 'red', style_id: 1 }],
      },
    };
    const { calls, run } = recorder({
      'cmux rpc': { code: 0, stdout: JSON.stringify(grid), stderr: '' },
    });
    const lines = await new WorkflowTerminalService(
      createTestWorkflowRuntime({
        cwd: '/repo',
        homeDirectory: '/home/test',
        temporaryDirectory: '/tmp',
        baseEnvironment: {},
      }),
      { run, env: {} },
    ).screen(cmuxRun);
    expect(lines).toEqual(['\x1b[38;2;255;0;0mred\x1b[0m']);
    expect(calls).toHaveLength(1);
  });

  // A cmux too old for terminal.replay loses the colour, not the output.
  it('falls back to the plain cmux read-screen when the replay rpc fails', async () => {
    const { calls, run } = recorder({
      'cmux rpc': { code: 1, stdout: '', stderr: 'unknown method' },
      'cmux read-screen': { code: 0, stdout: 'plain\n', stderr: '' },
    });
    const lines = await new WorkflowTerminalService(
      createTestWorkflowRuntime({
        cwd: '/repo',
        homeDirectory: '/home/test',
        temporaryDirectory: '/tmp',
        baseEnvironment: {},
      }),
      { run, env: {} },
    ).screen(cmuxRun, { lines: 3 });
    expect(lines).toEqual(['plain']);
    expect(calls[1]).toEqual({
      command: 'cmux',
      args: ['read-screen', '--workspace', 'ws-1', '--scrollback', '--lines', '3'],
    });
  });
});

describe('WorkflowTerminalService write and resize', () => {
  // An arrow key must arrive as one escape sequence, not as a bracket and a
  // letter, which is what `-l` guarantees.
  it('sends literal text to a tmux pane', async () => {
    const { calls, run } = recorder();
    await new WorkflowTerminalService(
      createTestWorkflowRuntime({
        cwd: '/repo',
        homeDirectory: '/home/test',
        temporaryDirectory: '/tmp',
        baseEnvironment: {},
      }),
      { run, env: {} },
    ).write(tmuxRun, 'y\r');
    expect(calls[0]).toEqual({ command: 'tmux', args: ['send-keys', '-t', '%7', '-l', 'y\r'] });
  });

  it('refuses to write to a run it cannot address, with the reason', async () => {
    const service = new WorkflowTerminalService(
      createTestWorkflowRuntime({
        cwd: '/repo',
        homeDirectory: '/home/test',
        temporaryDirectory: '/tmp',
        baseEnvironment: {},
      }),
      { env: {} },
    );
    await expect(service.write(record(), 'y')).rejects.toThrow('No durable launcher identity');
  });

  it('resizes a tmux window to the surface geometry', async () => {
    const { calls, run } = recorder();
    const resized = await new WorkflowTerminalService(
      createTestWorkflowRuntime({
        cwd: '/repo',
        homeDirectory: '/home/test',
        temporaryDirectory: '/tmp',
        baseEnvironment: {},
      }),
      { run, env: {} },
    ).resize(tmuxRun, 120, 32);
    expect(resized).toBe(true);
    expect(calls[0]).toEqual({
      command: 'tmux',
      args: ['resize-window', '-t', '%7', '-x', '120', '-y', '32'],
    });
  });

  // Shrinking below this leaves a full-screen run no room to draw anything a
  // reader could use, so the size is left alone.
  it('leaves the geometry alone below the readable minimum', async () => {
    const { calls, run } = recorder();
    expect(
      await new WorkflowTerminalService(
        createTestWorkflowRuntime({
          cwd: '/repo',
          homeDirectory: '/home/test',
          temporaryDirectory: '/tmp',
          baseEnvironment: {},
        }),
        { run, env: {} },
      ).resize(tmuxRun, 20, 5),
    ).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it('leaves a cmux run at its own geometry', async () => {
    const { calls, run } = recorder();
    expect(
      await new WorkflowTerminalService(
        createTestWorkflowRuntime({
          cwd: '/repo',
          homeDirectory: '/home/test',
          temporaryDirectory: '/tmp',
          baseEnvironment: {},
        }),
        { run, env: {} },
      ).resize(cmuxRun, 120, 32),
    ).toBe(false);
    expect(calls).toHaveLength(0);
  });
});

describe('renderGridLines', () => {
  // Rows with no span are blank lines in the child's screen; closing them up
  // would rewrap the output the reader is looking at.
  it('keeps blank rows between spans', () => {
    const lines = renderGridLines(
      {
        row_spans: [
          { row: 0, column: 0, text: 'top' },
          { row: 2, column: 0, text: 'bottom' },
        ],
      },
      10,
    );
    expect(lines).toEqual(['top', '', 'bottom']);
  });

  it('lays spans back out at their columns', () => {
    const lines = renderGridLines({ row_spans: [{ row: 0, column: 4, text: 'x' }] }, 10);
    expect(lines).toEqual(['    x']);
  });

  // A default-sourced style is the child's own colour, and painting it would
  // replace the reader's theme with the child's background on every cell.
  it('emits no colour for a default style', () => {
    const lines = renderGridLines(
      {
        styles: [{ id: 1, foreground: '#ffffff', foreground_source: 'default' }],
        row_spans: [{ row: 0, column: 0, text: 'plain', style_id: 1 }],
      },
      10,
    );
    expect(lines).toEqual(['plain']);
  });

  it('places a span after a wide glyph at the column the terminal drew it in', () => {
    const lines = renderGridLines(
      {
        row_spans: [
          { row: 0, column: 0, text: '漢' },
          { row: 0, column: 2, text: 'after' },
        ],
      },
      10,
    );
    expect(lines).toEqual(['漢after']);
  });
});

// A natively hosted run records the socket it answers on, so the facade reads
// it like any other launcher without the caller wiring anything.
describe('WorkflowTerminalService and a natively hosted run', () => {
  it('reads and drives a hosted run over its own socket', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { NativeTerminalService } = await import('../../../src/services/NativeTerminalService');
    const { serveNativeTerminal } = await import('../../../src/services/NativeTerminalService/terminalSocket');

    const directory = mkdtempSync(join(tmpdir(), 'wf-facade-'));
    const written: string[] = [];
    let screen = '';
    const runtime = createTestWorkflowRuntime({
      cwd: directory,
      homeDirectory: directory,
      temporaryDirectory: directory,
      baseEnvironment: {},
    });
    const service = new NativeTerminalService(runtime, {
      createClient: async () => ({
        listSessions: async () => [],
        capabilities: async () => ({}),
        cmd: async (...args: Array<string | number | bigint | { readonly check?: boolean }>) => {
          if (args[0] === 'display-message') return new Promise<{ stdout: string }>(() => undefined);
          return { stdout: args[0] === 'new-session' ? '7\n' : '' };
        },
        session: () => ({
          pane: () => ({
            captureText: async () => screen,
            sendText: async (data: string) => {
              written.push(data);
            },
            resize: async () => undefined,
          }),
          kill: async () => undefined,
        }),
      }),
    });
    await service.spawn({ command: 'run.sh', args: [], cwd: '/repo', env: {}, runKey: 'native-run' });
    const socketPath = join(directory, 'terminal.sock');
    const server = await serveNativeTerminal(runtime, { service, runKey: 'native-run', socketPath });

    try {
      const hostedRecord = record({ launcher: { type: 'native', pid: 7 }, terminalSocket: socketPath });
      const facade = new WorkflowTerminalService(
        createTestWorkflowRuntime({
          cwd: '/repo',
          homeDirectory: '/home/test',
          temporaryDirectory: '/tmp',
          baseEnvironment: {},
        }),
        { env: {} },
      );
      expect(facade.capabilities(hostedRecord)).toEqual({ readable: true, writable: true, resizable: true });
      screen = 'hosted output\n';
      expect(await facade.screen(hostedRecord)).toContain('hosted output');
      await facade.write(hostedRecord, 'y');
      expect(written).toEqual(['y']);
    } finally {
      await server.close();
      await service.disposeAll();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
