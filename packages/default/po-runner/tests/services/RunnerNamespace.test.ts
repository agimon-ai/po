import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { LogReader } from '../../src/services/logReader';
import { createRunnerNamespace } from '../../src/services/runnerNamespace';
import { createRunnerOperations, type RunnerOperationsOptions } from '../../src/services/runnerOperations';
import type { RunnerRecord } from '../../src/types/runnerRegistry';
import type { RunnerSequenceRecord } from '../../src/types/runnerSequence';
import { runnerEffectsForTest } from '../doubles';
import { createTestRunnerPlatform } from '../helpers/platform';

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function fixture() {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'runner-controls-'));
  directories.push(directory);
  const record: RunnerRecord = {
    id: 'run-1',
    name: 'test',
    pid: 123,
    command: 'test',
    cwd: directory,
    logPath: path.join(directory, 'run-1.log'),
    interactive: true,
    sessionId: 'session-1',
    startedAt: new Date(0).toISOString(),
    state: 'running',
    promoted: true,
    backend: 'rmux',
    backendTarget: 'pane-1',
    hostPid: 456,
  };
  const registry = {
    get: vi.fn(async () => record),
    listBySession: vi.fn(async () => [record]),
    listAll: vi.fn(async () => [record]),
    requestTermination: vi.fn(async () => record),
    complete: vi.fn(async () => record),
  };
  const launcher = { stop: vi.fn(async () => true) };
  const backend = { stop: vi.fn(async () => true), input: vi.fn(async () => true) };
  const operations = createRunnerOperations({
    effects: runnerEffectsForTest(),
    sessionId: 'session-1',
    registry,
    launcher,
    rmuxBackend: backend,
    processControl: { isAlive: () => false },
    paths: { logPathFor: (id: string) => path.join(directory, `${id}.log`), logDirectory: () => directory },
    logReader: new LogReader(createTestRunnerPlatform()),
    fs: createNodePlatform().env(directory),
  } as unknown as RunnerOperationsOptions);
  const cancellation = new AbortController();
  const cleanups: (() => void | Promise<void>)[] = [];
  const available = vi.fn();
  const namespace = createRunnerNamespace({
    effects: runnerEffectsForTest(),
    sessionId: record.sessionId,
    operations,
    assertAvailable: available,
  });
  const bind = (sessionId = record.sessionId) =>
    namespace.bind({
      sessionId,
      signal: cancellation.signal,
      onDispose: (cleanup) => cleanups.push(cleanup),
    }) as Record<string, (input?: unknown) => Promise<unknown>>;
  return {
    directory,
    record,
    registry,
    launcher,
    backend,
    operations,
    cancellation,
    cleanups,
    namespace,
    bind,
    available,
  };
}

describe('runner controls', () => {
  it('returns detached session-owned records and refuses another session at bind and lookup', async () => {
    const f = await fixture();
    expect(() => f.bind('another-session')).toThrow(/another session/u);
    const result = (await f.bind().status({ id: f.record.id })) as RunnerRecord;
    result.name = 'changed';
    expect(f.record.name).toBe('test');
    expect(f.registry.get).toHaveBeenCalledWith(f.record.id, 'session-1');
    f.record.sessionId = 'another-session';
    await expect(f.operations.status(f.record.id)).rejects.toThrow(/another session/u);
    await expect(f.operations.list()).rejects.toThrow(/another session/u);
  });

  it('rejects unknown fields, unsafe IDs, invalid limits and input before dispatch', async () => {
    const f = await fixture();
    const api = f.bind();
    for (const input of [{ id: '../escape' }, { id: '..' }, { id: 'ok', path: '/tmp/secret' }, { id: '' }])
      await expect(api.status(input)).rejects.toThrow();
    for (const input of [
      { id: 'run-1', lines: 5001 },
      { id: 'run-1', tail: 0 },
      { id: 'run-1', tail: 5001 },
      { id: 'run-1', lines: 10, tail: 10 },
      { id: 'run-1', contextLines: -1 },
      { id: 'run-1', grep: 12 },
    ])
      await expect(api.logs(input)).rejects.toMatchObject({ code: 'member/invalid_args', ran: false });
    await expect(api.input({ id: 'run-1', text: 'x'.repeat(4097) })).rejects.toMatchObject({
      code: 'member/invalid_args',
      ran: false,
    });
    await expect(api.logs({ id: 'run-1', offset: 30 })).rejects.toMatchObject({
      code: 'member/invalid_args',
      ran: false,
      message: expect.stringContaining('Allowed: id, lines, tail, grep, ignoreCase, contextLines'),
    });
    await expect(api.status('../escape')).rejects.toThrow();
    expect(f.registry.get).not.toHaveBeenCalled();
    expect(f.backend.input).not.toHaveBeenCalled();
  });

  it('supports tail as an alias for lines in runner.logs', async () => {
    const f = await fixture();
    await writeFile(f.record.logPath, ['line-1', 'line-2', 'line-3', 'line-4', 'line-5'].join('\n') + '\n');
    const logs = (await f.bind().logs({ id: f.record.id, tail: 2 })) as {
      text: string;
      lineCount: number;
      totalLines: number;
      truncated: boolean;
    };
    expect(logs.text).toBe('line-4\nline-5\n');
    expect(logs.lineCount).toBe(2);
    expect(logs.totalLines).toBe(5);
    expect(logs.truncated).toBe(true);
  });

  it('reports scan truncation when an ASCII log contains only one long line', async () => {
    const f = await fixture();
    await writeFile(f.record.logPath, 'x'.repeat(1024 * 1024));
    const logs = (await f.bind().logs({ id: f.record.id })) as {
      text: string;
      truncated: boolean;
      totalLines: number;
    };
    expect(logs.totalLines).toBe(1);
    expect(logs.text).toContain('[line truncated]');
    expect(Buffer.byteLength(logs.text)).toBeLessThan(1024 * 1024);
    expect(logs.truncated).toBe(true);
  });

  it('bounds huge single lines and blocks stored-path and symlink escapes', async () => {
    const f = await fixture();
    await writeFile(f.record.logPath, '界'.repeat(100_000));
    const logs = (await f.bind().logs(f.record.id)) as { text: string; truncated: boolean };
    expect(Buffer.byteLength(logs.text)).toBeLessThanOrEqual(64 * 1024);
    expect(logs.truncated).toBe(true);
    f.record.logPath = path.join(f.directory, '..', 'foreign.log');
    await expect(f.operations.logs(f.record.id)).rejects.toThrow(/admitted session/u);
    f.record.logPath = path.join(f.directory, 'run-1.log');
    const foreign = await mkdtemp(path.join(os.tmpdir(), 'runner-foreign-'));
    directories.push(foreign);
    await writeFile(path.join(foreign, 'secret'), 'secret');
    await rm(f.record.logPath);
    await symlink(path.join(foreign, 'secret'), f.record.logPath);
    await expect(f.operations.logs(f.record.id)).rejects.toThrow(/outside its session/u);
  });

  it('normalizes interactive input and refuses completed or noninteractive processes', async () => {
    const f = await fixture();
    const api = f.bind();
    await expect(api.input({ id: f.record.id, text: 'y', enter: true })).resolves.toEqual({
      id: f.record.id,
      delivered: true,
    });
    expect(f.backend.input).toHaveBeenCalledWith('pane-1', 'y\n');
    f.record.interactive = false;
    await expect(api.input({ id: f.record.id, text: 'y' })).rejects.toThrow(/interactive/u);
    f.record.interactive = true;
    f.record.state = 'completed';
    await expect(api.input({ id: f.record.id, text: 'y' })).rejects.toThrow(/interactive/u);
    expect(f.backend.input).toHaveBeenCalledTimes(1);
  });

  it('keeps per-run failures and continues stopping the remaining processes', async () => {
    const f = await fixture();
    const second = { ...f.record, id: 'run-2' };
    f.registry.listBySession.mockResolvedValueOnce([f.record, second]);
    f.registry.get.mockRejectedValueOnce(new Error('lookup failed')).mockResolvedValueOnce(second);
    await expect(f.bind().stopAll()).resolves.toEqual([
      { id: f.record.id, stopped: false, reason: 'Error: lookup failed' },
      { id: second.id, stopped: true },
    ]);
    expect(f.registry.complete).toHaveBeenCalledOnce();
  });

  it('finishes stop bookkeeping after dispatch even when the caller aborts', async () => {
    const f = await fixture();
    f.backend.stop.mockImplementation(async () => {
      f.cancellation.abort();
      return true;
    });
    await expect(f.bind().stop({ id: f.record.id, reason: 'finished' })).rejects.toThrow();
    expect(f.registry.requestTermination).toHaveBeenCalledWith(
      f.record.id,
      { reason: 'stopped', terminationReason: 'user_stop', stopReason: 'finished' },
      'session-1',
    );
    expect(f.registry.complete).toHaveBeenCalledOnce();
  });

  it('checks cancellation after an asynchronous lookup and before input dispatch', async () => {
    const f = await fixture();
    f.registry.get.mockImplementation(async () => {
      f.cancellation.abort();
      return f.record;
    });
    await expect(f.bind().input({ id: f.record.id, text: 'y' })).rejects.toThrow();
    expect(f.backend.input).not.toHaveBeenCalled();
    expect(f.backend.stop).not.toHaveBeenCalled();
  });

  it('invalidates bindings on disposal without stopping supervised work', async () => {
    const f = await fixture();
    const api = f.bind();
    await f.cleanups[0]();
    await expect(api.list()).rejects.toThrow(/disposed/u);
    expect(f.registry.get).not.toHaveBeenCalled();
    expect(f.backend.stop).not.toHaveBeenCalled();
  });

  it('routes process controls without passing process IDs to a sequence-only store', async () => {
    const f = await fixture();
    const get = vi.fn(async () => {
      throw new Error('Expected a sequence ID returned by Bash.');
    });
    const sequences = { get, list: async () => [], stop: vi.fn(async () => ({ requested: true })) };
    const api = createRunnerNamespace({
      effects: runnerEffectsForTest(),
      sessionId: 'session-1',
      operations: f.operations,
      sequences,
      assertAvailable() {},
    }).bind({ sessionId: 'session-1', signal: f.cancellation.signal, onDispose() {} }) as Record<
      string,
      (input?: unknown) => Promise<unknown>
    >;
    expect(await api.status({ id: f.record.id })).toMatchObject({ id: f.record.id });
    expect(await api.logs({ id: f.record.id })).toMatchObject({ exists: false });
    expect(await api.input({ id: f.record.id, text: 'y' })).toMatchObject({ delivered: true });
    expect(await api.stop({ id: f.record.id })).toMatchObject({ stopped: true });
    expect(get).not.toHaveBeenCalled();
    expect(sequences.stop).not.toHaveBeenCalled();
  });
  it('exposes sequence manifests and guarded reports without process-only controls', async () => {
    const f = await fixture();
    const sequence: RunnerSequenceRecord = {
      id: 'sequence-test',
      sessionId: 'session-1',
      owner: 'private-owner',
      name: 'checks',
      state: 'completed',
      promoted: true,
      notify: true,
      notificationPending: false,
      createdAt: new Date(0).toISOString(),
      stages: [
        { index: 0, command: 'secret-stage-argument', state: 'completed', id: 'run-1', logPath: f.record.logPath },
      ],
      result: { content: [{ type: 'text', text: '[redacted]' }], details: { tail: '[redacted]' } },
    };
    const sequences = {
      get: vi.fn(async () => sequence),
      list: vi.fn(async () => [sequence]),
      stop: vi.fn(async () => ({ id: sequence.id, requested: true })),
    };
    const namespace = createRunnerNamespace({
      effects: runnerEffectsForTest(),
      sessionId: 'session-1',
      operations: f.operations,
      sequences,
      assertAvailable() {},
    });
    assertCodemodeContract({
      namespace,
      run: { sessionId: 'session-1', signal: f.cancellation.signal, onDispose() {} },
    });
    const api = namespace.bind({ sessionId: 'session-1', signal: f.cancellation.signal, onDispose() {} }) as Record<
      string,
      (input?: unknown) => Promise<unknown>
    >;
    expect(await api.logs({ id: sequence.id })).toMatchObject({ id: sequence.id, result: sequence.result });
    const status = await api.status({ id: sequence.id });
    expect(status).not.toHaveProperty('owner');
    expect(status).not.toHaveProperty('stages');
    expect(JSON.stringify(status)).not.toContain('secret-stage-argument');
    expect(JSON.stringify(status)).not.toContain(f.record.logPath);
    await expect(api.input({ id: sequence.id, text: 'y' })).rejects.toThrow(/not a sequence/u);
    expect(await api.stop({ id: sequence.id })).toEqual({ id: sequence.id, requested: true });
    sequence.state = 'running';
    delete sequence.result;
    sequence.stages = [
      {
        index: 0,
        command: 'printf waiting',
        state: 'queued',
        queuedAt: new Date(0).toISOString(),
        queuedBuckets: ['prints'],
      },
    ];
    for (const inspect of [api.status, api.logs]) {
      const queued = await inspect({ id: sequence.id });
      expect(queued).toMatchObject({ id: sequence.id, state: 'running', queued: true, stages: sequence.stages });
      expect(queued).not.toHaveProperty('stages.0.id');
    }
    await expect(api.input({ id: sequence.id, text: 'y' })).rejects.toThrow(/input is unavailable while queued/u);
    expect(await api.stop({ id: sequence.id })).toEqual({ id: sequence.id, requested: true });
    expect(f.registry.get).not.toHaveBeenCalled();
    expect(f.backend.input).not.toHaveBeenCalled();
  });
});

it('checks discovery against the bound namespace', async () => {
  const { namespace, record, cancellation } = await fixture();
  assertCodemodeContract({
    namespace,
    run: { sessionId: record.sessionId, signal: cancellation.signal, onDispose() {} },
    examples: `runner.logs({ id: 'a', lines: 5 }); runner.logs({ id: 'a', tail: 5 });
    // @ts-expect-error lines and tail are mutually exclusive
    runner.logs({ id: 'a', lines: 5, tail: 5 });
    const status = await runner.status({ id: 'a' });
    if ('result' in status) status.result?.details?.stages?.map(stage => stage.command);`,
  });
});
