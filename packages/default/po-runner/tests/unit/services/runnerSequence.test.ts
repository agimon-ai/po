import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { PoHeadlessExecutionContext, PoHeadlessToolResult } from '@agimon-ai/po-core/headless';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { createExecutionBudget } from '@agimon-ai/po-host-node/executionBudget';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { summarizeLog } from '../../../src/services/logReader';
import type { RunnerDependencies } from '../../../src/services/runnerDependencies/type';
import { createRunnerSequenceService } from '../../../src/services/runnerSequence';
import { createRunnerSequenceStore } from '../../../src/services/runnerSequenceStore';
import type { BashRunRequest, CompletedRun } from '../../../src/types/bashRunService';
import { deferred, FakeClock, FakeRunnerPaths, runnerEffectsForTest } from '../../doubles';

const roots: string[] = [];
const services: Array<ReturnType<typeof createRunnerSequenceService>> = [];
afterEach(async () => {
  for (const service of services.splice(0)) await service.dispose();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function fixture(options: { beforeStart?: (request: BashRunRequest) => Promise<void>; signal?: AbortSignal } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-runner-sequence-'));
  roots.push(root);
  const clock = new FakeClock();
  const requests: BashRunRequest[] = [];
  const exits: Array<(code?: number) => void> = [];
  const run = vi.fn(async (request: BashRunRequest): Promise<CompletedRun> => {
    const index = requests.length;
    requests.push(request);
    await options.beforeStart?.(request);
    await request.onStarting?.();
    const id = `stage-${index + 1}`;
    const logPath = path.join(root, `${id}.log`);
    fs.writeFileSync(logPath, `output-${index + 1}\n`);
    await request.onStarted?.({ id, name: id, logPath });
    const completed = (exitCode = 0): CompletedRun => ({
      kind: 'completed',
      id,
      name: id,
      logPath,
      output: `output-${index + 1}\n`,
      exitCode,
      signal: null,
      backend: 'native',
    });
    if (request.signal?.aborted) return { ...completed(), aborted: true, signal: 'SIGTERM', exitCode: null };
    return new Promise((resolve) => {
      const abort = () => resolve({ ...completed(), aborted: true, signal: 'SIGTERM', exitCode: null });
      request.signal?.addEventListener('abort', abort, { once: true });
      exits.push((code) => {
        request.signal?.removeEventListener('abort', abort);
        resolve(completed(code));
      });
    });
  });
  const onWarning = vi.fn();
  const onComplete = vi.fn(async () => undefined);
  const admit = vi.fn(async (request: { args: Record<string, unknown> }) => request.args);
  const finalize = vi.fn(async (request: { result: PoHeadlessToolResult }) => request.result);
  const context = {
    sessionId: 'session-a',
    cwd: root,
    toolContinuation: { admit, finalize },
  } as unknown as PoHeadlessExecutionContext;
  const files = createNodePlatform().env(root);
  const store = createRunnerSequenceStore(runnerEffectsForTest(), files, path, new FakeRunnerPaths(root), 'session-a');
  const service = createRunnerSequenceService({
    effects: runnerEffectsForTest(),
    dependencies: { clock, environment: {}, bashRunService: { run } } as unknown as RunnerDependencies,
    store,
    sessionId: 'session-a',
    ...(options.signal ? { signal: options.signal } : {}),
    onChange: vi.fn(),
    onComplete,
    onWarning,
    summarizeLog: (file) => {
      const tail = fs.readFileSync(file, 'utf8');
      return { tail, bytes: Buffer.byteLength(tail), lines: 1, tailLines: 1 };
    },
  });
  services.push(service);
  const waitForStages = async (count: number) => vi.waitFor(() => expect(exits).toHaveLength(count));
  // Auto-promotion after the 60s threshold: the awaited path that wakes the agent on completion.
  const promote = async (params: { command: string[] }) => {
    const running = service.run(params, context, 'call');
    await waitForStages(1);
    await clock.advance(60_000);
    return running;
  };
  return {
    files,
    service,
    store,
    clock,
    requests,
    exits,
    run,
    context,
    onComplete,
    onWarning,
    admit,
    finalize,
    waitForStages,
    promote,
  };
}

const output = (result: PoHeadlessToolResult) =>
  result.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n');

describe('supervised Bash sequences', () => {
  it('preserves an expected no-match exit without reporting failure', async () => {
    const f = fixture();
    const running = f.service.run({ command: ['grep needle file'], expectedExitCodes: [1] }, f.context, 'call');
    await f.waitForStages(1);
    f.exits[0]!(1);
    const result = await running;
    expect(result.isError).not.toBe(true);
    expect(result.details).toMatchObject({ exitCode: 1, exit_code: 1, expected_exit_count: 1 });
    expect(result.details).not.toHaveProperty('failure');
    expect(output(result)).toContain('Exit: 1');
  });

  it.each([1, 2])('stops at unexpected exit %i after an expected no-match', async (code) => {
    const f = fixture();
    const running = f.service.run(
      { command: ['grep needle file', 'check', 'never'], expectedExitCodes: code === 1 ? [1] : [1, 1] },
      f.context,
      'call',
    );
    await f.waitForStages(1);
    f.exits[0]!(1);
    await f.waitForStages(2);
    f.exits[1]!(code);
    const result = await running;
    expect(result.isError).toBe(true);
    expect(result.details).toMatchObject({
      expected_exit_count: 1,
      exitCode: code,
      failure: { reason: 'nonzero_exit' },
      stages: expect.arrayContaining([
        expect.objectContaining({ state: 'completed', exitCode: 1 }),
        expect.objectContaining({ state: 'failed', exitCode: code }),
      ]),
    });
    expect(f.run).toHaveBeenCalledTimes(2);
  });

  it('runs separate commands in order and returns each real log with last-only output', async () => {
    const f = fixture();
    const result = f.service.run({ command: ['first', 'second'], timeout: 15 }, f.context, 'call');
    await f.waitForStages(1);
    expect(f.requests.map((request) => request.command)).toEqual(['first']);
    f.exits[0]!();
    await f.waitForStages(2);
    expect(f.requests[1]).toMatchObject({ command: 'second', waitForExit: true, timeoutMs: 15_000 });
    f.exits[1]!();
    const finished = await result;
    expect(output(finished)).toContain('stage-1.log');
    expect(output(finished)).toContain('stage-2.log');
    expect(output(finished)).toContain('output-2');
    expect(output(finished)).not.toContain('output-1');
    expect(f.finalize).toHaveBeenCalledWith(
      expect.objectContaining({ args: expect.objectContaining({ command: 'second' }) }),
    );
    expect(f.onComplete).not.toHaveBeenCalled();
  });

  it.each([['prompt'], ['prepare', 'prompt']])(
    'hands back control for only the final interactive command: %j',
    async (...command) => {
      const f = fixture();
      const caller = new AbortController();
      const running = f.service.run({ command, interactive: true, timeout: 5 }, f.context, 'call', caller.signal);
      for (let index = 0; index < command.length - 1; index++) {
        await f.waitForStages(index + 1);
        expect(f.requests[index]!.interactive).toBe(false);
        f.exits[index]!();
      }
      const promoted = await running;
      await f.waitForStages(command.length);
      const id = (promoted.details as { sequenceId: string }).sequenceId;
      expect(promoted.details).toMatchObject({
        promoted: true,
        stages: expect.arrayContaining([expect.objectContaining({ id: `stage-${command.length}`, state: 'running' })]),
      });
      expect(f.requests.at(-1)).toMatchObject({ interactive: true, waitForExit: true, timeoutMs: 5000 });
      expect((await f.store.get(id))?.state).toBe('running');
      expect(f.onComplete).not.toHaveBeenCalled();
      caller.abort();
      expect(f.requests.at(-1)!.signal?.aborted).toBe(false);
      f.exits.at(-1)!();
      await vi.waitFor(() => expect(f.onComplete).toHaveBeenCalledOnce());
      expect((await f.store.get(id))?.outcome).toBe('completed');
      expect(f.service.activeWork()).toHaveLength(0);
    },
  );

  it.each([false, true])('hands back a persisted queued ID before spawn (multiple: %s)', async (multiple) => {
    const grants = [deferred<void>(), deferred<void>()];
    const caller = new AbortController();
    let index = 0;
    const f = fixture({
      async beforeStart(request) {
        const grant = grants[index++]!;
        await request.onQueued!({ position: 1, buckets: ['shell'] }, request.signal!);
        await grant.promise;
      },
    });
    try {
      const promoted = await f.service.run(
        { command: multiple ? ['printf first', 'printf last'] : ['printf first'], interactive: !multiple, timeout: 1 },
        f.context,
        'queued-call',
        caller.signal,
      );
      const id = (promoted.details as { sequenceId: string }).sequenceId;
      const queuedStage = expect.objectContaining({
        state: 'queued',
        queuedAt: expect.any(String),
        queuedBuckets: ['shell'],
      });
      expect(promoted.details).toMatchObject({
        promoted: true,
        queued: true,
        stages: [queuedStage, ...(multiple ? [expect.objectContaining({ state: 'pending' })] : [])],
      });
      const manifest = (await f.store.get(id))!;
      expect(manifest.stages[0]).toEqual(queuedStage);
      expect(manifest.stages[0]).not.toHaveProperty('id');
      expect(manifest.stages[0]).not.toHaveProperty('logPath');
      expect(f.service.queuedSequences()).toEqual([
        { id, name: manifest.name, stageIndex: 0, queuedAt: manifest.stages[0]!.queuedAt },
      ]);
      if (!multiple) expect(output(promoted)).toContain('Terminal input is unavailable');
      caller.abort();
      expect(f.requests[0]!.signal!.aborted).toBe(false);
      await f.clock.advance(30_000);
      expect(f.exits).toHaveLength(0);
      grants[0]!.resolve();
      await f.waitForStages(1);
      expect(f.service.queuedSequences()).toEqual([]);
      expect((await f.store.get(id))?.stages[0]).toMatchObject({ state: 'running', id: 'stage-1' });
      f.exits[0]!();
      if (multiple) {
        await vi.waitFor(async () =>
          expect((await f.store.get(id))?.stages).toMatchObject([{ state: 'completed' }, queuedStage]),
        );
        expect(f.service.queuedSequences()).toMatchObject([{ id, stageIndex: 1 }]);
        expect(await f.store.list(true)).toHaveLength(1);
        grants[1]!.resolve();
        await f.waitForStages(2);
        f.exits[1]!();
      }
      await vi.waitFor(() => expect(f.onComplete).toHaveBeenCalledOnce());
    } finally {
      for (const grant of grants) grant.resolve();
    }
  });

  it.each(['caller', 'shutdown', 'write failure'])(
    'does not hand off a queue commit interrupted by %s',
    async (race) => {
      const caller = new AbortController();
      const owner = new AbortController();
      const committing = deferred<void>();
      const write = deferred<void>();
      const f = fixture({
        signal: owner.signal,
        async beforeStart(request) {
          await request.onQueued!({ position: 1, buckets: ['shell'] }, request.signal!);
        },
      });
      const persist = f.store.save.bind(f.store);
      vi.spyOn(f.store, 'save').mockImplementation(async (record) => {
        if (record.stages[0]?.state === 'queued') {
          committing.resolve();
          await write.promise;
          if (race === 'write failure') throw new Error('Could not persist queue');
        }
        await persist(record);
      });
      const pending = f.service.run({ command: ['printf never'] }, f.context, 'call', caller.signal);
      try {
        await committing.promise;
        expect(f.service.queuedSequences()).toEqual([]);
        if (race === 'caller') caller.abort();
        if (race === 'shutdown') owner.abort();
        write.resolve();
        const result = await pending;
        expect(result.isError).toBe(true);
        expect(result.details).not.toHaveProperty('promoted');
        expect(result.details).not.toHaveProperty('queued');
        expect(f.exits).toHaveLength(0);
        expect((await f.store.list(true))[0]).toMatchObject({
          promoted: false,
          state: 'completed',
          outcome: race === 'write failure' ? 'failed' : race === 'shutdown' ? 'interrupted' : 'cancelled',
        });
        expect(f.onComplete).not.toHaveBeenCalled();
      } finally {
        write.resolve();
      }
    },
  );

  it.each(['remote', 'explicit'])(
    'respects wake ownership for a %s queue handoff; durable stop beats grant',
    async (mode) => {
      const grant = deferred<void>();
      const f = fixture({
        async beforeStart(request) {
          await request.onQueued!({ position: 1, buckets: ['shell'] }, request.signal!);
          await grant.promise;
        },
      });
      const started = await f.service.run(
        { command: ['printf never'], ...(mode === 'explicit' ? { background: true } : {}) },
        f.context,
        'call',
        undefined,
        undefined,
        mode !== 'remote',
      );
      const id = (started.details as { sequenceId: string }).sequenceId;
      try {
        await vi.waitFor(() => expect(f.service.queuedSequences()).toMatchObject([{ id, stageIndex: 0 }]));
        await expect(f.store.requestStop(id)).resolves.toEqual({ id, requested: true });
      } finally {
        grant.resolve();
      }
      await vi.waitFor(async () => expect((await f.store.get(id))?.outcome).toBe('cancelled'));
      expect(f.exits).toHaveLength(0);
      await vi.waitFor(() => expect(f.onComplete).toHaveBeenCalledTimes(mode === 'explicit' ? 1 : 0));
    },
  );

  it('rejects hooks that make an earlier command interactive', async () => {
    const f = fixture();
    f.admit.mockImplementation(async ({ args }) => ({ ...args, interactive: true }));
    const result = await f.service.run({ command: ['first', 'last'], interactive: true }, f.context, 'call');
    expect(result.isError).toBe(true);
    expect(f.run).not.toHaveBeenCalled();
  });
  it('promotes the aggregate while preserving strict ordering and one completion', async () => {
    const f = fixture();
    const caller = new AbortController();
    const update = vi.fn();
    const running = f.service.run({ command: ['first', 'second'] }, f.context, 'call', caller.signal, update);
    await f.waitForStages(1);
    await f.clock.advance(60_000);
    const promoted = await running;
    expect(promoted.details).toMatchObject({ promoted: true, sequenceId: expect.stringMatching(/^sequence-/) });
    update.mockImplementation(() => {
      throw new Error('Tool call has settled');
    });
    caller.abort();
    expect(f.requests[0]!.signal?.aborted).toBe(false);
    expect(f.run).toHaveBeenCalledTimes(1);
    expect(f.service.activeWork()).toMatchObject([{ status: 'running' }]);
    f.exits[0]!();
    await f.waitForStages(2);
    f.exits[1]!();
    await vi.waitFor(() => expect(f.onComplete).toHaveBeenCalledOnce());
    expect(f.service.activeWork()).toHaveLength(0);
    expect(update).toHaveBeenCalledOnce();
  });

  it('never publishes progress to a settled background tool call', async () => {
    const f = fixture();
    const update = vi.fn(() => {
      throw new Error('Tool call has settled');
    });
    const promoted = await f.service.run(
      { command: ['first', 'second'], background: true },
      f.context,
      'call',
      undefined,
      update,
    );
    await f.waitForStages(1);
    f.exits[0]!();
    await f.waitForStages(2);
    f.exits[1]!();
    const id = (promoted.details as { sequenceId: string }).sequenceId;
    await vi.waitFor(async () => expect((await f.store.get(id))?.outcome).toBe('completed'));
    expect(update).not.toHaveBeenCalled();
  });

  it('runs an explicit background sequence as a service that wakes the assistant on exit', async () => {
    const f = fixture();
    const started = await f.service.run({ command: ['dev-server'], background: true }, f.context, 'call');
    await f.waitForStages(1);
    expect(f.service.activeWork()).toMatchObject([{ status: 'service' }]);
    f.exits[0]!();
    const id = (started.details as { sequenceId: string }).sequenceId;
    await vi.waitFor(async () => expect((await f.store.get(id))?.outcome).toBe('completed'));
    await vi.waitFor(() => expect(f.onComplete).toHaveBeenCalledOnce());
    expect(f.service.activeWork()).toHaveLength(0);
  });
  it('returns the final result when promotion races terminal snapshot persistence', async () => {
    const f = fixture();
    const persist = f.store.save.bind(f.store);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let terminal = false;
    vi.spyOn(f.store, 'save').mockImplementation(async (record) => {
      if (record.state === 'completed') {
        terminal = true;
        await held;
      }
      await persist(record);
    });
    const running = f.service.run({ command: ['first'] }, f.context, 'call');
    await f.waitForStages(1);
    f.exits[0]!();
    await vi.waitFor(() => expect(terminal).toBe(true));
    await f.clock.advance(60_000);
    release();
    const result = await running;
    expect(result.details).not.toMatchObject({ promoted: true });
    expect(output(result)).toContain('output-1');
    expect(f.onComplete).not.toHaveBeenCalled();
    expect(f.service.activeWork()).toHaveLength(0);
  });

  it('fails fast, retaining both attempted logs and only the failing result', async () => {
    const f = fixture();
    const running = f.service.run({ command: ['first', 'second', 'never'] }, f.context, 'call');
    await f.waitForStages(1);
    f.exits[0]!();
    await f.waitForStages(2);
    f.exits[1]!(4);
    const result = await running;
    expect(f.run).toHaveBeenCalledTimes(2);
    expect(result.isError).toBe(true);
    expect(output(result)).toContain('stage-1.log');
    expect(output(result)).toContain('stage-2.log');
    expect(output(result)).not.toContain('output-1');
    expect(output(result)).toContain('output-2');
  });

  it('applies scalar hook admission again after promotion and stops on denial', async () => {
    const f = fixture();
    f.admit.mockImplementation(async ({ args }) => {
      // The real continuation marks a policy block with this code.
      if (args.command === 'denied')
        throw Object.assign(new Error('Blocked by repository policy'), { code: 'approval_denied' });
      return args;
    });
    const promoted = await f.promote({ command: ['first', 'denied', 'never'] });
    await f.waitForStages(1);
    f.exits[0]!();
    await vi.waitFor(() => expect(f.onComplete).toHaveBeenCalledOnce());
    expect(f.run).toHaveBeenCalledTimes(1);
    const record = await f.store.get((promoted.details as { sequenceId: string }).sequenceId);
    expect(record?.outcome).toBe('denied');
    expect(record?.stages[1]?.state).toBe('denied');
    expect(output(record!.result!)).toContain('Blocked by repository policy');
    expect(record?.result?.details).toMatchObject({ failure: { kind: 'permission', reason: 'approval_denied' } });
    expect(f.admit.mock.calls.every(([request]) => typeof request.args.command === 'string')).toBe(true);
  });

  it('reports an unexpected admission throw as an internal failure, not a denial', async () => {
    const f = fixture();
    f.admit.mockRejectedValue(new Error('hook crashed'));
    const result = await f.service.run({ command: ['first'] }, f.context, 'call');
    expect(result.isError).toBe(true);
    expect(result.details).toMatchObject({ failure: { kind: 'unknown', reason: 'internal_error' } });
    const [record] = await f.store.list(true);
    expect(record?.outcome).toBe('failed');
    expect(record?.stages[0]?.state).toBe('failed');
  });

  it.each([0, 1])('reports execution status without blocked output after promotion (exit %i)', async (code) => {
    const f = fixture();
    f.finalize.mockRejectedValue(new Error('policy unavailable'));
    await f.promote({ command: ['secret'] });
    f.exits[0]!(code);
    await vi.waitFor(() => expect(f.onComplete).toHaveBeenCalledOnce());
    const [record] = await f.store.list(true);
    const message = JSON.stringify(record?.result?.content);
    expect(message).toContain(code ? 'Execution: failed' : 'Execution: completed');
    expect(message).not.toContain('output-1');
    expect(message).not.toContain('secret');
  });

  it('wakes once if terminal persistence fails after handoff', async () => {
    const f = fixture();
    await f.promote({ command: ['secret'] });
    f.finalize.mockImplementationOnce(async ({ result }) => {
      vi.spyOn(f.store, 'save').mockRejectedValueOnce(new Error('write failed'));
      return result;
    });
    f.exits[0]!();
    await vi.waitFor(() => expect(f.onComplete).toHaveBeenCalledOnce());
    await f.service.refresh();
    expect(f.service.activeWork()).toEqual([]);
    expect(f.onComplete).toHaveBeenCalledOnce();
    expect(f.run).toHaveBeenCalledOnce();
    expect((await f.store.list(true))[0]?.outcome).toBe('interrupted');
  });

  it.each(['abort', 'dispose', 'live'])('handles delayed result policy after %s', async (mode) => {
    const owner = new AbortController();
    const f = fixture({ signal: owner.signal });
    const policy = deferred<PoHeadlessToolResult>();
    f.finalize.mockReturnValue(policy.promise);
    await f.promote({ command: ['secret'] });
    f.exits[0]!();
    await vi.waitFor(() => expect(f.finalize).toHaveBeenCalledOnce());
    if (mode === 'abort') owner.abort();
    if (mode === 'dispose') {
      const closing = f.service.dispose();
      policy.resolve(f.finalize.mock.calls[0]![0].result);
      await closing;
    } else policy.reject(new Error('policy unavailable'));
    await vi.waitFor(() => expect(f.service.activeWork()).toEqual([]));
    await f.service.refresh();
    const [record] = await f.store.list(true);
    expect(record?.outcome).toBe(mode === 'live' ? 'finalization_failed' : 'interrupted');
    expect(record?.notificationPending).toBe(mode !== 'live');
    expect(record?.result?.isError).toBe(true);
    expect(JSON.stringify(record?.result)).not.toContain('output-1');
    expect(f.run).toHaveBeenCalledOnce();
    expect(f.onComplete).toHaveBeenCalledTimes(mode === 'live' ? 1 : 0);
    expect(f.onWarning).toHaveBeenCalledTimes(mode === 'live' ? 1 : 0);
  });

  it.each(['abort', 'dispose', 'live'])(
    'warns about a sequence that fails to record its end only while live: %s',
    async (mode) => {
      const owner = new AbortController();
      const f = fixture({ signal: owner.signal });
      await f.promote({ command: ['long job'] });
      // The session's file access ends with it, so recording the interruption fails too.
      const save = vi.spyOn(f.store, 'save').mockRejectedValue(new Error('Service access expired.'));
      if (mode === 'abort') owner.abort();
      if (mode === 'dispose') await f.service.dispose();
      if (mode === 'live') f.exits[0]!();
      await vi.waitFor(() => expect(save).toHaveBeenCalled());
      await vi.waitFor(() => expect(f.service.activeWork()).toEqual([]));
      if (mode === 'live')
        await vi.waitFor(() => expect(f.onWarning).toHaveBeenCalledWith(expect.stringContaining('failed')));
      else expect(f.onWarning).not.toHaveBeenCalled();
    },
  );

  it('stores and publishes only the result-policy projection', async () => {
    const f = fixture();
    f.finalize.mockResolvedValue({ content: [{ type: 'text', text: 'redacted' }], details: { redacted: true } });
    const promoted = await f.promote({ command: ['secret'] });
    await f.waitForStages(1);
    f.exits[0]!();
    await vi.waitFor(() => expect(f.onComplete).toHaveBeenCalledOnce());
    const record = await f.store.get((promoted.details as { sequenceId: string }).sequenceId);
    expect(record?.result).toEqual({ content: [{ type: 'text', text: 'redacted' }], details: { redacted: true } });
    expect(JSON.stringify(record?.result)).not.toContain('output-1');
    expect(f.finalize).toHaveBeenCalledOnce();
  });

  it('deduplicates in-flight completion and retries the same finalized report after failed admission', async () => {
    const f = fixture();
    let reject!: (error: Error) => void;
    const held = new Promise<undefined>((_resolve, failed) => {
      reject = failed;
    });
    f.onComplete.mockImplementationOnce(() => held);
    f.finalize.mockResolvedValue({ content: [{ type: 'text', text: 'redacted' }] });
    const promoted = await f.promote({ command: ['first'] });
    await f.waitForStages(1);
    f.exits[0]!();
    await vi.waitFor(() => expect(f.onComplete).toHaveBeenCalledOnce());
    const id = (promoted.details as { sequenceId: string }).sequenceId;
    const refreshing = f.service.refresh();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(f.onComplete).toHaveBeenCalledOnce();
    reject(new Error('admission unavailable'));
    await refreshing;
    expect(f.service.activeWork()).toHaveLength(1);
    await f.service.refresh();
    expect(f.onComplete).toHaveBeenCalledTimes(2);
    expect(f.finalize).toHaveBeenCalledOnce();
    expect(f.service.activeWork()).toHaveLength(0);
    expect((await f.store.get(id))?.result).toEqual({ content: [{ type: 'text', text: 'redacted' }] });
  });

  it('observes cross-process stop requests and never starts a later command', async () => {
    const f = fixture();
    const promoted = await f.service.run({ command: ['first', 'never'], background: true }, f.context, 'call');
    await f.waitForStages(1);
    const id = (promoted.details as { sequenceId: string }).sequenceId;
    await f.store.requestStop(id, 'no longer needed');
    await f.service.refresh();
    await vi.waitFor(async () => expect((await f.store.get(id))?.state).toBe('completed'));
    expect(f.run).toHaveBeenCalledTimes(1);
    expect((await f.store.get(id))?.outcome).toBe('cancelled');
  });

  it('validates every command and host capability before launching anything', async () => {
    const f = fixture();
    await expect(f.service.run({ command: ['valid', '  '] }, f.context, 'call')).rejects.toThrow('nonempty');
    await expect(f.service.run({ command: 'first' } as never, f.context, 'call')).rejects.toThrow('nonempty');
    await expect(f.service.run({ command: [] }, f.context, 'call')).rejects.toThrow('nonempty');
    await expect(
      f.service.run({ command: ['first'] }, { ...f.context, toolContinuation: undefined }, 'call'),
    ).rejects.toThrow('guarded');
    expect(f.run).not.toHaveBeenCalled();
  });
});

it.each([0, 1_000])(
  'does not reopen history on idle refresh with %i completed sequences on disk',
  async (historySize) => {
    const { files, service, store } = fixture();
    for (let i = 0; i < historySize; i++) {
      await store.save({
        id: `sequence-history-${i}`,
        sessionId: 'session-a',
        owner: 'previous-runtime',
        name: 'finished',
        state: 'completed',
        outcome: 'completed',
        promoted: false,
        notify: false,
        notificationPending: false,
        createdAt: '2026-01-01T00:00:00Z',
        stages: [{ index: 0, command: 'true', state: 'completed' }],
      });
    }
    const opens = vi.spyOn(files, 'openBinaryReader');
    const listings = vi.spyOn(files, 'listDir');
    await service.refresh();
    expect(opens).toHaveBeenCalledTimes(historySize);
    opens.mockClear();
    listings.mockClear();

    for (let pass = 0; pass < 10; pass++) await service.refresh();
    expect(opens.mock.calls.length).toBe(0);
    expect(listings.mock.calls.length).toBe(0);
    expect(await store.list(true)).toHaveLength(historySize);
  },
  60_000,
);

it('preserves separate stop intent and makes the first terminal snapshot absorbing', async () => {
  const { store } = fixture();
  const running = {
    id: 'sequence-race',
    sessionId: 'session-a',
    owner: 'runtime',
    name: 'sequence',
    state: 'running' as const,
    promoted: false,
    notify: true,
    notificationPending: false,
    createdAt: '2026-01-01T00:00:00Z',
    stages: [],
  };
  await store.save(running);
  await Promise.all([
    store.requestStop(running.id, 'user stop'),
    store.save({ ...running, promoted: true }),
    store.save({ ...running, state: 'completed', outcome: 'cancelled', notificationPending: true }),
    store.save({ ...running, state: 'completed', outcome: 'completed' }),
    store.save({ ...running, promoted: true }),
  ]);
  expect(await store.stopRequested(running.id)).toBe(true);
  await store.acknowledgeNotification(running.id);
  expect(await store.get(running.id)).toMatchObject({
    state: 'completed',
    outcome: 'cancelled',
    notificationPending: false,
  });
});

it('recovers interrupted sequences without replay and retries pending notices without rescanning', async () => {
  const { service, files, store, onComplete, run } = fixture();
  const previous = {
    sessionId: 'session-a',
    owner: 'previous-runtime',
    name: 'sequence',
    promoted: true,
    notify: true,
    createdAt: '2026-01-01T00:00:00Z',
    stages: [],
  };
  await store.save({
    ...previous,
    id: 'sequence-orphan',
    state: 'running',
    notificationPending: false,
    stages: [{ index: 0, command: 'printf orphan', state: 'queued', queuedAt: previous.createdAt }],
  });
  await store.save({
    ...previous,
    id: 'sequence-pending',
    state: 'completed',
    notificationPending: true,
    result: { content: [{ type: 'text', text: 'previous result' }] },
  });
  const list = vi.spyOn(store, 'list').mockRejectedValueOnce(new Error('history temporarily unavailable'));
  await expect(service.refresh()).rejects.toThrow('history temporarily unavailable');
  onComplete.mockRejectedValueOnce(new Error('temporarily unavailable'));
  await service.refresh();
  expect(await store.get('sequence-orphan')).toMatchObject({
    state: 'completed',
    outcome: 'interrupted',
    stages: [{ state: 'cancelled' }],
  });
  expect(service.activeWork()).toHaveLength(1);
  expect(onComplete).toHaveBeenCalledTimes(2);

  const opens = vi.spyOn(files, 'openBinaryReader');
  await Promise.all([service.refresh(), service.refresh()]);
  await service.refresh();
  // Acknowledgment re-reads the one terminal manifest without rescanning the directory.
  expect(opens).toHaveBeenCalledOnce();
  expect(run).not.toHaveBeenCalled();
  expect(onComplete).toHaveBeenCalledTimes(3);
  expect(await store.get('sequence-orphan')).toMatchObject({ notificationPending: false });
  expect(list).toHaveBeenCalledTimes(2); // One failed scan and one successful recovery.
  expect(await store.get('sequence-pending')).toMatchObject({ notificationPending: false });
});

it.each([
  { name: 'blank', command: ' ' },
  { name: 'oversized', command: 'x'.repeat(65_537) },
])('rejects $name hook-mutated commands before launch', async ({ command }) => {
  const f = fixture();
  f.admit.mockImplementation(async ({ args }) => ({ ...args, command }));
  const result = await f.service.run({ command: ['valid'] }, f.context, 'call');
  expect(result.isError).toBe(true);
  expect(f.run).not.toHaveBeenCalled();
});

it('rejects invalid per-stage timeouts before and after hooks', async () => {
  const f = fixture();
  await expect(f.service.run({ command: ['valid'], timeout: -1 }, f.context, 'call')).rejects.toThrow('positive');
  f.admit.mockImplementation(async ({ args }) => ({ ...args, timeout: 0 }));
  expect((await f.service.run({ command: ['valid'] }, f.context, 'call')).isError).toBe(true);
  expect(f.run).not.toHaveBeenCalled();
});

it('requires an injected execution budget for the edge runner without falling back to Node', async () => {
  const { createRunnerDependencies } = await import('../../../src/services/runnerDependencies/sync.edge');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-edge-budget-'));
  roots.push(root);
  const options = {
    effects: runnerEffectsForTest(),
    cwd: root,
    environment: { HOME: root },
  };
  const unbound = createRunnerDependencies(options);
  expect(() => unbound.bashRunService).toThrow('injected execution budget');
  const executionBudget = createExecutionBudget(1, ':memory:');
  try {
    const bound = createRunnerDependencies({ ...options, executionBudget });
    expect(bound.bashRunService).toBeDefined();
  } finally {
    executionBudget.close();
  }
});

it('returns real queued IDs behind a running command sharing a host bucket', async () => {
  const { createRunnerDependencies } = await import('../../../src/services/runnerDependencies/sync');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-host-queued-sequence-'));
  roots.push(root);
  const sessionId = 'host-queued-sequence';
  const budget = createExecutionBudget(1, ':memory:', [{ id: 'prints', limit: 1, commands: ['printf'] }]);
  const dependencies = createRunnerDependencies({
    effects: runnerEffectsForTest(),
    cwd: root,
    environment: {
      HOME: root,
      PI_CODING_AGENT_DIR: root,
      PO_SESSION_TEMP_DIR: root,
    },
    executionBudget: budget,
  });
  dependencies.paths.setSessionId(sessionId);
  await dependencies.lifeline.arm(sessionId);
  const store = createRunnerSequenceStore(
    runnerEffectsForTest(),
    createNodePlatform().env(root),
    path,
    dependencies.paths,
    sessionId,
  );
  const service = createRunnerSequenceService({
    effects: runnerEffectsForTest(),
    dependencies,
    store,
    sessionId,
    summarizeLog: (logPath, lines, bytes, tokens) =>
      summarizeLog(logPath, lines, bytes, tokens, undefined, dependencies.platform),
    onChange() {},
    onWarning: vi.fn(),
  });
  const context = {
    sessionId,
    cwd: root,
    toolContinuation: {
      admit: async ({ args }: { args: Record<string, unknown> }) => args,
      finalize: async ({ result }: { result: PoHeadlessToolResult }) => result,
    },
  } as unknown as PoHeadlessExecutionContext;
  const release = path.join(root, 'release');
  const caller = new AbortController();
  const first = dependencies.bashRunService.run({
    command: 'printf ready; while [ ! -f release ]; do sleep 0.02; done',
    cwd: root,
    sessionId,
    backend: 'native',
    waitForExit: true,
    signal: caller.signal,
    timeoutMs: 10_000,
  });
  try {
    await vi.waitFor(() => expect(budget.getSnapshot()).toMatchObject({ running: 1 }));
    const ids: string[] = [];
    for (const command of [['printf one'], ['printf two', 'printf three']]) {
      const result = await service.run({ command }, context, 'host-queued');
      expect(result.details).toMatchObject({ promoted: true, queued: true });
      const id = (result.details as { id: string }).id;
      const record = await store.get(id);
      expect(record?.stages[0]).toMatchObject({ state: 'queued', queuedBuckets: ['prints'] });
      expect(record?.stages[0]).not.toHaveProperty('id');
      ids.push(id);
    }
    expect(await dependencies.runnerRegistry.listAll(sessionId)).toEqual([
      expect.objectContaining({ state: 'running', command: expect.stringContaining('printf ready') }),
    ]);
    expect(budget.getSnapshot()).toMatchObject({ running: 1, queued: 2 });
    fs.writeFileSync(release, '');
    await expect(first).resolves.toMatchObject({ kind: 'completed', exitCode: 0 });
    await vi.waitFor(
      async () => {
        for (const id of ids) expect((await store.get(id))?.outcome).toBe('completed');
      },
      { timeout: 15_000 },
    );
    expect((await store.get(ids[1]!))?.stages.map((stage) => stage.state)).toEqual(['completed', 'completed']);
  } finally {
    fs.writeFileSync(release, '');
    caller.abort();
    await first.catch(() => undefined);
    await service.dispose();
    await dependencies.bashRunService.dispose?.();
    await dependencies.lifeline.dispose();
    dependencies.runnerRegistry.close();
    budget.close();
  }
}, 30_000);

it('supervises real sequences with fresh shells, fail-fast, logs and final-stage terminal input', async () => {
  const { createRunnerDependencies } = await import('../../../src/services/runnerDependencies/sync');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-real-sequence-'));
  roots.push(root);
  const environment = {
    ...process.env,
    HOME: root,
    PI_CODING_AGENT_DIR: path.join(root, 'agent'),
    PO_SESSION_TEMP_DIR: root,
    PO_RUNNER_BG_THRESHOLD_MS: '10',
  };
  const effects = runnerEffectsForTest();
  const budget = createExecutionBudget(2, ':memory:');
  const dependencies = createRunnerDependencies({ effects, environment, cwd: root, executionBudget: budget });
  dependencies.paths.setSessionId('real-sequence');
  await dependencies.lifeline.arm('real-sequence');
  const store = createRunnerSequenceStore(
    effects,
    createNodePlatform().env(root),
    path,
    dependencies.paths,
    'real-sequence',
  );
  const onComplete = vi.fn(async () => undefined);
  const service = createRunnerSequenceService({
    effects,
    dependencies,
    store,
    sessionId: 'real-sequence',
    summarizeLog: (logPath, lines, bytes, tokens) =>
      summarizeLog(logPath, lines, bytes, tokens, undefined, dependencies.platform),
    onComplete,
    onChange() {},
    onWarning: (message) => {
      throw new Error(message);
    },
  });
  services.push(service);
  const context = {
    sessionId: 'real-sequence',
    cwd: root,
    toolContinuation: {
      admit: async ({ args }: { args: Record<string, unknown> }) => args,
      finalize: async ({ result }: { result: PoHeadlessToolResult }) => result,
    },
  } as unknown as PoHeadlessExecutionContext;
  try {
    const promoted = await service.run(
      {
        command: [
          'export SEQUENCE_STAGE_MARKER=first; printf first-output; touch started; while [ ! -f release ]; do sleep 0.02; done; touch done',
          '[ -f done ] && [ -z "${SEQUENCE_STAGE_MARKER:-}" ] || exit 8; printf last-output; exit 7',
          'touch never',
        ],
      },
      context,
      'real',
    );
    const id = (promoted.details as { sequenceId: string }).sequenceId;
    expect(promoted.details).toMatchObject({ promoted: true });
    await vi.waitFor(() => expect(fs.existsSync(path.join(root, 'started'))).toBe(true), { timeout: 10_000 });
    expect((await store.get(id))?.stages[1]?.state).toBe('pending');
    fs.writeFileSync(path.join(root, 'release'), '');
    await vi.waitFor(() => expect(onComplete).toHaveBeenCalledOnce(), { timeout: 10_000 });
    const record = (await store.get(id))!;
    expect(record.outcome).toBe('failed');
    expect(record.stages.map((stage) => stage.state)).toEqual(['completed', 'failed', 'cancelled']);
    expect(record.stages[1]?.exitCode).toBe(7);
    expect(output(record.result!)).toContain('last-output');
    expect(output(record.result!)).not.toContain('first-output');
    expect(fs.existsSync(path.join(root, 'never'))).toBe(false);
    for (const stage of record.stages.slice(0, 2)) {
      expect(stage.logPath).toContain(path.join(root, 'po-runner'));
      expect(fs.existsSync(stage.logPath!)).toBe(true);
      expect(output(record.result!)).toContain(stage.logPath);
    }
    expect(fs.readFileSync(record.stages[0]!.logPath!, 'utf8')).toContain('first-output');

    const { createHeadlessBashTool } = await import('../../../src/services/headless');
    const { createRunnerOperations } = await import('../../../src/services/runnerOperations');
    const interactive = await createHeadlessBashTool(service.run, environment).execute(
      'interactive',
      {
        command: ['printf setup-output', 'read -r -p "Answer: " answer; [ "$answer" = ok ] && printf final-output'],
        interactive: true,
        timeout: 20,
      },
      undefined,
      undefined,
      context,
    );
    const interactiveId = (interactive.details as { sequenceId: string }).sequenceId;
    await vi.waitFor(async () => expect((await store.get(interactiveId))?.stages[1]?.id).toBeDefined(), {
      timeout: 10_000,
    });
    const stages = (await store.get(interactiveId))!.stages;
    expect(await dependencies.runnerRegistry.get(stages[0]!.id!, 'real-sequence')).toMatchObject({
      interactive: false,
    });
    expect(await dependencies.runnerRegistry.get(stages[1]!.id!, 'real-sequence')).toMatchObject({
      interactive: true,
      state: 'running',
    });
    await vi.waitFor(() => expect(fs.readFileSync(stages[1]!.logPath!, 'utf8')).toContain('Answer:'), {
      timeout: 10_000,
    });
    const operations = createRunnerOperations({
      effects,
      ...dependencies,
      registry: dependencies.runnerRegistry,
      sessionId: 'real-sequence',
      fs: createNodePlatform().env(root),
    });
    expect(await operations.input(stages[1]!.id!, 'ok', true)).toMatchObject({ delivered: true });
    await vi.waitFor(() => expect(onComplete).toHaveBeenCalledTimes(2), { timeout: 10_000 });
    const finished = (await store.get(interactiveId))!;
    expect(finished.outcome).toBe('completed');
    expect(output(finished.result!)).toContain('final-output');
    expect(output(finished.result!)).not.toContain('setup-output');
  } finally {
    await service.dispose();
    await dependencies.bashRunService.dispose?.();
    await dependencies.lifeline.dispose();
    dependencies.runnerRegistry.close();
    budget.close();
  }
}, 30_000);
