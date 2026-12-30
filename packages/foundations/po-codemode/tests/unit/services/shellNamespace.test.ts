import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import type { PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import { BACKGROUND_CONTEXT, type Shell } from '@agimon-ai/po-core/platform';
import { PoProtocolError } from '@agimon-ai/po-core/sessionProtocol';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { createCodemodeRegistry } from '../../../src/services/codemodeRegistry';
import { createCodemodeTools } from '../../../src/services/codemodeTools';
import { createShellNamespace, MAX_SHELL_SAFETY_BYTES } from '../../../src/services/shellNamespace';
import type { ShellBashResult } from '../../../src/services/shellNamespace/type';

function fixture(
  shell?: Shell,
  policy: Pick<
    Parameters<typeof createShellNamespace>[0],
    'bashActive' | 'supervised' | 'variables' | 'hasShell' | 'hasSupervised'
  > = {
    bashActive: () => true,
  },
) {
  const controller = new AbortController();
  const cleanups: (() => void | Promise<void>)[] = [];
  const run: PoCodemodeRun = {
    sessionId: 'session',
    caller: 'main',
    signal: controller.signal,
    onDispose: (cleanup) => {
      cleanups.push(cleanup);
    },
    record: vi.fn(),
  };
  const resolveShell = vi.fn(() => shell);
  const namespace = createShellNamespace({
    run: Effect.runPromise,
    context: { sessionId: 'session', cwd: '/workspace', environment: { ADMITTED: 'yes', UNSET: undefined } },
    shell: resolveShell,
    ...policy,
  });
  const bash = namespace.bind(run).bash as (input: unknown) => Promise<ShellBashResult>;
  return {
    bash,
    resolveShell,
    namespace,
    run,
    controller,
    dispose: async () => {
      for (const cleanup of cleanups) await cleanup();
    },
  };
}

function backend() {
  const shell: Shell = {
    exec: vi.fn<Shell['exec']>(async () => ({ ok: true, value: { exitCode: 0 } })),
    cleanup: vi.fn(),
  };
  return shell;
}

describe('shell namespace', () => {
  it('reads fresh profile variables for foreground commands without retaining removed values', async () => {
    const shell = backend();
    let variables: Record<string, string> = { DEBUG: 'true' };
    const { bash, dispose } = fixture(shell, {
      bashActive: () => true,
      variables: () => ({ variables: () => Effect.succeed(variables) }),
    });
    await bash({ command: 'test', timeoutMs: 1000 });
    variables = {};
    await bash('test');
    expect(vi.mocked(shell.exec).mock.calls.map(([, options]) => options?.env)).toEqual([
      { ADMITTED: 'yes', DEBUG: 'true' },
      { ADMITTED: 'yes' },
    ]);
    await dispose();
  });

  it('requires both admission and a transport before advertising commands', () => {
    expect(fixture().namespace.eligible?.()).toBe(false);
    expect(fixture(backend(), { bashActive: () => false }).namespace.eligible?.()).toBe(false);
    const { namespace } = fixture(backend());
    expect(namespace.eligible?.()).toBe(true);
    expect(namespace.promptGuideline).toContain('foreground');
    expect(namespace.summary).not.toContain('Runner');
  });

  it('tracks availability for metadata and resolves live transports only at dispatch', async () => {
    const hasShell = vi.fn(() => false);
    const hasSupervised = vi.fn(() => false);
    const supervised = vi.fn(() => undefined);
    const { namespace, bash, resolveShell, dispose } = fixture(backend(), {
      bashActive: () => true,
      hasShell,
      hasSupervised,
      supervised,
    });
    expect(namespace.childTools).toEqual([]);
    expect(namespace.eligible?.()).toBe(false);
    expect(namespace.promptGuideline).toContain('foreground');

    hasSupervised.mockReturnValue(true);
    expect(namespace.summary).toContain('automatic background promotion');
    expect(namespace.declarations).toContain('Long commands return runnerId');
    expect(namespace.promptGuideline).toContain('auto-promotes with Runner');
    expect(namespace.eligible?.()).toBe(true);
    expect(namespace.childTools).toEqual([]);

    hasShell.mockReturnValue(true);
    hasSupervised.mockReturnValue(false);
    expect(namespace.childTools).toEqual(['bash']);
    expect(namespace.eligible?.()).toBe(true);
    expect(resolveShell).not.toHaveBeenCalled();
    expect(supervised).not.toHaveBeenCalled();

    await bash('start');
    expect(resolveShell).toHaveBeenCalledOnce();
    expect(supervised).toHaveBeenCalledOnce();
    await dispose();
  });

  it('keeps descriptions readable during Runner reload without falling back on dispatch', async () => {
    const shell = backend();
    const { namespace, bash, dispose } = fixture(shell, {
      bashActive: () => true,
      supervised: () => {
        throw new PoProtocolError({ code: 'reloading', message: 'Provider is reloading' });
      },
    });
    expect(namespace.summary).toBe(fixture(backend()).namespace.summary);
    expect(namespace.promptGuideline).toContain('foreground');
    expect(namespace.declarations).toBeDefined();
    await expect(bash('start')).rejects.toThrow('Provider is reloading');
    expect(shell.exec).not.toHaveBeenCalled();
    await dispose();
  });
  it('returns the existing runner id without spawning a second command', async () => {
    const shell = backend();
    const run = vi.fn(async () => ({ kind: 'promoted' as const, id: 'dev', logPath: '/logs/dev' }));
    const { bash, dispose, namespace } = fixture(shell, { bashActive: () => true, supervised: () => ({ run }) });
    expect(namespace.promptGuideline).toContain('auto-promotes with Runner');
    await expect(bash('start')).resolves.toMatchObject({ exitCode: null, runnerId: 'dev', logPath: '/logs/dev' });
    await dispose();
    expect(run).toHaveBeenCalledTimes(1);
    expect(shell.exec).not.toHaveBeenCalled();
  });
  it('retires the deadline after a successful command', async () => {
    const shell = backend();
    await fixture(shell).bash({ command: 'true', timeoutMs: 20 });
    const signal = vi.mocked(shell.exec).mock.calls[0]![2].abortSignal;
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(signal?.aborted).toBe(false);
  });

  it('passes run.callerToolNames to bashActive so subagents without bash are refused', async () => {
    const shell = backend();
    const bashActive = vi.fn((callerToolNames?: readonly string[]) =>
      callerToolNames === undefined ? true : callerToolNames.includes('bash'),
    );
    const current = fixture(shell, { bashActive });
    const childWithoutBash = current.namespace.bind({
      ...current.run,
      caller: 'child',
      callerToolNames: ['read', 'exec'],
    }).bash as (input: unknown) => Promise<ShellBashResult>;
    await expect(childWithoutBash({ command: 'echo blocked' })).rejects.toThrow(
      'shell.bash needs the bash tool in this session.',
    );
    expect(shell.exec).not.toHaveBeenCalled();
    expect(bashActive).toHaveBeenCalledWith(['read', 'exec']);
  });

  it('checks the applied bash policy for each command and fails closed if it is missing', async () => {
    const shell = backend();
    let active = true;
    const current = fixture(shell, { bashActive: () => active });
    await current.bash({ command: 'allowed' });
    active = false;
    await expect(current.bash({ command: 'blocked' })).rejects.toThrow(
      'shell.bash needs the bash tool in this session.',
    );
    await expect(fixture(shell, {}).bash({ command: 'unknown' })).rejects.toThrow(
      'shell.bash needs the bash tool in this session.',
    );
    expect(shell.exec).toHaveBeenCalledTimes(1);
  });
  it('separates stdout/stderr, returns nonzero exits, and uses only admitted cwd/environment', async () => {
    const shell = backend();
    vi.mocked(shell.exec).mockImplementation(async (command, options, context) => {
      expect(command).toBe('printf result');
      expect(options).toMatchObject({ cwd: '/workspace', env: { ADMITTED: 'yes' }, inheritEnv: false });
      expect(options?.env).not.toHaveProperty('UNSET');
      expect(context.abortSignal).toBeInstanceOf(AbortSignal);
      options?.onOutput?.('data', context, { stream: 'stdout' });
      options?.onOutput?.('warning', context, { stream: 'stderr' });
      return { ok: true, value: { exitCode: 7 } };
    });
    const current = fixture(shell);
    expect(await current.bash({ command: 'printf result' })).toEqual({
      stdout: 'data',
      stderr: 'warning',
      exitCode: 7,
    });
    expect(current.run.record).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'shell.bash', ok: false, args: { timeoutMs: 10_000 } }),
    );
    await current.dispose();
    expect(shell.cleanup).not.toHaveBeenCalled();
  });

  it('returns 100 KiB stdout intact with logPath on completed supervised runs', async () => {
    const shell = backend();
    const payload = 'x'.repeat(100 * 1024);
    const run = vi.fn(async () => ({
      kind: 'completed' as const,
      output: payload,
      exitCode: 0,
      logPath: '/logs/completed-100k.log',
    }));
    const { bash, dispose } = fixture(shell, { bashActive: () => true, supervised: () => ({ run }) });
    const result = await bash('cat 100k.txt');
    expect(result).toEqual({
      stdout: payload,
      stderr: '',
      exitCode: 0,
      logPath: '/logs/completed-100k.log',
    });
    expect(result.truncated).toBeUndefined();
    await dispose();
  });

  it('caps supervised stdout at MAX_SHELL_SAFETY_BYTES while surfacing logPath and truncated', async () => {
    const shell = backend();
    const run = vi.fn(async () => ({
      kind: 'completed' as const,
      output: 'y'.repeat(MAX_SHELL_SAFETY_BYTES + 256),
      exitCode: 0,
      logPath: '/logs/completed-huge.log',
    }));
    const { bash, dispose } = fixture(shell, { bashActive: () => true, supervised: () => ({ run }) });
    const result = await bash('cat huge.txt');
    expect(result).toEqual({
      stdout: 'y'.repeat(MAX_SHELL_SAFETY_BYTES) + '\n[truncated]',
      stderr: '',
      exitCode: 0,
      logPath: '/logs/completed-huge.log',
      truncated: true,
    });
    await dispose();
  });

  it('returns 100 KiB stdout intact on non-runner foreground runs without fake logPath', async () => {
    const shell = backend();
    const payload = 'z'.repeat(100 * 1024);
    vi.mocked(shell.exec).mockImplementation(async (_command, options, context) => {
      options?.onOutput?.(payload, context, { stream: 'stdout' });
      return { ok: true, value: { exitCode: 0 } };
    });
    const { bash } = fixture(shell);
    const result = await bash({ command: 'cat 100k.txt' });
    expect(result).toEqual({
      stdout: payload,
      stderr: '',
      exitCode: 0,
    });
    expect(result.logPath).toBeUndefined();
    expect(result.truncated).toBeUndefined();
  });

  it('bounds each non-runner output stream at 2 MiB and sets truncated without fake logPath', async () => {
    const shell = backend();
    vi.mocked(shell.exec).mockImplementation(async (_command, options, context) => {
      expect(options?.spill).toBeUndefined();
      for (const stream of ['stdout', 'stderr'] as const) {
        options?.onOutput?.('a'.repeat(MAX_SHELL_SAFETY_BYTES), context, { stream });
        options?.onOutput?.('extra', context, { stream });
      }
      return { ok: true, value: { exitCode: 0 } };
    });
    const { bash } = fixture(shell);
    const result = await bash({ command: 'large' });
    expect(result).toEqual({
      stdout: 'a'.repeat(MAX_SHELL_SAFETY_BYTES) + '\n[truncated]',
      stderr: 'a'.repeat(MAX_SHELL_SAFETY_BYTES) + '\n[truncated]',
      exitCode: 0,
      truncated: true,
    });
    expect(result.logPath).toBeUndefined();
  });

  it('caps UTF-8 multi-byte output by byte budget without splitting surrogate pairs', async () => {
    const shell = backend();
    // Each emoji is 4 UTF-8 bytes (2 UTF-16 code units). 1 byte prefix + 524,288 emojis = MAX_SHELL_SAFETY_BYTES + 1 bytes.
    const prefix = 'a';
    const emojiCount = MAX_SHELL_SAFETY_BYTES / 4;
    const payload = prefix + '😀'.repeat(emojiCount);
    const run = vi.fn(async () => ({
      kind: 'completed' as const,
      output: payload,
      exitCode: 0,
      logPath: '/logs/utf8.log',
    }));
    const { bash, dispose } = fixture(shell, { bashActive: () => true, supervised: () => ({ run }) });
    const result = await bash('cat utf8.txt');
    const kept = result.stdout.slice(0, -'\n[truncated]'.length);
    expect(result.truncated).toBe(true);
    expect(result.logPath).toBe('/logs/utf8.log');
    expect(Buffer.byteLength(kept, 'utf8')).toBeLessThanOrEqual(MAX_SHELL_SAFETY_BYTES);
    expect(kept).toBe(prefix + '😀'.repeat(emojiCount - 1));
    await dispose();
  });

  it('delivers 100 KiB supervised stdout intact to scripts and lets exec trim once to <= 16 KiB', async () => {
    const registry = createCodemodeRegistry();
    const shell = backend();
    const payload = 'HEAD-' + 'x'.repeat(100 * 1024) + '-TAIL';
    const run = vi.fn(async () => ({
      kind: 'completed' as const,
      output: payload,
      exitCode: 0,
      logPath: '/logs/exec-100k.log',
    }));
    const { namespace } = fixture(shell, { bashActive: () => true, supervised: () => ({ run }) });
    registry.register('@agimon-ai/po-codemode', namespace);
    let scriptSaw: ShellBashResult | undefined;
    const tools = createCodemodeTools({
      registry,
      isolate: () => ({
        abiVersion: 1,
        liveObjects: false,
        async run(request) {
          const { bash } = request.globals.shell as { bash(command: string): Promise<ShellBashResult> };
          scriptSaw = await bash('cat 100k.txt');
          return { ok: true, value: scriptSaw.stdout };
        },
      }),
    });
    const main = { sessionId: 'session', caller: 'main' } as unknown as PoHeadlessExecutionContext;
    const execResult = await tools.exec.execute(
      'trim-once',
      { code: 'return (await shell.bash("cat 100k.txt")).stdout' },
      undefined,
      undefined,
      main,
    );
    expect(scriptSaw).toEqual({
      stdout: payload,
      stderr: '',
      exitCode: 0,
      logPath: '/logs/exec-100k.log',
    });
    expect(execResult.isError).not.toBe(true);
    const body = execResult.content.find((part) => part.type === 'text')?.text ?? '';
    expect(body.length).toBeLessThanOrEqual(16_384 + 512);
    expect(body).toContain('HEAD-');
  });

  it.each([
    undefined,
    null,
    [],
    {},
    { command: '' },
    { command: ' ' },
    { command: 'x'.repeat(65537) },
    { command: 'x', timeoutMs: 0 },
    { command: 'x', timeoutMs: 120001 },
    { command: 'x', timeoutMs: 1.5 },
    { command: 'x', timeoutMs: '100' },
    { command: 'x', timeoutMs: NaN },
    { command: 'x', background: true },
    { command: 'x', interactive: true },
    { command: 'x', cwd: '/elsewhere' },
    { command: ['x'] },
  ])('rejects invalid or unsupported input %# before executing', async (input) => {
    const shell = backend();
    await expect(fixture(shell).bash(input)).rejects.toMatchObject({ code: 'member/invalid_args', ran: false });
    expect(shell.exec).not.toHaveBeenCalled();
  });

  it('preserves a declared search miss and does not excuse other failures', async () => {
    const shell = backend();
    vi.mocked(shell.exec)
      .mockResolvedValueOnce({ ok: true, value: { exitCode: 1 } })
      .mockResolvedValueOnce({ ok: true, value: { exitCode: 2 } });
    const { bash, run } = fixture(shell);
    for (const exitCode of [1, 2]) {
      await expect(bash({ command: 'search', expectedExitCode: 1 })).resolves.toMatchObject({ exitCode });
      expect(run.record).toHaveBeenLastCalledWith(expect.objectContaining({ ok: exitCode === 1 }));
    }
    await expect(bash({ command: 'search', expectedExitCode: 137 })).rejects.toThrow('expectedExitCode');
    expect(shell.exec).toHaveBeenCalledTimes(2);
  });

  it('unwraps exactly one command without losing execution options or joining commands', () => {
    const parse = fixture(backend()).namespace.safeParseArgs!;
    expect(parse('bash', [{ command: ['pwd'], timeoutMs: 42 }])).toMatchObject({
      success: true,
      args: [{ command: 'pwd', timeoutMs: 42 }],
      warnings: [expect.any(String)],
    });
    for (const args of [[{ command: ['a', 'b'] }], ['pwd', { cwd: 'x' }], [{ command: ['pwd'], cwd: 'x' }]])
      expect(parse('bash', args)).toMatchObject({ success: false });
  });

  it('documents command string shorthand and explains array mistakes clearly', async () => {
    const shell = backend();
    const current = fixture(shell);
    expect(current.namespace.declarations).toContain(
      'bash(input: string | { command: string; timeoutMs?: number; expectedExitCode?: number }): Promise<ShellBashResult>',
    );
    await expect(current.bash({ command: ['git', 'status'] })).rejects.toMatchObject({
      code: 'member/invalid_args',
      ran: false,
      message: expect.stringContaining('not an array'),
    });
    expect(shell.exec).not.toHaveBeenCalled();
  });

  it('takes a bare command string, also through the run alias', async () => {
    const shell = backend();
    const current = fixture(shell);
    const run = current.namespace.bind(current.run).run as (input: unknown) => Promise<ShellBashResult>;
    await expect(current.bash('echo one')).resolves.toMatchObject({ exitCode: 0 });
    await expect(run({ command: 'echo two' })).resolves.toMatchObject({ exitCode: 0 });
    expect(vi.mocked(shell.exec).mock.calls.map(([command]) => command)).toEqual(['echo one', 'echo two']);
  });

  it('refuses another session and unsupported hosts', async () => {
    const current = fixture();
    expect(() => current.namespace.bind({ ...current.run, sessionId: 'other' })).toThrow('another session');
    await expect(current.bash({ command: 'x' })).rejects.toThrow('not available on this host');
  });

  it('propagates backend execution failures', async () => {
    const shell = backend();
    vi.mocked(shell.exec).mockRejectedValue(new Error('spawn failed'));
    const current = fixture(shell);
    await expect(current.bash({ command: 'x' })).rejects.toThrow('spawn failed');
    expect(current.run.record).toHaveBeenCalledWith(expect.objectContaining({ ok: false, error: 'spawn failed' }));
  });

  it.each(['cancel', 'dispose', 'timeout'] as const)(
    'cancels the command on %s without cleaning up a shared shell',
    async (reason) => {
      const shell = backend();
      let started!: () => void;
      const ready = new Promise<void>((resolve) => {
        started = resolve;
      });
      vi.mocked(shell.exec).mockImplementation(
        (_command, _options, context) =>
          new Promise((resolve) => {
            started();
            context.abortSignal!.addEventListener('abort', () => resolve({ ok: true, value: { exitCode: 137 } }), {
              once: true,
            });
          }),
      );
      const current = fixture(shell);
      const pending = current.bash({ command: 'wait', timeoutMs: reason === 'timeout' ? 10 : 1000 });
      const outcome =
        reason === 'timeout'
          ? expect(pending).resolves.toEqual({
              stdout: '',
              stderr: '[timed out after 10 ms]',
              exitCode: null,
              timedOut: true,
            })
          : expect(pending).rejects.toThrow();
      await ready;
      if (reason === 'cancel') current.controller.abort(new Error('cancelled'));
      if (reason === 'dispose') await current.dispose();
      await outcome;
      expect(shell.cleanup).not.toHaveBeenCalled();
      if (reason === 'timeout') {
        vi.mocked(shell.exec).mockResolvedValue({ ok: true, value: { exitCode: 0 } });
        expect(await current.bash({ command: 'later' })).toEqual({ stdout: '', stderr: '', exitCode: 0 });
      } else await expect(current.bash({ command: 'later' })).rejects.toThrow();
    },
  );

  it('returns a timed-out result with partial output and a runner hint instead of a defect', async () => {
    const shell = backend();
    vi.mocked(shell.exec).mockImplementation(
      (_command, options, context) =>
        new Promise((_resolve, reject) => {
          options?.onOutput?.('building', context, { stream: 'stdout' });
          options?.onOutput?.('warn', context, { stream: 'stderr' });
          context.abortSignal!.addEventListener('abort', () => reject(context.abortSignal!.reason), { once: true });
        }),
    );
    const supervisedRun = vi.fn();
    const current = fixture(shell, { bashActive: () => true, supervised: () => ({ run: supervisedRun }) });
    await expect(current.bash({ command: 'pnpm build', timeoutMs: 10 })).resolves.toEqual({
      stdout: 'building',
      stderr: 'warn\n[timed out after 10 ms; omit timeoutMs to let long commands continue in the background]',
      exitCode: null,
      timedOut: true,
    });
    expect(supervisedRun).not.toHaveBeenCalled();
    expect(current.run.record).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'shell.bash',
        ok: false,
        error: 'Timed out after 10 ms',
        args: { timeoutMs: 10 },
      }),
    );
    await current.dispose();
  });

  it('runs real Bash and terminates a long-running command at its deadline', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'po-codemode-shell-'));
    const shell = createNodePlatform({
      homeDirectory: directory,
      temporaryDirectory: directory,
      sessionsRoot: path.join(directory, 'sessions'),
    }).env(directory);
    const namespace = createShellNamespace({
      run: Effect.runPromise,
      context: { sessionId: 'real', cwd: directory, environment: { ADMITTED: 'value' } },
      shell: () => shell,
      bashActive: () => true,
    });
    const controller = new AbortController();
    const bash = namespace.bind({ sessionId: 'real', signal: controller.signal, onDispose: () => undefined }).bash as (
      input: unknown,
    ) => Promise<ShellBashResult>;
    try {
      expect(await bash({ command: 'printf "%s" "$ADMITTED"; printf err >&2; exit 7' })).toEqual({
        stdout: 'value',
        stderr: 'err',
        exitCode: 7,
      });
      await expect(bash({ command: 'printf partial; sleep 5', timeoutMs: 1000 })).resolves.toEqual({
        stdout: 'partial',
        stderr: '[timed out after 1000 ms]',
        exitCode: null,
        timedOut: true,
      });
    } finally {
      controller.abort();
      await shell.cleanup(BACKGROUND_CONTEXT);
      await rm(directory, { recursive: true, force: true });
    }
  });
});

it('uses only the bounded child shell context and rechecks admission', async () => {
  const shell = backend();
  let allowed = true;
  const variables = vi.fn(() => ({ variables: () => Effect.succeed({ PARENT_ONLY: 'yes' }) }));
  const { namespace, run } = fixture(shell, { bashActive: () => allowed, variables });
  expect(namespace.childTools).toEqual(['bash']);
  const bash = namespace.bind({ ...run, caller: 'child', child: { cwd: '/child', environment: { CHILD: 'yes' } } })
    .bash as (input: string) => Promise<ShellBashResult>;
  await bash('pwd');
  expect(vi.mocked(shell.exec).mock.calls[0]![1]).toMatchObject({ cwd: '/child', inheritEnv: false });
  expect(vi.mocked(shell.exec).mock.calls[0]![1]!.env).toEqual({ CHILD: 'yes' });
  expect(variables).not.toHaveBeenCalled();
  allowed = false;
  expect(namespace.childTools).toEqual([]);
  await expect(bash('pwd')).rejects.toThrow(/needs the bash/);
});

it('projects only foreground bash for a bounded edge child and refuses background execution', async () => {
  const registry = createCodemodeRegistry();
  const shell = backend();
  const supervised = vi.fn();
  const { namespace } = fixture(shell, { bashActive: () => true, supervised: () => ({ run: supervised }) });
  registry.register('@agimon-ai/po-codemode', namespace);
  const child = {
    sessionId: 'session',
    caller: 'child',
    childCwd: '/child',
    restrictedTools: ['bash'],
  } as unknown as PoHeadlessExecutionContext;
  const tools = createCodemodeTools({
    registry,
    isolate: () => ({
      abiVersion: 1,
      liveObjects: false,
      async run(request) {
        const { bash } = request.globals.shell as { bash(command: string): Promise<ShellBashResult> };
        return { ok: true, value: await bash('pwd') };
      },
    }),
  });
  const catalog = await tools.discover.execute('list', {}, undefined, undefined, child);
  expect(JSON.stringify(catalog.content)).toContain('Run Bash in the foreground.');
  const background = await tools.exec.execute('bg', { code: 'pwd', background: true }, undefined, undefined, child);
  expect(background.isError).toBe(true);
  expect(shell.exec).not.toHaveBeenCalled();
  const result = await tools.exec.execute('fg', { code: 'pwd' }, undefined, undefined, child);
  expect(result.isError).not.toBe(true);
  expect(vi.mocked(shell.exec).mock.calls[0]![1]!.env).toEqual({});
  expect(supervised).not.toHaveBeenCalled();
});

it('checks discovery against the bound namespace', () => {
  for (const supervised of [undefined, () => ({ run: vi.fn() })]) {
    const { namespace, run } = fixture(undefined, { bashActive: () => true, supervised });
    assertCodemodeContract({
      namespace,
      run,
      examples: "shell.bash('pwd'); shell.bash({ command: 'pwd', timeoutMs: 100 });",
    });
  }
});

describe('shell namespace environment binding fencing', () => {
  it('enforces atomic snapshot fencing on A to B and A to B to A without notifications', async () => {
    const shell = backend();
    let current = { profileId: 'env-a', generation: 1, variables: { ENV_NAME: 'A1' } };
    const namespace = createShellNamespace({
      run: Effect.runPromise,
      context: { sessionId: 'session', cwd: '/workspace', environment: { ADMITTED: 'yes' } },
      shell: () => shell,
      bashActive: () => true,
      variables: () => ({
        variables: () => Effect.succeed(current.variables),
        snapshot: () => Effect.succeed(current),
      }),
    });
    const controller = new AbortController();
    const bash = namespace.bind({
      sessionId: 'session',
      caller: 'main',
      signal: controller.signal,
      onDispose: () => undefined,
      environmentBinding: { profileId: 'env-a', generation: 1 },
    }).bash as (input: unknown) => Promise<ShellBashResult>;

    await bash({ command: 'echo ok', timeoutMs: 1000 });
    expect(vi.mocked(shell.exec).mock.calls[0]![1]?.env).toEqual({ ADMITTED: 'yes', ENV_NAME: 'A1' });

    // Switch A -> B without firing any subscription notification.
    current = { profileId: 'env-b', generation: 2, variables: { ENV_NAME: 'B2' } };
    await expect(bash({ command: 'echo stale-b', timeoutMs: 1000 })).rejects.toThrow(
      'Environment changed. Start this action again.',
    );

    // Switch B -> A (same profileId, higher generation).
    current = { profileId: 'env-a', generation: 3, variables: { ENV_NAME: 'A3' } };
    await expect(bash({ command: 'echo stale-a', timeoutMs: 1000 })).rejects.toThrow(
      'Environment changed. Start this action again.',
    );
    expect(shell.exec).toHaveBeenCalledTimes(1);
  });

  it('passes trusted expectedBinding to supervised runner and rejects stale or withdrawn bindings locally', async () => {
    const shell = backend();
    let activeBinding: { profileId: string; generation: number } | undefined = { profileId: 'env-a', generation: 1 };
    let providerPresent = true;
    const supervisedRun = vi.fn(async () => ({ kind: 'completed' as const, output: 'ok', exitCode: 0 }));
    const namespace = createShellNamespace({
      run: Effect.runPromise,
      context: { sessionId: 'session', cwd: '/workspace', environment: { ADMITTED: 'yes' } },
      shell: () => shell,
      bashActive: () => true,
      supervised: () => ({ run: supervisedRun }),
      variables: () =>
        providerPresent
          ? {
              variables: () => Effect.succeed({}),
              binding: () => Effect.succeed(activeBinding!),
            }
          : undefined,
    });
    const controller = new AbortController();
    const bindingToken = { profileId: 'env-a', generation: 1 };
    const bash = namespace.bind({
      sessionId: 'session',
      caller: 'main',
      signal: controller.signal,
      onDispose: () => undefined,
      environmentBinding: bindingToken,
    }).bash as (input: unknown) => Promise<ShellBashResult>;

    // Mutating the caller token after bind cannot alter the trusted expectedBinding.
    bindingToken.generation = 99;
    await bash('echo supervised');
    expect(supervisedRun).toHaveBeenCalledTimes(1);
    expect(supervisedRun).toHaveBeenCalledWith('echo supervised', expect.any(AbortSignal), {
      profileId: 'env-a',
      generation: 1,
    });

    // Script input cannot supply an expectedBinding override.
    await expect(
      bash({ command: 'echo evil', expectedBinding: { profileId: 'env-b', generation: 2 } }),
    ).rejects.toThrow('shell.bash accepts only command, timeoutMs and expectedExitCode.');

    // Switch A -> B -> A blocks supervised dispatch locally.
    activeBinding = { profileId: 'env-b', generation: 2 };
    await expect(bash('echo stale-b')).rejects.toThrow('Environment changed. Start this action again.');
    activeBinding = { profileId: 'env-a', generation: 3 };
    await expect(bash('echo stale-a')).rejects.toThrow('Environment changed. Start this action again.');

    // Provider withdrawal fails closed.
    providerPresent = false;
    await expect(bash('echo withdrawn')).rejects.toThrow('Environment changed. Start this action again.');
    expect(supervisedRun).toHaveBeenCalledTimes(1);
  });

  it('enforces binding fencing on hostManagedEnvironment (Edge) without injecting variable overlays', async () => {
    const shell: Shell = {
      hostManagedEnvironment: true,
      exec: vi.fn<Shell['exec']>(async () => ({ ok: true, value: { exitCode: 0 } })),
      cleanup: vi.fn(),
    };
    let current = { profileId: 'edge-a', generation: 1 };
    const variablesSpy = vi.fn(() => Effect.succeed({ SECRET: 'must-not-inject' }));
    const snapshotSpy = vi.fn(() => Effect.succeed({ ...current, variables: { SECRET: 'must-not-inject' } }));
    const namespace = createShellNamespace({
      run: Effect.runPromise,
      context: { sessionId: 'session', cwd: '/workspace', environment: { ADMITTED: 'yes' } },
      shell: () => shell,
      bashActive: () => true,
      variables: () => ({
        variables: variablesSpy,
        snapshot: snapshotSpy,
        binding: () => Effect.succeed(current),
      }),
    });
    const controller = new AbortController();
    const bash = namespace.bind({
      sessionId: 'session',
      caller: 'main',
      signal: controller.signal,
      onDispose: () => undefined,
      environmentBinding: { profileId: 'edge-a', generation: 1 },
    }).bash as (input: unknown) => Promise<ShellBashResult>;

    await bash({ command: 'echo edge-ok', timeoutMs: 1000 });
    expect(variablesSpy).not.toHaveBeenCalled();
    expect(snapshotSpy).not.toHaveBeenCalled();
    expect(vi.mocked(shell.exec).mock.calls[0]![1]?.env).toEqual({ ADMITTED: 'yes' });

    current = { profileId: 'edge-a', generation: 3 };
    await expect(bash({ command: 'echo edge-stale', timeoutMs: 1000 })).rejects.toThrow(
      'Environment changed. Start this action again.',
    );
    expect(shell.exec).toHaveBeenCalledTimes(1);
  });

  it('discards late snapshot resolution if the run aborts while waiting', async () => {
    const shell = backend();
    let resolveSnapshot!: (value: { profileId: string; generation: number; variables: Record<string, string> }) => void;
    const namespace = createShellNamespace({
      run: Effect.runPromise,
      context: { sessionId: 'session', cwd: '/workspace', environment: { ADMITTED: 'yes' } },
      shell: () => shell,
      bashActive: () => true,
      variables: () => ({
        variables: () => Effect.succeed({}),
        snapshot: () =>
          Effect.promise(
            () =>
              new Promise((resolve) => {
                resolveSnapshot = resolve;
              }),
          ),
      }),
    });
    const controller = new AbortController();
    const bash = namespace.bind({
      sessionId: 'session',
      caller: 'main',
      signal: controller.signal,
      onDispose: () => undefined,
      environmentBinding: { profileId: 'env-a', generation: 1 },
    }).bash as (input: unknown) => Promise<ShellBashResult>;

    const pending = bash({ command: 'echo late', timeoutMs: 1000 });
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort(new Error('cancelled'));
    resolveSnapshot({ profileId: 'env-a', generation: 1, variables: { LATE: 'yes' } });
    await expect(pending).rejects.toThrow();
    expect(shell.exec).not.toHaveBeenCalled();
  });
});
