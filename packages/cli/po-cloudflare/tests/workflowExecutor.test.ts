import { err, ExecutionError, ok, type Shell } from '@agimon-ai/po-agent/env';
import { describe, expect, it, vi } from 'vitest';

import { createCloudWorkflowExecutor } from '../src/composition/workflowExecutor';

const request = { cwd: '/workspace', env: { SAFE: 'yes' }, stepName: 'test', command: 'echo ok', interactive: false };

describe('cloud workflow shell execution', () => {
  it('returns a nonzero exit and a bounded streamed stdout/stderr tail without native fallback', async () => {
    const streams: string[] = [];
    const shell: Shell = {
      authorizeCommand: () => true,
      async cleanup() {},
      async exec(command, options, context) {
        expect(command).toBe(request.command);
        expect(options?.cwd).toBe('/workspace');
        expect(options?.env).toEqual({ SAFE: 'yes' });
        options?.onOutput?.('x'.repeat(20_000), context, { stream: 'stdout' });
        options?.onOutput?.('failure', context, { stream: 'stderr' });
        return ok({ exitCode: 7 });
      },
    };
    const execution = await createCloudWorkflowExecutor(shell, (text) => streams.push(text)).command!(request);
    expect(execution).toBeDefined();
    const result = await execution!.completion;
    expect(result).toMatchObject({ exitCode: 7 });
    expect(result.outputTail).toHaveLength(16_384);
    expect(result.outputTail).toMatch(/failure$/);
    expect(streams.join('')).toHaveLength(20_007);
  });

  it('refuses scripts and unapproved commands before touching secrets, environment or the journal', async () => {
    const read = vi.fn(() => ({ KEY: 'private-secret' }));
    const untrusted = {
      ...request,
      trustClass: 'trusted-session',
      command: 'npm run build',
      get env() {
        return read();
      },
      get secretEnvironment() {
        return read();
      },
    };
    const exec = vi.fn<Shell['exec']>();
    const authorizeCommand = vi.fn(() => false);
    const executeStep = vi.fn();
    const executor = createCloudWorkflowExecutor({ exec, authorizeCommand }, undefined, { executeStep } as never);
    const denied = await executor.command!(untrusted);
    expect(authorizeCommand).toHaveBeenCalledWith(untrusted.command, request.cwd, 'workflow');
    authorizeCommand.mockReturnValue(true);
    for (const execution of [
      denied,
      await executor.script!(untrusted),
      await createCloudWorkflowExecutor({ exec }).command!(untrusted),
    ]) {
      expect(await execution!.completion).toMatchObject({
        error: expect.objectContaining({ message: expect.stringContaining('403: untrusted-project') }),
      });
    }
    expect(read).not.toHaveBeenCalled();
    expect(executeStep).not.toHaveBeenCalled();
    expect(exec).not.toHaveBeenCalled();
  });

  it('forwards timeout and aborts on idempotent stop, settling completion', async () => {
    const shell: Shell = {
      authorizeCommand: () => true,
      async cleanup() {},
      async exec(_command, options, context) {
        expect(options?.timeout).toBe(0.01);
        await new Promise<void>((resolve) =>
          context.abortSignal!.addEventListener('abort', () => resolve(), { once: true }),
        );
        return err(new ExecutionError({ code: 'aborted', message: 'stopped' }));
      },
    };
    const execution = await createCloudWorkflowExecutor(shell).command!({ ...request, timeoutMs: 10 });
    await execution!.stop();
    await execution!.stop();
    expect(await execution!.completion).toMatchObject({ error: expect.objectContaining({ message: 'stopped' }) });
  });

  it('never declines unsupported or unavailable commands', async () => {
    let called = false;
    const executor = createCloudWorkflowExecutor({
      authorizeCommand: () => true,
      async exec() {
        called = true;
        return err(new ExecutionError({ code: 'shell_unavailable', message: 'No shell' }));
      },
    });
    const interactive = await executor.command!({ ...request, interactive: true });
    expect(await interactive!.completion).toMatchObject({
      error: expect.objectContaining({
        message: 'This cloud host cannot run interactive CLI workflow steps. Select an in-process command.',
      }),
    });
    expect(called).toBe(false);
    const missing = await executor.command!({ ...request, command: undefined });
    expect(await missing!.completion).toHaveProperty('error');
    const unavailable = await executor.command!(request);
    expect(await unavailable!.completion).toMatchObject({ error: expect.objectContaining({ message: 'No shell' }) });
  });
});
