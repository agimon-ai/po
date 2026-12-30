import { registerLocaleCatalog, resetLocaleForTests, setLocale, t } from '@agimon-ai/po-core/web';
import { afterEach, describe, expect, it } from 'vitest';

import {
  abbreviateHome,
  backgroundOutcome,
  bashCommandText,
  bashResultDetails,
  bashResultView,
  collapseCommand,
  formatBashCommand,
  formatBashFlags,
  formatResultSummary,
  formatSize,
  truncateMiddle,
} from '../src/extensions/workspaces/sessions/(frontend)/tool/_lib/bashToolFormat';

afterEach(() => resetLocaleForTests());

it('localizes runner status and counts without changing commands or command output', () => {
  registerLocaleCatalog('zh-CN', {
    'runner.ui.running': '正在运行',
    'runner.ui.lineCount': '{count} 行',
    'runner.ui.inBackground': '后台运行中',
    'runner.ui.commandMoreLines': '{command} … 另有 {count} 行',
  });
  setLocale('zh-CN');
  const command = 'printf "English output"\necho done';
  expect(bashCommandText(command)).toBe(command);
  expect(formatBashCommand(command, t)).toBe('printf "English output" … 另有 1 行');
  expect(formatResultSummary({ lines: 12 }, t)).toBe('12 行');
  expect(backgroundOutcome(undefined, t).badge).toBe('后台运行中');
  const view = bashResultView(
    { details: {}, output: 'English output', expanded: true, isPartial: true, isError: false },
    t,
  );
  expect(view.lines).toEqual(['English output']);
  expect(view.status?.text).toBe('正在运行');
});

describe('the bash web call summary', () => {
  it('collapses scripts, abbreviates home paths, and keeps both ends of a long pipeline', () => {
    expect(collapseCommand('  ls\n\n  cat a\n')).toBe('ls … +1 lines');
    expect(abbreviateHome('cat /Users/me/notes.txt /home/ci/x')).toBe('cat ~/notes.txt ~/x');
    expect(abbreviateHome('/Users/me')).toBe('~');
    const long = `echo ${'a'.repeat(100)} | ${'b'.repeat(100)} > out`;
    const cut = truncateMiddle(long, 60);
    expect(cut.length).toBeLessThanOrEqual(60);
    expect(cut.startsWith('echo')).toBe(true);
    expect(cut.endsWith('> out')).toBe(true);
    expect(truncateMiddle('short')).toBe('short');
    expect(formatBashCommand('pnpm test\n')).toBe('pnpm test');
  });

  it('summarizes a sequence without joining its commands as shell syntax', () => {
    const commands = ['pnpm install', 'pnpm build', 'pnpm test'];
    expect(formatBashCommand(commands)).toBe('pnpm install … +2 commands');
    expect(bashCommandText(commands)).toBe('pnpm install\n\npnpm build\n\npnpm test');
    expect(formatBashCommand(['pnpm test'])).toBe('pnpm test');
    expect(formatBashCommand([])).toBe('');
    expect(formatBashCommand(['pnpm test', 2])).toBe('');
    expect(bashCommandText(undefined)).toBe('');
    expect(bashCommandText('echo x\necho y')).toBe('echo x\necho y');
  });

  it('lists the modifiers in the widget idiom', () => {
    expect(formatBashFlags({})).toEqual([]);
    expect(formatBashFlags({ background: true, interactive: true, timeout: 5, name: 'dev' })).toEqual([
      'bg',
      'tty',
      '5s',
      'dev',
    ]);
    expect(formatBashFlags({ name: '', timeout: '5' })).toEqual([]);
  });
});

describe('the bash web result view', () => {
  it('narrows the wire details and formats the footer summary', () => {
    expect(bashResultDetails('junk')).toEqual({});
    expect(
      bashResultDetails({ id: 'r1', runner: 'dev', exitCode: null, fileSize: 2048, lines: 1200, tail: 'x', extra: 1 }),
    ).toEqual({ id: 'r1', runner: 'dev', exitCode: null, fileSize: 2048, lines: 1200, tail: 'x' });
    expect(formatSize(12)).toBe('12 B');
    expect(formatSize(2048)).toBe('2.0 KB');
    expect(formatSize(3 * 1024 * 1024)).toBe('3.0 MB');
    expect(formatResultSummary({ lines: 1200, fileSize: 2048, runner: 'dev' })).toBe('1,200 lines · 2.0 KB · dev');
    expect(formatResultSummary({})).toBe('');
  });

  it('keeps every real sequence log visible separately from its bounded final tail', () => {
    const tail = Array.from({ length: 20 }, (_, index) => `last ${index}`).join('\n');
    const details = {
      id: 'sequence-1',
      sequenceId: 'sequence-1',
      exitCode: 0,
      tail,
      stages: [
        { index: 0, command: 'pnpm install', state: 'completed', logPath: '/logs/install.log' },
        { index: 1, command: 'pnpm build', state: 'completed', logPath: '/logs/build.log' },
        { index: 2, command: 'pnpm test', state: 'pending' },
      ],
    };
    const view = bashResultView({
      details,
      output: 'earlier command output',
      expanded: false,
      isPartial: false,
      isError: false,
    });
    expect(view.lines.slice(0, 2)).toEqual([
      'stage 1 · completed · /logs/install.log',
      'stage 2 · completed · /logs/build.log',
    ]);
    expect(view.lines.slice(2)).toHaveLength(12);
    expect(view.lines[2]).toBe('last 8');
    expect(view.lines).not.toContain('earlier command output');
    expect(view.hidden).toBe(8);
  });

  it('retains sequence manifests for failures and background promotion', () => {
    const details = {
      id: 'sequence-1',
      sequenceId: 'sequence-1',
      tail: 'failed stage only',
      exitCode: 2,
      stages: [{ index: 0, state: 'failed', logPath: '/logs/failed.log' }],
    };
    const failed = bashResultView({
      details,
      output: 'unrelated earlier output',
      expanded: true,
      isPartial: false,
      isError: true,
    });
    expect(failed.lines).toEqual(['stage 1 · failed · /logs/failed.log', 'failed stage only']);
    expect(failed.status?.tone).toBe('error');
    const promoted = bashResultView({
      details: { ...details, promoted: true },
      output: '',
      expanded: false,
      isPartial: false,
      isError: false,
    });
    expect(promoted.lines).toEqual(['stage 1 · failed · /logs/failed.log']);
    expect(promoted.status?.tone).toBe('background');
  });

  it('does not reconstruct redacted sequence output or malformed stage metadata', () => {
    const details = {
      sequenceId: 'sequence-1',
      tail: '',
      stages: [null, { index: -1, state: 'failed', logPath: '/hidden.log' }, { index: 0, state: 'completed' }],
    };
    expect(bashResultDetails(details).stages).toEqual([{ index: 0, state: 'completed' }]);
    const view = bashResultView({ details, output: 'raw output', expanded: true, isPartial: false, isError: false });
    expect(view.lines).toEqual([]);
    expect(bashResultDetails({ stages: [{ index: 0, state: 'completed', logPath: '/not-a-sequence.log' }] })).toEqual(
      {},
    );
  });

  it('shows a bounded stream while running', () => {
    const output = Array.from({ length: 20 }, (_, index) => `line ${index}`).join('\n');
    const view = bashResultView({ details: undefined, output, expanded: false, isPartial: true, isError: false });
    expect(view.lines).toHaveLength(12);
    expect(view.lines[0]).toBe('line 8');
    expect(view.status).toEqual({ glyph: '◐', tone: 'running', text: 'running' });
  });

  it('shows the error text with a failed footer when the tool threw', () => {
    const view = bashResultView({
      details: {},
      output: 'boom\nexit 1\n',
      expanded: false,
      isPartial: false,
      isError: true,
    });
    expect(view.lines).toEqual(['boom', 'exit 1']);
    expect(view.status).toEqual({ glyph: '✗', tone: 'error', text: 'failed' });
    const many = Array.from({ length: 15 }, (_, index) => `e${index}`).join('\n');
    const clipped = bashResultView({ details: {}, output: many, expanded: false, isPartial: false, isError: true });
    expect(clipped.lines).toHaveLength(12);
    expect(clipped.hidden).toBe(3);
    expect(bashResultView({ details: {}, output: many, expanded: true, isPartial: false, isError: true }).hidden).toBe(
      0,
    );
  });

  it('reports a promoted runner as background work', () => {
    const view = bashResultView({
      details: { promoted: true, runner: 'dev', id: 'r1' },
      output: '',
      expanded: false,
      isPartial: false,
      isError: false,
    });
    expect(view.lines).toEqual([]);
    expect(view.status).toEqual({ glyph: '●', tone: 'background', text: 'dev · r1 · background' });
    expect(
      bashResultView({ details: { promoted: true }, output: '', expanded: false, isPartial: false, isError: false })
        .status?.text,
    ).toBe('runner · background');
  });

  it('shows the tail with the summary footer, and marks exits and timeouts', () => {
    const ok = bashResultView({
      details: { tail: 'a\nb\n', tailLines: 2, lines: 2, fileSize: 4, runner: 'dev', exitCode: 0 },
      output: 'a\nb',
      expanded: false,
      isPartial: false,
      isError: false,
    });
    expect(ok.lines).toEqual(['a', 'b']);
    expect(ok.status).toEqual({ glyph: '✓', tone: 'ok', text: '2 lines · 4 B · dev' });

    const empty = bashResultView({
      details: { exitCode: 0 },
      output: '',
      expanded: false,
      isPartial: false,
      isError: false,
    });
    expect(empty.status).toEqual({ glyph: '✓', tone: 'ok', text: 'done' });

    const exit = bashResultView({
      details: { exitCode: 2, tail: 'x' },
      output: 'x',
      expanded: false,
      isPartial: false,
      isError: false,
    });
    expect(exit.status).toEqual({ glyph: '✗', tone: 'error', text: 'exit 2' });

    const timedOut = bashResultView({
      details: { timedOut: true, exitCode: null },
      output: '',
      expanded: false,
      isPartial: false,
      isError: false,
    });
    expect(timedOut.status).toEqual({ glyph: '✗', tone: 'error', text: 'timed out' });

    const unreported = bashResultView({
      details: { exitCode: null, tail: 'y' },
      output: 'y',
      expanded: false,
      isPartial: false,
      isError: false,
    });
    expect(unreported.status).toBeNull();

    const tail = Array.from({ length: 30 }, (_, index) => `t${index}`).join('\n');
    const clipped = bashResultView({
      details: { tail, tailLines: 30, exitCode: 0 },
      output: tail,
      expanded: false,
      isPartial: false,
      isError: false,
    });
    expect(clipped.lines).toHaveLength(12);
    expect(clipped.lines[0]).toBe('t18');
    expect(clipped.hidden).toBe(18);
    const whole = bashResultView({
      details: { tail, tailLines: 30, exitCode: 0 },
      output: tail,
      expanded: true,
      isPartial: false,
      isError: false,
    });
    expect(whole.lines).toHaveLength(30);
    expect(whole.hidden).toBe(0);
  });
});

describe('the bash background outcome', () => {
  const base = {
    id: 'bg-1',
    name: 'dev',
    pid: 1,
    command: 'pnpm dev',
    cwd: '/tmp',
    interactive: false,
    backend: 'rmux',
    state: 'running',
    promoted: true,
    startedAt: '2025-01-14T09:12:00.000Z',
    logPath: '/tmp/bg-1.log',
  } as const;
  const finishedAt = '2025-01-14T09:13:00.000Z';

  it('reads the runner, not the returned tool call', () => {
    expect(backgroundOutcome(undefined)).toEqual({ tone: 'info', badge: 'In background' });
    expect(backgroundOutcome(base)).toEqual({ tone: 'running', badge: 'In background' });
    expect(backgroundOutcome({ ...base, exit: { reason: 'completed', code: 0, signal: null, finishedAt } })).toEqual({
      tone: 'ok',
      badge: 'Completed · exit 0',
    });
    expect(
      backgroundOutcome({ ...base, exit: { reason: 'stopped', code: null, signal: 'SIGTERM', finishedAt } }),
    ).toEqual({ tone: 'neutral', badge: 'Stopped' });
    expect(backgroundOutcome({ ...base, exit: { reason: 'failed', code: 1, signal: null, finishedAt } })).toEqual({
      tone: 'error',
      badge: 'Failed · exit 1',
    });
  });
});
