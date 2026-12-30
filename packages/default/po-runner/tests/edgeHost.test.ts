import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import type { PoDirectEventBus } from '@agimon-ai/po-core/hubChannel';
import type { PoApiContext } from '@agimon-ai/po-core/packageApi';
import {
  BACKGROUND_CONTEXT,
  ExecutionError,
  PO_FS_SERVICE,
  PO_SHELL_SERVICE,
  type FileSystem,
  type Shell,
} from '@agimon-ai/po-core/platform';
import type { PoServerScopeService, PoServiceContract } from '@agimon-ai/po-core/serverPlugin';
import { PO_SHELL_VARIABLES_CONTRACT } from '@agimon-ai/po-core/shell';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { createRunnerServerRoot } from '../src/extensions/workspaces/sessions/(backend)/_lib/serverRoot.edge';
import edgeSkill from '../src/extensions/workspaces/sessions/(backend)/resource/codemode-how-to-runner.server.edge';
import { EDGE_RUN_MAX_AGE_MS, edgeRunFolder } from '../src/services/edgeRunStore';
import { createRunnerApi } from '../src/services/runnerLogApi/index.edge';
import type { RunnerOutputResponse } from '../src/types/webRunnerLog';
import type { RunnerRunView } from '../src/types/webRunners';
import { runnerEffectsForTest } from './doubles';
const execution = {
  sessionId: 'edge-test',
  cwd: '/workspace',
  environment: { HOME: '/home/po', UNSET: undefined },
} as never as PoHeadlessExecutionContext;

const ok = (exitCode: number) => ({ ok: true as const, value: { exitCode } });
const err = (error: ExecutionError) => ({ ok: false as const, error });

type ScopeReader = Pick<PoServerScopeService, 'resolve'>;

/** A scope that resolves contracts by name from `values`. */
function scopeOf(values: Readonly<Record<string, unknown>>): ScopeReader {
  return { resolve: <T>(contract: PoServiceContract<T>) => values[contract.name] as T | undefined };
}

/** A plugin scope whose `po/shell` is `shell`, or unbound. */
function contextWith(shell?: Shell): ScopeReader {
  return scopeOf(shell === undefined ? {} : { [PO_SHELL_SERVICE]: shell });
}

function root(shell?: Shell, signal = new AbortController().signal) {
  return createRunnerServerRoot({
    path: path.posix,
    effects: runnerEffectsForTest(),
    scope: contextWith(shell),
    signal,
  });
}

/** Runs each command by looking up its scripted output and exit code. */
function fakeShell(script: Record<string, { output?: string; exitCode?: number; hang?: boolean }>) {
  const exec = vi.fn<Shell['exec']>(async (command, options, context) => {
    const step = script[String(command)] ?? {};
    if (step.hang)
      return new Promise((resolve) =>
        context.abortSignal?.addEventListener('abort', () =>
          resolve(err(new ExecutionError({ code: 'aborted', message: 'aborted' }))),
        ),
      );
    if (step.output) options?.onOutput?.(step.output, context, { stream: 'stdout' });
    return ok(step.exitCode ?? 0);
  });
  return { exec, authorizeCommand: () => true, cleanup: async () => undefined } as Shell & { exec: typeof exec };
}

function observedRoot(shell: Shell) {
  const published: { runs: RunnerRunView[] }[] = [];
  const bus: PoDirectEventBus = {
    publish: vi.fn((_type, _id, payload) => {
      published.push(payload as { runs: RunnerRunView[] });
    }),
    subscribe: () => () => undefined,
    close: () => undefined,
  };
  const runner = createRunnerServerRoot({
    path: path.posix,
    effects: runnerEffectsForTest(),
    scope: contextWith(shell),
    signal: new AbortController().signal,
    host: { context: { directEvents: bus, cwd: execution.cwd } } as never,
    agent: { context: execution } as never,
  });
  const handler = createRunnerApi(runner.value).start({ sessionId: execution.sessionId } as PoApiContext);
  const read = (path: string) => handler.fetch(new Request(`https://po.example${path}`));
  return { runner, bus, published, read };
}

const text = (result: { content: { type: string; text?: string }[] }) => result.content[0]?.text ?? '';

describe('runner on a host without subprocess supervision', () => {
  it('describes conditional foreground bash without advertising a runner namespace', async () => {
    const skill = await runnerEffectsForTest().run(edgeSkill.make);
    const instructions = skill.read();
    expect(instructions).toContain('When the host provides a shell');
    expect(instructions).toContain('foreground commands');
    expect(instructions).toContain('runner code-mode namespace are unavailable');
  });

  it('loads without a process registry and refuses Bash when the host binds no shell', async () => {
    const runner = root();
    expect(runner.value.sequences).toBeUndefined();
    await expect(
      runner.value.tool.execute('call', { command: ['true'] }, undefined, undefined, execution),
    ).rejects.toThrow('Subprocess supervision is unavailable on this host');
    await expect(
      runner.value.remoteTool.execute('call', { command: ['true'] }, undefined, undefined, execution),
    ).rejects.toThrow('Subprocess supervision is unavailable on this host');
  });

  it('keeps refusing when the bound shell reports it has none', async () => {
    const shell = {
      exec: async () =>
        err(new ExecutionError({ code: 'shell_unavailable', message: 'A Durable Object has no shell' })),
      authorizeCommand: () => true,
      cleanup: async () => undefined,
    } as Shell;
    await expect(
      root(shell).value.tool.execute('call', { command: ['true'] }, undefined, undefined, execution),
    ).rejects.toThrow('Subprocess supervision is unavailable on this host');
  });

  it('checks the whole batch and panel commands before environment access or launch', async () => {
    const read = vi.fn(() => execution.environment);
    const context = {
      ...execution,
      get environment() {
        return read();
      },
    };
    const shell = fakeShell({});
    delete shell.authorizeCommand;
    await expect(
      root(shell).value.tool.execute('call', { command: ['true'] }, undefined, undefined, context),
    ).rejects.toThrow('403: untrusted-project');
    const approve = vi.fn((command: string) => command === 'true');
    shell.authorizeCommand = approve;
    const { runner, published } = observedRoot(shell);
    await expect(
      runner.value.tool.execute('call', { command: ['true', 'npm run build'] }, undefined, undefined, context),
    ).rejects.toThrow('403: untrusted-project');
    await runner.value.command.execute('start -- ./hook', context);
    await vi.waitFor(() =>
      expect(published.at(-1)).toMatchObject({
        startFailure: { message: expect.stringContaining('403: untrusted-project') },
      }),
    );
    expect(approve).toHaveBeenCalledWith('./hook', execution.cwd, 'edge-bash');
    expect(read).not.toHaveBeenCalled();
    expect(shell.exec).not.toHaveBeenCalled();
    expect(runner.value.runners.runs.size).toBe(0);
    runner.onStop();
  });

  it('refuses a previously approved command after revocation during the batch', async () => {
    const shell = fakeShell({});
    shell.authorizeCommand = () => shell.exec.mock.calls.length === 0;
    await expect(
      root(shell).value.remoteTool.execute('call', { command: ['first', 'second'] }, undefined, undefined, execution),
    ).rejects.toThrow('403: untrusted-project');
    expect(shell.exec.mock.calls.map(([command]) => command)).toEqual(['first']);
  });

  it('expires finished output at six hours without another launch or restart', async () => {
    const { runner, read, published } = observedRoot(fakeShell({}));
    await runner.value.tool.execute('call', { command: ['first'] }, undefined, undefined, execution);
    const run = published.at(-1)!.runs[0]!;
    const route = '/runners/' + run.id + '/log';
    const expiry = Date.parse(run.exit!.finishedAt) + EDGE_RUN_MAX_AGE_MS;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(expiry - 1);
    try {
      expect((await read(route)).status).toBe(200);
      clock.mockReturnValue(expiry);
      for (const suffix of ['', '/read', '/stream']) expect((await read(route + suffix)).status).toBe(404);
      runner.value.runners.publish();
      expect(published.at(-1)?.runs).toEqual([]);
    } finally {
      clock.mockRestore();
      runner.onStop();
    }
  });

  it('resolves the active profile for each command in an authorized batch', async () => {
    const shell = fakeShell({ first: {}, second: {} });
    const variables = vi
      .fn()
      .mockReturnValueOnce(Effect.succeed({ MODE: 'dev' }))
      .mockReturnValueOnce(Effect.succeed({}));
    const runner = createRunnerServerRoot({
      path: path.posix,
      effects: runnerEffectsForTest(),
      scope: scopeOf({ [PO_SHELL_SERVICE]: shell, [PO_SHELL_VARIABLES_CONTRACT.name]: { variables } }),
      signal: new AbortController().signal,
    });
    await runner.value.tool.execute('call', { command: ['first', 'second'] }, undefined, undefined, execution);
    expect(shell.exec.mock.calls.map(([, options]) => options?.env)).toEqual([
      { HOME: '/home/po', MODE: 'dev' },
      { HOME: '/home/po' },
    ]);
    runner.onStop();
  });

  it('does not read or forward session variables for host-managed shells', async () => {
    const shell = Object.assign(fakeShell({ 'echo hello': { output: 'hello' } }), { hostManagedEnvironment: true });
    const context = Object.create(execution, {
      environment: {
        get: () => {
          throw new Error('unexpected environment read');
        },
      },
    });
    await root(shell).value.tool.execute('call', { command: ['echo hello'] }, undefined, undefined, context);
    expect(shell.exec.mock.calls[0]?.[1]?.env).toEqual({});
    expect(shell.exec.mock.calls[0]?.[1]?.inheritEnv).toBe(false);
  });

  it('accepts no matches only for the declared command', async () => {
    const shell = fakeShell({ search: { exitCode: 1 }, check: { exitCode: 1 } });
    const result = await root(shell).value.tool.execute(
      'call',
      { command: ['search', 'check', 'never'], expectedExitCodes: [1] },
      undefined,
      undefined,
      execution,
    );
    expect(result).toMatchObject({ isError: true, details: { expected_exit_count: 1, exit_code: 1 } });
    expect(text(result)).toBe('$ search\n(exit 1)\n$ check\n(exit 1)');
  });

  it('runs commands in the bound shell, in order, stopping on the first failure', async () => {
    const shell = fakeShell({ 'echo hi': { output: 'hi\n' }, false: { output: 'boom\n', exitCode: 1 } });
    const result = await root(shell).value.tool.execute(
      'call',
      { command: ['echo hi', 'false', 'never'] },
      undefined,
      undefined,
      execution,
    );
    expect(shell.exec.mock.calls.map(([command]) => command)).toEqual(['echo hi', 'false']);
    expect(shell.exec.mock.calls[0]?.[1]).toMatchObject({
      cwd: '/workspace',
      env: { HOME: '/home/po' },
      inheritEnv: false,
    });
    expect(text(result)).toBe('$ echo hi\n(exit 0)\n$ false\n(exit 1)\nboom\n');
  });

  it('stops a command at its timeout and reports it', async () => {
    const shell = fakeShell({ 'sleep 9': { hang: true } });
    const result = await root(shell).value.tool.execute(
      'call',
      { command: ['sleep 9'], timeout: 1 },
      undefined,
      undefined,
      execution,
    );
    expect(text(result)).toContain('(timed out after 1 seconds)');
  });

  it('stops a running command from the runners command and records it as stopped', async () => {
    const { runner, published } = observedRoot(fakeShell({ 'sleep 9': { hang: true } }));
    const running = runner.value.tool.execute(
      'call',
      { command: ['sleep 9', 'echo after'] },
      undefined,
      undefined,
      execution,
    );
    await vi.waitFor(() => expect(published.at(-1)?.runs[0]?.state).toBe('running'));
    const id = published.at(-1)!.runs[0]!.id;
    await expect(runner.value.command.execute('stop missing', execution)).rejects.toThrow(
      "No running runner 'missing'",
    );
    await runner.value.command.execute(`stop ${id}`, execution);
    expect(text(await running)).toContain('(stopped)');
    expect(published.at(-1)!.runs).toHaveLength(1);
    expect(published.at(-1)!.runs[0]).toMatchObject({ id, state: 'completed', exit: { reason: 'stopped' } });
    await expect(runner.value.command.execute(`stop ${id}`, execution)).rejects.toThrow('No running runner');
    runner.onStop();
  });

  it('stops every running command with one stop --all', async () => {
    const { runner, published } = observedRoot(fakeShell({ 'sleep 9': { hang: true }, 'sleep 8': { hang: true } }));
    const first = runner.value.tool.execute('one', { command: ['sleep 9'] }, undefined, undefined, execution);
    const second = runner.value.tool.execute('two', { command: ['sleep 8'] }, undefined, undefined, execution);
    await vi.waitFor(() => expect(published.at(-1)?.runs.filter((run) => run.state === 'running')).toHaveLength(2));
    await runner.value.command.execute('stop --all', execution);
    expect(text(await first)).toContain('(stopped)');
    expect(text(await second)).toContain('(stopped)');
    expect(published.at(-1)!.runs.map((run) => run.exit?.reason)).toEqual(['stopped', 'stopped']);
    runner.onStop();
  });

  it('refuses background and interactive commands', async () => {
    const shell = fakeShell({});
    for (const extra of [{ background: true }, { interactive: true }])
      await expect(
        root(shell).value.tool.execute('call', { command: ['npm run dev'], ...extra }, undefined, undefined, execution),
      ).rejects.toThrow(/foreground/u);
    expect(shell.exec).not.toHaveBeenCalled();
  });

  it('honours owner cancellation before running anything', async () => {
    const owner = new AbortController();
    const shell = fakeShell({});
    const runner = root(shell, owner.signal);
    owner.abort(new Error('owner ended'));
    await expect(
      runner.value.tool.execute('call', { command: ['true'] }, undefined, undefined, execution),
    ).rejects.toThrow('owner ended');
    expect(shell.exec).not.toHaveBeenCalled();
  });

  it('refuses access after its session closes', async () => {
    const runner = root(fakeShell({}));
    runner.onStop();
    await expect(
      runner.value.tool.execute('call', { command: ['true'] }, undefined, undefined, execution),
    ).rejects.toThrow('Runner session is disposed');
  });

  it('retains bounded runs and publishes the existing channel payload', async () => {
    const { runner, bus, published, read } = observedRoot(
      fakeShell({ a: { output: 'a'.repeat(40000) }, b: { exitCode: 7 } }),
    );
    await runner.value.tool.execute('call', { command: ['a', 'b', 'never'] }, undefined, undefined, execution);
    const records = [...runner.value.runners.runs.values()];
    expect(records).toHaveLength(2);
    expect(records[0]?.output).toHaveLength(32768);
    expect(records[0]?.truncated).toBe(true);
    expect(records[0]?.run).toMatchObject({
      state: 'completed',
      command: 'a',
      cwd: '/workspace',
      exit: { reason: 'completed', code: 0 },
    });
    expect(records[1]?.run.exit).toMatchObject({ reason: 'failed', code: 7 });
    expect(Date.parse(records[0]!.run.exit!.finishedAt)).toBeGreaterThanOrEqual(Date.parse(records[0]!.run.startedAt));
    // The first report is the empty list sent at start, before any run.
    expect(published[0]?.runs).toEqual([]);
    expect(published[1]?.runs[0]?.state).toBe('running');
    expect(bus.publish).toHaveBeenLastCalledWith('runner_runs', execution.sessionId, {
      runs: records.map(({ run }) => run),
      sessionDirectory: '/workspace',
    });
    const bytes = (await (await read(`/runners/${records[0]!.run.id}/log/read?from=0`)).json()) as RunnerOutputResponse;
    expect(bytes).toMatchObject({ reset: true, offset: 40000, ended: true, hasMore: false });
    expect(atob(bytes.chunk)).toHaveLength(32768);
    const stream = await (await read(`/runners/${records[0]!.run.id}/log/stream?from=1`)).text();
    const event = JSON.parse(/^data: (.+)$/mu.exec(stream)![1]!);
    expect(event).toMatchObject({
      generation: records[0]!.run.id,
      reset: true,
      truncated: true,
      offset: 40000,
      ended: true,
    });
    expect(event.lines[0]).toHaveLength(32768);
    runner.onStop();
    expect(runner.value.runners.runs.size).toBe(0);
  });

  it('serves slices, grep context, UTF-8 bytes and finished follow streams', async () => {
    const { runner, published, read } = observedRoot(fakeShell({ print: { output: 'one\nCAFÉ\nthree\nlast' } }));
    await runner.value.tool.execute('call', { command: ['print'] }, undefined, undefined, execution);
    const id = published.at(-1)!.runs[0]!.id;
    const path = `/runners/${id}/log`;
    expect(await (await read(`${path}?lines=2`)).json()).toMatchObject({
      text: 'three\nlast',
      lineCount: 2,
      totalLines: 4,
      running: false,
      completeBytes: 16,
    });
    expect(await (await read(`${path}?grep=caf&ignoreCase=true&contextLines=1`)).json()).toMatchObject({
      text: 'one\nCAFÉ\nthree',
      lineNumbers: [1, 2, 3],
    });
    const bytes = (await (await read(`${path}/read?from=4`)).json()) as RunnerOutputResponse;
    expect(new TextDecoder().decode(Uint8Array.from(atob(bytes.chunk), (c) => c.charCodeAt(0)))).toBe(
      'CAFÉ\nthree\nlast',
    );
    expect(bytes).toMatchObject({ reset: false, ended: true, exists: true });
    const stream = await (await read(`${path}/stream?from=16`)).text();
    expect(stream).toContain('event: append');
    expect(stream).toMatch(/"lines":\["last"\],"offset":20,.*"ended":true/u);
    expect((await read(`${path}/read?from=-1`)).status).toBe(400);
    expect((await read('/runners/missing/log')).status).toBe(404);
    expect((await read(`/runners/${id}/screen/read`)).status).toBe(503);
    // Another session's root has its own records: this run is not reachable from its API.
    const other = createRunnerApi(observedRoot(fakeShell({})).runner.value).start({} as PoApiContext);
    expect((await other.fetch(new Request(`https://po.example${path}`))).status).not.toBe(200);
    runner.onStop();
  });

  it('pages multi-byte output within the finite read byte ceiling', async () => {
    const output = '界'.repeat(32768);
    const { runner, published, read } = observedRoot(fakeShell({ unicode: { output } }));
    await runner.value.tool.execute('call', { command: ['unicode'] }, undefined, undefined, execution);
    const path = `/runners/${published.at(-1)!.runs[0]!.id}/log/read`;
    const first = (await (await read(path)).json()) as RunnerOutputResponse;
    expect(first).toMatchObject({ offset: 65536, hasMore: true, ended: false });
    const second = (await (await read(`${path}?from=${first.offset}`)).json()) as RunnerOutputResponse;
    expect(second).toMatchObject({ offset: 98304, hasMore: false, ended: true });
    expect(
      new TextDecoder().decode(Uint8Array.from(atob(first.chunk) + atob(second.chunk), (c) => c.charCodeAt(0))),
    ).toBe(output);
    runner.onStop();
  });

  it('launches the panel command as a foreground run and serves running output', async () => {
    let settle: () => void = () => undefined;
    const shell = {
      exec: vi.fn<Shell['exec']>(async (_command, options, context) => {
        options?.onOutput?.('live\n', context, { stream: 'stdout' });
        await new Promise<void>((resolve) => {
          settle = resolve;
        });
        return ok(0);
      }),
      authorizeCommand: () => true,
      cleanup: async () => undefined,
    } as Shell;
    const { runner, published, read } = observedRoot(shell);
    // The command returns while the run is still going, so the session can take its stop.
    await runner.value.command.execute('start cwd="/some folder" interactive=prefer -- echo live', execution);
    const id = published.at(-1)!.runs[0]!.id;
    expect(published.at(-1)!.runs[0]).toMatchObject({
      command: 'echo live',
      cwd: '/some folder',
      state: 'running',
      interactive: false,
    });
    expect(await (await read(`/runners/${id}/log`)).json()).toMatchObject({ text: 'live', running: true });
    expect(await (await read(`/runners/${id}/log/read`)).json()).toMatchObject({ ended: false });
    settle();
    await vi.waitFor(() => expect(published.at(-1)!.runs[0]!.exit).toMatchObject({ reason: 'completed', code: 0 }));
    runner.onStop();
  });

  it('retains timeouts and thrown shell failures with terminal states', async () => {
    const timed = observedRoot(fakeShell({ slow: { hang: true } }));
    await timed.runner.value.tool.execute('call', { command: ['slow'], timeout: 1 }, undefined, undefined, execution);
    expect(timed.published.at(-1)!.runs[0]!.exit).toMatchObject({ reason: 'timed_out', code: null });
    timed.runner.onStop();
    const failed = observedRoot({
      exec: async () => {
        throw new Error('broken');
      },
      authorizeCommand: () => true,
      cleanup: async () => undefined,
    } as Shell);
    await expect(
      failed.runner.value.tool.execute('call', { command: ['bad'] }, undefined, undefined, execution),
    ).rejects.toThrow('broken');
    expect(failed.published.at(-1)!.runs[0]!.exit).toMatchObject({ reason: 'launcher_error', code: null });
    failed.runner.onStop();
  });

  it('does not retain shell_unavailable and refuses panel launch', async () => {
    const { runner, read, published } = observedRoot({
      exec: async () => err(new ExecutionError({ code: 'shell_unavailable', message: 'none' })),
      authorizeCommand: () => true,
      cleanup: async () => undefined,
    } as Shell);
    await runner.value.command.execute('start -- true', execution);
    await vi.waitFor(() =>
      expect(published.at(-1)).toMatchObject({
        runs: [],
        startFailure: { message: 'Subprocess supervision is unavailable on this host.' },
      }),
    );
    expect(runner.value.runners.runs.size).toBe(0);
    expect((await read('/runners/missing/log')).status).toBe(503);
    runner.onStop();
  });

  it('reports log and input endpoints as unavailable, never as successful empty results', async () => {
    const handler = createRunnerApi({}).start({} as PoApiContext);
    for (const path of ['/runs', '/runs/invented/log', '/runs/invented/input']) {
      const response = await handler.fetch(new Request(`https://po.example${path}`));
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({
        error: 'Subprocess supervision is unavailable on this host.',
        code: 'unavailable',
      });
    }
    handler.close();
  });

  it('keeps a finished run in the session files, serves it after a restart, and drops it after six hours', async () => {
    const home = mkdtempSync(path.join(tmpdir(), 'po-edge-runs-'));
    try {
      const fs: FileSystem = createNodePlatform({ homeDirectory: home }).env(home);
      const environment = { HOME: '/not-admitted' };
      const scope = scopeOf({
        [PO_SHELL_SERVICE]: fakeShell({ 'echo kept': { output: 'kept\n' } }),
        [PO_FS_SERVICE]: fs,
      });
      const start = () => {
        const runner = createRunnerServerRoot({
          path: path.posix,
          effects: runnerEffectsForTest(),
          scope,
          signal: new AbortController().signal,
          host: { context: { cwd: execution.cwd, environment, homeDirectory: home } } as never,
          agent: { context: execution } as never,
        });
        const handler = createRunnerApi(runner.value).start({ sessionId: execution.sessionId } as PoApiContext);
        return { runner, read: (route: string) => handler.fetch(new Request(`https://po.example${route}`)) };
      };
      const folder = edgeRunFolder(path.posix, environment, home, execution.sessionId);
      // The Cloudflare host routes exactly this folder to its bucket.
      expect(folder).toBe(`${home}/.po/agent/po-runner-logs/edge-test`);
      const first = start();
      await first.runner.value.tool.execute('call', { command: ['echo kept'] }, undefined, undefined, execution);
      const [id] = [...first.runner.value.runners.runs.keys()];
      const file = `${folder}/${id}.json`;
      const exists = async () => (await fs.exists(file, BACKGROUND_CONTEXT)) as { ok: boolean; value?: boolean };
      expect(await exists()).toMatchObject({ ok: true, value: true });
      const record = first.runner.value.runners.runs.get(id!)!;
      for (const state of ['running', 'completed']) {
        const run = { ...record.run, state, id: state, name: 'Computer', command: '[approved operation]' };
        await fs.writeFile(
          folder + '/' + state + '.json',
          JSON.stringify({ run, output: 'private' }),
          BACKGROUND_CONTEXT,
        );
      }
      first.runner.onStop();

      const restarted = start();
      const log = await restarted.read(`/runners/${id}/log`);
      expect(log.status).toBe(200);
      expect([...restarted.runner.value.runners.runs.keys()]).toEqual([id]);
      for (const state of ['running', 'completed'])
        expect(await fs.exists(folder + '/' + state + '.json', BACKGROUND_CONTEXT)).toMatchObject({ value: true });
      expect(await log.json()).toMatchObject({ running: false, text: 'kept' });
      restarted.runner.onStop();

      // The same file, finished seven hours ago.
      const stored = await fs.readTextFile(file, BACKGROUND_CONTEXT);
      if (!stored.ok) throw new Error(stored.error.message);
      const old = JSON.parse(stored.value) as { run: { exit: { finishedAt: string } } };
      old.run.exit.finishedAt = new Date(Date.now() - EDGE_RUN_MAX_AGE_MS - 3_600_000).toISOString();
      await fs.writeFile(file, JSON.stringify(old), BACKGROUND_CONTEXT);
      const later = start();
      await vi.waitFor(async () => expect(await exists()).toMatchObject({ ok: true, value: false }));
      expect(later.runner.value.runners.runs.size).toBe(0);
      later.runner.onStop();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
