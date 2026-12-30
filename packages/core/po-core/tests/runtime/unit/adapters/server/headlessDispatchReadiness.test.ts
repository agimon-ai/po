import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { Type } from 'typebox';
import { describe, expect, it, vi } from 'vitest';

import { PoHeadlessPromptAdmissionError, type PoHeadlessTool } from '../../../../../src/exports/headless';
import type { PoServerBundleEntry } from '../../../../../src/exports/serverPlugin';
import { PO_ASYNC_CONTEXT_CONTRACT } from '../../../../../src/schemas/hostServiceContracts';
import { bindGenerationContext } from '../../../../../src/server/generationGate';
import { PoServerScope } from '../../../../../src/server/serverScope';
import { HeadlessHost } from '../../../../../src/systems/main/adapters/headlessHost';

const owner: PoServerBundleEntry = {
  packageName: '@test/readiness',
  entry: './server.ts',
  module: './server.mjs',
  scopes: ['session'],
  required: true,
  owners: [{ preset: 'test', layer: 'default' }],
};

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function setup(options?: {
  onApplied?: () => void | Promise<void>;
  applyTools?: (tools: readonly PoHeadlessTool[]) => void | Promise<void>;
}) {
  const hostScope = await PoServerScope.open('host');
  bindGenerationContext(createNodePlatform().asyncContext);
  await hostScope.bind(PO_ASYNC_CONTEXT_CONTRACT, createNodePlatform().asyncContext);
  const root = await PoServerScope.open('session', hostScope);
  const onError = vi.fn();
  const host = new HeadlessHost(root, {
    candidates: [owner],
    selection: { preset: 'test', activeLayers: [], domains: [] },
    context: (selection) => ({ selection }) as never,
    onApplied: options?.onApplied,
    onError,
    applyTools: options?.applyTools ?? (() => undefined),
    applyResources: () => undefined,
  });
  host.setAvailableSources([owner.packageName]);
  return {
    host,
    onError,
    close: async () => {
      await host.close();
      await root.dispose();
    },
  };
}

describe('headless dispatch readiness', () => {
  it('waits for selection before applying result policy once and cancels abandoned results', async () => {
    const entered = deferred();
    const release = deferred();
    const f = await setup();
    const handle = vi.fn(() => ({ details: { filtered: true } }));
    try {
      const service = f.host.forOwner(owner, () => undefined);
      service.registerHook({ event: 'tool_result', handle });
      await f.host.select({});
      service.subscribeSelection(async () => {
        entered.resolve();
        await release.promise;
      });
      const selection = f.host.select({ domains: ['replacement'] });
      await entered.promise;
      const controller = new AbortController();
      const cancelled = f.host.dispatchHook('tool_result', { toolCallId: 'cancelled' }, controller.signal);
      controller.abort(new Error('cancelled result'));
      await expect(cancelled).rejects.toThrow('cancelled result');
      const pending = f.host.dispatchHook('tool_result', { toolCallId: 'completed' });
      expect(handle).not.toHaveBeenCalled();
      release.resolve();
      await selection;
      await expect(pending).resolves.toEqual([{ details: { filtered: true } }]);
      expect(handle).toHaveBeenCalledOnce();
    } finally {
      release.resolve();
      await f.close();
    }
  });

  it('stays unready until required selection listeners and onApplied settle', async () => {
    const listenerEntered = deferred();
    const releaseListener = deferred();
    const appliedEntered = deferred();
    const releaseApplied = deferred();
    const f = await setup({
      onApplied: async () => {
        appliedEntered.resolve();
        await releaseApplied.promise;
      },
    });
    try {
      f.host
        .forOwner(owner, () => undefined)
        .subscribeSelection(async () => {
          listenerEntered.resolve();
          await releaseListener.promise;
        });

      const selectPromise = f.host.select({ domains: ['a'] });
      let readyResolved = false;
      const waitPromise = f.host.awaitDispatchReady().then(() => {
        readyResolved = true;
      });

      await listenerEntered.promise;
      expect(f.host.status.ready).toBe(false);
      expect(f.host.status.applyingRevision).toBe(f.host.status.requestedRevision);
      expect(f.host.status.committedRevision).toBe(0);
      await Promise.resolve();
      expect(readyResolved).toBe(false);

      releaseListener.resolve();
      await appliedEntered.promise;
      expect(f.host.status.ready).toBe(false);
      expect(f.host.status.committedRevision).toBe(0);
      await Promise.resolve();
      expect(readyResolved).toBe(false);

      releaseApplied.resolve();
      await Promise.all([selectPromise, waitPromise]);
      expect(readyResolved).toBe(true);
      expect(f.host.status.ready).toBe(true);
      expect(f.host.status.committedRevision).toBe(f.host.status.requestedRevision);
      expect(f.host.status.applyingRevision).toBe(0);
      await expect(Effect.runPromise(f.host.dispatchReadinessEffect)).resolves.toBeUndefined();
    } finally {
      releaseListener.resolve();
      releaseApplied.resolve();
      await f.close();
    }
  });

  it('does not publish readiness for a superseded selection revision', async () => {
    const firstEntered = deferred();
    const releaseFirst = deferred();
    const secondEntered = deferred();
    const releaseSecond = deferred();
    let calls = 0;
    const f = await setup();
    try {
      f.host
        .forOwner(owner, () => undefined)
        .subscribeSelection(async () => {
          calls += 1;
          if (calls === 1) {
            firstEntered.resolve();
            await releaseFirst.promise;
            return;
          }
          secondEntered.resolve();
          await releaseSecond.promise;
        });

      const first = f.host.select({ domains: ['first'] });
      await firstEntered.promise;

      let readyResolved = false;
      const waiter = f.host.awaitDispatchReady().then(() => {
        readyResolved = true;
      });

      const second = f.host.select({ domains: ['second'] });
      releaseFirst.resolve();
      await secondEntered.promise;
      expect(f.host.status.ready).toBe(false);
      expect(readyResolved).toBe(false);

      releaseSecond.resolve();
      await Promise.all([first, second, waiter]);
      expect(readyResolved).toBe(true);
      expect(f.host.status.ready).toBe(true);
      expect(f.host.status.committedRevision).toBe(f.host.status.requestedRevision);
    } finally {
      releaseFirst.resolve();
      releaseSecond.resolve();
      await f.close();
    }
  });

  it('cancels only the aborted awaitDispatchReady waiter without disrupting other waiters', async () => {
    const entered = deferred();
    const release = deferred();
    const f = await setup();
    try {
      f.host
        .forOwner(owner, () => undefined)
        .subscribeSelection(async () => {
          entered.resolve();
          await release.promise;
        });

      const selectPromise = f.host.select({ domains: ['a'] });
      await entered.promise;

      const controller = new AbortController();
      const abortedWaiter = f.host.awaitDispatchReady({ signal: controller.signal });
      const activeWaiter = f.host.awaitDispatchReady();

      controller.abort(new Error('caller cancelled'));
      await expect(abortedWaiter).rejects.toThrow('caller cancelled');
      expect(f.host.status.ready).toBe(false);

      release.resolve();
      await Promise.all([selectPromise, activeWaiter]);
      expect(f.host.status.ready).toBe(true);
    } finally {
      release.resolve();
      await f.close();
    }
  });

  it('rejects waiters on listener failure and lets a retry wait for the new revision', async () => {
    let shouldFail = true;
    const retryEntered = deferred();
    const releaseRetry = deferred();
    const f = await setup();
    try {
      f.host
        .forOwner(owner, () => undefined)
        .subscribeSelection(async () => {
          if (shouldFail) {
            shouldFail = false;
            throw new Error('listener boom');
          }
          retryEntered.resolve();
          await releaseRetry.promise;
        });

      const firstWaiter = f.host.awaitDispatchReady();
      await expect(f.host.select({ domains: ['a'] })).rejects.toThrow('listener boom');
      await expect(firstWaiter).rejects.toThrow('listener boom');
      await expect(f.host.dispatchHook('tool_result', { toolCallId: 'blocked' })).rejects.toThrow('listener boom');

      const retry = f.host.select({ domains: ['b'] });
      const retryWaiter = f.host.awaitDispatchReady();
      await retryEntered.promise;
      expect(f.host.status.ready).toBe(false);

      releaseRetry.resolve();
      await Promise.all([retry, retryWaiter]);
      expect(f.host.status.ready).toBe(true);
    } finally {
      releaseRetry.resolve();
      await f.close();
    }
  });

  it('rejects pending waiters on close and blockPackageDispatch', async () => {
    const f = await setup();
    const waiter = f.host.awaitDispatchReady();
    f.host.blockPackageDispatch(new Error('inventory unreadable'));
    await expect(waiter).rejects.toThrow('inventory unreadable');

    const closeWaiter = f.host.awaitDispatchReady();
    await f.close();
    await expect(closeWaiter).rejects.toThrow(/disposed|inventory unreadable/);
  });

  it('admits hooks, operations, commands, and tools through the current revision without replay', async () => {
    const entered = deferred();
    const release = deferred();
    let appliedTools: readonly PoHeadlessTool[] = [];
    const f = await setup({
      applyTools: (tools) => {
        appliedTools = tools;
      },
    });
    const hookHandle = vi.fn(() => ({ args: { ok: true } }));
    const commandExecute = vi.fn();
    const toolExecute = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'ran' }] }));
    const operationPerform = vi.fn(async () => 'op-ok');
    try {
      const service = f.host.forOwner(owner, () => undefined);
      service.registerHook({ event: 'tool_call', handle: hookHandle });
      service.registerCommand({ name: 'hello', description: 'hi', execute: commandExecute });
      service.registerTool({
        name: 'ping',
        label: 'Ping',
        description: 'ping',
        parameters: Type.Object({}),
        execute: toolExecute,
      });
      await f.host.select({});
      const [pingTool] = appliedTools;
      expect(pingTool).toBeDefined();

      service.subscribeSelection(async () => {
        entered.resolve();
        await release.promise;
      });
      const selection = f.host.select({ domains: ['next'] });
      await entered.promise;

      const hookPromise = f.host.dispatchHook('tool_call', { args: {} });
      const cmdPromise = f.host.dispatchCommand('hello', 'world');
      const opPromise = f.host.runOperation(
        { operation: { kind: 'tool', name: 'op' }, callId: 'c1', args: [] },
        operationPerform,
      );
      const toolPromise = pingTool!.execute('t1', {}, new AbortController().signal, undefined, {} as never);

      const aborted = new AbortController();
      const abortedHook = f.host.dispatchHook('tool_call', { args: {} }, aborted.signal);
      aborted.abort(new Error('hook aborted'));
      await expect(abortedHook).rejects.toThrow('hook aborted');

      expect(hookHandle).not.toHaveBeenCalled();
      expect(commandExecute).not.toHaveBeenCalled();
      expect(operationPerform).not.toHaveBeenCalled();
      expect(toolExecute).not.toHaveBeenCalled();

      release.resolve();
      await selection;
      await expect(hookPromise).resolves.toEqual([{ args: { ok: true } }]);
      await expect(cmdPromise).resolves.toBeUndefined();
      await expect(opPromise).resolves.toMatchObject({ status: 'executed', value: 'op-ok' });
      await expect(toolPromise).resolves.toMatchObject({ content: [{ type: 'text', text: 'ran' }] });
      expect(hookHandle).toHaveBeenCalledOnce();
      expect(commandExecute).toHaveBeenCalledOnce();
      expect(operationPerform).toHaveBeenCalledOnce();
      expect(toolExecute).toHaveBeenCalledOnce();
    } finally {
      release.resolve();
      await f.close();
    }
  });

  it('fails fast instead of deadlocking when dispatching from selection callbacks', async () => {
    const listenerErrors: string[] = [];
    let appliedError = '';
    const f = await setup({
      onApplied: async () => {
        await Promise.resolve();
        try {
          await f.host.dispatchCommand('hello', '');
        } catch (error) {
          appliedError = error instanceof Error ? error.message : String(error);
        }
      },
    });
    try {
      const service = f.host.forOwner(owner, () => undefined);
      service.registerCommand({ name: 'hello', description: 'hi', execute: vi.fn() });
      service.subscribeSelection(async () => {
        try {
          await f.host.dispatchHook('tool_call', {});
        } catch (error) {
          listenerErrors.push(error instanceof Error ? error.message : String(error));
        }
        await Promise.resolve();
        try {
          await f.host.runOperation(
            { operation: { kind: 'tool', name: 'op' }, callId: 'reentrant', args: [] },
            async () => 'never',
          );
        } catch (error) {
          listenerErrors.push(error instanceof Error ? error.message : String(error));
        }
      });
      await f.host.select({ domains: ['a'] });
      expect(listenerErrors).toEqual([
        'Headless dispatch is blocked until selection is coherently applied',
        'Headless dispatch is blocked until selection is coherently applied',
      ]);
      expect(appliedError).toBe('Headless dispatch is blocked until selection is coherently applied');
    } finally {
      await f.close();
    }
  });

  it('lets work that outlives a selection callback wait for the next change', async () => {
    const f = await setup();
    const start = deferred();
    let detached: Promise<unknown> | undefined;
    try {
      const service = f.host.forOwner(owner, () => undefined);
      service.subscribeSelection(() => {
        detached ??= start.promise.then(async () => {
          // A package changes its tools just before the action, as computer use does after every look at the screen.
          service.registerCommand({ name: 'late', description: 'late', execute: vi.fn() });
          return f.host.runOperation(
            { operation: { kind: 'tool', name: 'op' }, callId: 'after-approval', args: [] },
            async () => 'done',
          );
        });
      });
      await f.host.select({ domains: ['a'] });
      start.resolve();
      expect(await detached).toMatchObject({ status: 'executed', value: 'done' });
    } finally {
      await f.close();
    }
  });

  it('rejects stale tools and removed commands after waiting for selection commit', async () => {
    const entered = deferred();
    const release = deferred();
    let appliedTools: readonly PoHeadlessTool[] = [];
    const f = await setup({
      applyTools: (tools) => {
        appliedTools = tools;
      },
    });
    const toolExecute = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'stale' }] }));
    const commandExecute = vi.fn();
    try {
      const service = f.host.forOwner(owner, () => undefined);
      const toolReg = service.registerTool({
        name: 'ephemeral',
        label: 'Ephemeral',
        description: 'removed on next revision',
        parameters: Type.Object({}),
        execute: toolExecute,
      });
      const cmdReg = service.registerCommand({ name: 'gone', description: 'removed', execute: commandExecute });
      await f.host.select({});
      const [staleTool] = appliedTools;
      expect(staleTool).toBeDefined();

      service.subscribeSelection(async () => {
        entered.resolve();
        await release.promise;
      });
      const selection = f.host.select({ domains: ['swap'] });
      await entered.promise;
      const toolWait = staleTool!.execute('t-stale', {}, new AbortController().signal, undefined, {} as never);
      const cmdWait = f.host.dispatchCommand('gone', '');
      toolReg.dispose();
      cmdReg.dispose();
      release.resolve();
      await selection;
      await expect(toolWait).rejects.toThrow(/no longer active/);
      await expect(cmdWait).rejects.toThrow(/inactive or unknown/);
      expect(toolExecute).not.toHaveBeenCalled();
      expect(commandExecute).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      await f.close();
    }
  });

  it('preserves recovery commands during prompt-admission failure while blocking normal commands', async () => {
    const f = await setup();
    const recoverExecute = vi.fn();
    const normalExecute = vi.fn();
    try {
      const service = f.host.forOwner(owner, () => undefined);
      service.registerCommand({
        name: 'recover',
        description: 'recover',
        selectionRecovery: true,
        execute: recoverExecute,
      });
      service.registerCommand({ name: 'normal', description: 'normal', execute: normalExecute });
      service.subscribeSelection(() => {
        throw new PoHeadlessPromptAdmissionError({ cause: 'missing prompt context' });
      });
      await expect(f.host.select({})).rejects.toThrow('missing prompt context');
      await expect(f.host.dispatchCommand('recover', 'fix')).resolves.toBeUndefined();
      expect(recoverExecute).toHaveBeenCalledOnce();
      await expect(f.host.dispatchCommand('normal', '')).rejects.toThrow('missing prompt context');
      expect(normalExecute).not.toHaveBeenCalled();
    } finally {
      await f.close();
    }
  });

  it('rejects awaitDispatchReady within timeoutMs when selection stays blocked', async () => {
    const entered = deferred();
    const release = deferred();
    const f = await setup();
    try {
      f.host
        .forOwner(owner, () => undefined)
        .subscribeSelection(async () => {
          entered.resolve();
          await release.promise;
        });
      const selectPromise = f.host.select({ domains: ['stuck'] });
      await entered.promise;
      await expect(f.host.awaitDispatchReady({ timeoutMs: 25 })).rejects.toThrow(/timeout|timed out/i);
      release.resolve();
      await selectPromise;
    } finally {
      release.resolve();
      await f.close();
    }
  });
});
