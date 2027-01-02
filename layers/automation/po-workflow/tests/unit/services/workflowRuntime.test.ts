import { AsyncLocalStorage } from 'node:async_hooks';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { BACKGROUND_CONTEXT, type Shell } from '@agimon-ai/po-core/platform';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Cause, Deferred, Effect, Exit, Fiber, Path } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { WorkflowBoundaryFailure } from '../../../src/dataTypes/workflowBoundaryFailure';
import { WorkflowCapabilityError } from '../../../src/dataTypes/WorkflowCapabilityError';
import { WorkflowLifecycleError } from '../../../src/dataTypes/WorkflowLifecycleError';
import { workflowDefinitionRef } from '../../../src/services/workflowLibrary';
import {
  awaitWorkflowMountEffect,
  createUnmountedWorkflowInvocation,
  createWorkflowRuntime,
  makeWorkflowRunQueue,
  workflowDigest,
  workflowDigestEffect,
  workflowShellOutput,
  workflowShellOutputEffect,
} from '../../../src/services/workflowRuntime';
import { createEdgeLifecycle } from '../../../src/services/workflowTracker/edgeLifecycle';
import { createTestWorkflowRuntime } from '../../helpers/workflowRuntime';

const admitted = () =>
  createTestWorkflowRuntime({
    cwd: '/repo',
    homeDirectory: '/home/test',
    temporaryDirectory: '/tmp/test',
    baseEnvironment: { TOKEN: 'admitted' },
  });

describe('workflow runtime admission', () => {
  it('dispatches concurrent runs outside the launch request and rejects after retirement', async () => {
    const sender = new AsyncLocalStorage<string>();
    const enqueue = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const queue = yield* makeWorkflowRunQueue(AsyncLocalStorage.snapshot());
          yield* Effect.promise(() =>
            sender.run('launch', async () => {
              let finish!: () => void;
              const first = queue(
                () =>
                  new Promise<void>((resolve) => {
                    finish = resolve;
                  }),
              );
              expect(await queue(async () => sender.getStore())).toBeUndefined();
              finish();
              await first;
            }),
          );
          return queue;
        }),
      ),
    );
    await expect(enqueue(async () => 1)).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('uses the injected POSIX path only for logical keys, retaining native drive and UNC semantics', () => {
    const path = Effect.runSync(Effect.provide(Path.Path, Path.layer));
    const relative = vi.fn(path.relative);
    const injected = { ...path, relative };
    expect(workflowDefinitionRef('/repo/jobs/a.yml', '/repo', undefined, injected)).toEqual({
      source: 'repo',
      key: 'jobs/a.yml',
    });
    for (const root of ['C:/repo', '//server/share', 'C:\\repo']) {
      const file = `${root}/jobs/a.yml`;
      expect(workflowDefinitionRef(file, root, undefined, injected)).toEqual(workflowDefinitionRef(file, root));
    }
    expect(relative).toHaveBeenCalledOnce();
  });

  it('copies and freezes admitted facts without changing the supplied capabilities', () => {
    const base = admitted();
    const environment = { TOKEN: 'first' };
    const runtime = createWorkflowRuntime({ ...base, baseEnvironment: environment });
    environment.TOKEN = 'changed';
    expect(runtime.baseEnvironment).toEqual({ TOKEN: 'first' });
    expect(Object.isFrozen(runtime)).toBe(true);
    expect(Object.isFrozen(runtime.baseEnvironment)).toBe(true);
    expect(runtime.fs).toBe(base.fs);
    expect(runtime.shell).toBe(base.shell);
    expect(runtime.ioContext).toBe(BACKGROUND_CONTEXT);
    expect(runtime.cwd).toBe('/repo');
    expect(runtime.homeDirectory).toBe('/home/test');
  });

  it('runs commands with the admitted cwd, env and chord context, never ambient inheritance', async () => {
    const base = admitted();
    const exec = vi.fn<Shell['exec']>(async (_command, options, context) => {
      options?.onOutput?.('answer', context!, { stream: 'stdout' });
      return { ok: true, value: { exitCode: 0 } };
    });
    const runtime = createWorkflowRuntime({ ...base, shell: { ...base.shell, exec } });
    await expect(workflowShellOutput(runtime, ['echo', 'answer'])).resolves.toBe('answer');
    expect(exec).toHaveBeenCalledWith(
      ['echo', 'answer'],
      expect.objectContaining({
        cwd: '/repo',
        env: { TOKEN: 'admitted' },
        inheritEnv: false,
      }),
      runtime.ioContext,
    );
    await workflowShellOutput(runtime, 'echo override', {
      cwd: '/other',
      environment: { ONLY: 'value', ABSENT: undefined },
      timeoutMs: 123,
    });
    expect(exec).toHaveBeenLastCalledWith(
      'echo override',
      expect.objectContaining({ cwd: '/other', env: { ONLY: 'value' }, timeout: 0.123, inheritEnv: false }),
      runtime.ioContext,
    );
  });

  it('rejects unsuccessful shell results rather than returning partial output as success', async () => {
    const base = admitted();
    const exec = vi.fn<Shell['exec']>(async () => ({ ok: true, value: { exitCode: 4 } }));
    await expect(workflowShellOutput({ ...base, shell: { ...base.shell, exec } }, ['false'])).rejects.toThrow('code 4');
  });

  it('keeps ambient Node filesystem and process discovery out of portable services', async () => {
    const root = join(import.meta.dirname, '../../../src/services');
    const visit = async (directory: string): Promise<void> => {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        if (entry.name === 'workflowHost') continue;
        const path = join(directory, entry.name);
        if (entry.isDirectory()) {
          await visit(path);
          continue;
        }
        if (!entry.name.endsWith('.ts')) continue;
        const source = (await readFile(path, 'utf8')).replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');
        expect(source, path).not.toMatch(/import\s+(?!type\b)[^;]*['"]node:(?:fs(?:\/promises)?|os|child_process)['"]/);
        expect(source, path).not.toMatch(/(?<![\w$.])process\.(?:env|cwd|execPath|argv|pid|kill)\b/);
      }
    };
    await visit(root);
    await visit(root);
  });

  it('awaits dispatch readiness before probing invocation once without polling', async () => {
    const gate = Deferred.makeUnsafe<void>();
    const runExit = vi.fn();
    const invocation: typeof PoInvocation.Service = {
      runExit: (program, options) => {
        runExit(program, options);
        return Effect.runPromiseExit(program, options);
      },
    };
    const awaitDispatchReady = vi.fn(async () => {
      await Effect.runPromise(Deferred.await(gate));
    });
    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(awaitWorkflowMountEffect(invocation, { awaitDispatchReady }));
        yield* Effect.yieldNow;
        expect(runExit).not.toHaveBeenCalled();
        yield* Deferred.succeed(gate, undefined);
        return yield* Fiber.await(fiber);
      }),
    );
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(awaitDispatchReady).toHaveBeenCalledTimes(1);
    expect(runExit).toHaveBeenCalledTimes(1);
  });

  it('fails awaitWorkflowMount without looping on interrupt-only exit or readiness rejection', async () => {
    const interruptInvocation = { runExit: vi.fn(async () => Exit.interrupt()) };
    const interrupted = await Effect.runPromiseExit(awaitWorkflowMountEffect(interruptInvocation));
    expect(Exit.isFailure(interrupted)).toBe(true);
    expect(interruptInvocation.runExit).toHaveBeenCalledTimes(1);

    const neverRunExit = vi.fn();
    const neverProbe: typeof PoInvocation.Service = {
      runExit: (program, options) => {
        neverRunExit(program, options);
        return Effect.runPromiseExit(program, options);
      },
    };
    const rejected = await Effect.runPromiseExit(
      awaitWorkflowMountEffect(neverProbe, {
        awaitDispatchReady: async () => {
          throw new Error('readiness failed');
        },
      }),
    );
    expect(Exit.isFailure(rejected)).toBe(true);
    expect(neverRunExit).not.toHaveBeenCalled();
  });

  it('executes unmounted invocation and Effect-native digest/shell boundary helpers', async () => {
    const unmounted = createUnmountedWorkflowInvocation();
    const okExit = await unmounted.runExit(Effect.succeed('unmounted-ok'));
    expect(Exit.isSuccess(okExit) && okExit.value).toBe('unmounted-ok');

    const digestStub = {
      digest: () => Effect.succeed(new Uint8Array()),
      digestHex: () => Effect.succeed('deadbeef'),
    };
    const hex = await Effect.runPromise(workflowDigestEffect(digestStub, new Uint8Array([1, 2, 3])));
    expect(hex).toBe('deadbeef');
    await expect(workflowDigest(unmounted, digestStub)(new Uint8Array([1, 2, 3]))).resolves.toBe('deadbeef');

    const digestError = new Error('digest failed');
    await expect(
      workflowDigest(
        {
          runExit: async () =>
            Exit.fail(new WorkflowBoundaryFailure({ cause: digestError })) as Exit.Exit<never, never>,
        },
        digestStub,
      )(new Uint8Array([1])),
    ).rejects.toBe(digestError);

    const base = admitted();
    const noShell = await Effect.runPromiseExit(workflowShellOutputEffect({ ...base, shell: undefined }, ['echo']));
    expect(Exit.isFailure(noShell)).toBe(true);
    if (Exit.isFailure(noShell)) expect(Cause.squash(noShell.cause)).toBeInstanceOf(WorkflowCapabilityError);

    const execOk = vi.fn<Shell['exec']>(async (_cmd, opts, ctx) => {
      opts?.onOutput?.('hello-effect', ctx!, { stream: 'stdout' });
      return { ok: true, value: { exitCode: 0 } };
    });
    const output = await Effect.runPromise(
      workflowShellOutputEffect({ ...base, shell: { ...base.shell, exec: execOk } }, ['echo', 'hello-effect']),
    );
    expect(output).toBe('hello-effect');

    const execFail = vi.fn<Shell['exec']>(async () => ({ ok: true, value: { exitCode: 7 } }));
    const failedShell = await Effect.runPromiseExit(
      workflowShellOutputEffect({ ...base, shell: { ...base.shell, exec: execFail } }, ['false']),
    );
    expect(Exit.isFailure(failedShell)).toBe(true);
    if (Exit.isFailure(failedShell)) {
      const error = Cause.squash(failedShell.cause);
      expect(error).toBeInstanceOf(WorkflowLifecycleError);
      expect((error as WorkflowLifecycleError).message).toContain('code 7');
    }
  });
});

it('restores separate context for overlapping guest workflow runs after an await', async () => {
  const owners = new AsyncLocalStorage<string>();
  const workflow = createEdgeLifecycle(undefined, createNodePlatform().asyncContext).createWorkflow({ id: 'overlap' });
  const runs = await Promise.all([workflow.createRun(), workflow.createRun()]);
  const results = runs.map((run) => owners.run(run.runId, () => run.start({})));
  try {
    await Promise.all(runs.map((run) => run.ready.promise));
    await Promise.all(
      runs.map((run) =>
        run.context!(async () => {
          await Promise.resolve();
          expect(owners.getStore()).toBe(run.runId);
        }),
      ),
    );
    expect(owners.getStore()).toBeUndefined();
  } finally {
    await Promise.all(runs.map((run) => run.cancel()));
    await Promise.all(results);
  }
});
