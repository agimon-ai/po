import { AsyncLocalStorage } from 'node:async_hooks';

import type { PoAsyncContextService } from '@agimon-ai/po-contract';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { describe, expect, it, vi } from 'vitest';

import { createPiExtensionSupport } from '.';
import type { AntigravityPool } from './antigravityPool';
import * as providerExtensions from './providerExtensions';

type CapturedAntigravity = {
  onAbortRun(sessionId: string, listener: (sessionId: string) => void | Promise<void>): void;
  onTurnStart(sessionId: string, listener: (sessionId: string) => void | Promise<void>): void;
  onDisposeSession(sessionId: string, listener: (sessionId: string) => void | Promise<void>): void;
  lifecycle: {
    onAbortRun(listener: (sessionId: string) => void | Promise<void>): void;
    onTurnStart(listener: (sessionId: string) => void | Promise<void>): void;
    onDisposeSession(listener: (sessionId: string) => void | Promise<void>): void;
  };
};

const asyncContext: PoAsyncContextService = {
  create<T>() {
    const storage = new AsyncLocalStorage<T>();
    return {
      run<R>(value: T, fn: () => R) {
        return storage.run(value, fn);
      },
      current: () => storage.getStore(),
    };
  },
};

describe('provider session lifecycle listeners', () => {
  it('fires abort for a bound session and stops after dispose', async () => {
    const support = createPiExtensionSupport(createNodePlatform().path!, asyncContext) as ReturnType<
      typeof createPiExtensionSupport
    > & {
      fireAbortRun(id: string): Promise<void>;
      fireTurnStart(id: string): Promise<void>;
    };
    const release = support.bindProviderSession!('s1', { requestToken: 't' } as never);
    expect(await support.fireAbortRun('s1')).toBeUndefined();
    await release();
    await expect(support.fireAbortRun('s1')).resolves.toBeUndefined();
    await support.fireTurnStart('missing');
  });

  it('handles synchronous void-returning listeners for turnStart, abort, and dispose', async () => {
    let captured: CapturedAntigravity | undefined;
    const spy = vi.spyOn(providerExtensions, 'preloadPiExtensions').mockImplementation(async (options) => {
      captured = options.antigravity as unknown as CapturedAntigravity;
      return undefined;
    });
    try {
      const support = createPiExtensionSupport(
        createNodePlatform().path!,
        asyncContext,
        {} as AntigravityPool,
      ) as ReturnType<typeof createPiExtensionSupport> & {
        fireAbortRun(id: string): Promise<void>;
        fireTurnStart(id: string): Promise<void>;
      };
      await support.preload({
        cwd: '/tmp',
        agentDir: '/tmp/agent',
        models: {} as never,
        extensionPaths: [],
        files: { readTextFile: vi.fn() },
      });
      expect(captured).toBeDefined();

      const calls: string[] = [];
      captured!.lifecycle.onTurnStart((sessionId) => {
        calls.push(`global-turn:${sessionId}`);
      });
      captured!.lifecycle.onAbortRun((sessionId) => {
        calls.push(`global-abort:${sessionId}`);
      });
      captured!.lifecycle.onDisposeSession((sessionId) => {
        calls.push(`global-dispose:${sessionId}`);
      });

      const release = support.bindProviderSession!('s1', { requestToken: 't' } as never);
      captured!.onTurnStart('s1', (sessionId) => {
        calls.push(`own-turn:${sessionId}`);
      });
      captured!.onAbortRun('s1', (sessionId) => {
        calls.push(`own-abort:${sessionId}`);
      });
      captured!.onDisposeSession('s1', (sessionId) => {
        calls.push(`own-dispose:${sessionId}`);
      });

      await expect(support.fireTurnStart('s1')).resolves.toBeUndefined();
      await expect(support.fireAbortRun('s1')).resolves.toBeUndefined();
      await expect(release()).resolves.toBeUndefined();

      expect(calls).toEqual([
        'own-turn:s1',
        'global-turn:s1',
        'own-abort:s1',
        'global-abort:s1',
        'own-dispose:s1',
        'global-dispose:s1',
      ]);
    } finally {
      spy.mockRestore();
    }
  });

  it('drains remaining listeners and surfaces the error when a sync listener throws', async () => {
    let captured: CapturedAntigravity | undefined;
    const spy = vi.spyOn(providerExtensions, 'preloadPiExtensions').mockImplementation(async (options) => {
      captured = options.antigravity as unknown as CapturedAntigravity;
      return undefined;
    });
    try {
      const support = createPiExtensionSupport(
        createNodePlatform().path!,
        asyncContext,
        {} as AntigravityPool,
      ) as ReturnType<typeof createPiExtensionSupport> & {
        fireTurnStart(id: string): Promise<void>;
      };
      await support.preload({
        cwd: '/tmp',
        agentDir: '/tmp/agent',
        models: {} as never,
        extensionPaths: [],
        files: { readTextFile: vi.fn() },
      });

      const drained: string[] = [];
      const release = support.bindProviderSession!('s1', { requestToken: 't' } as never);
      captured!.onTurnStart('s1', () => {
        throw new Error('sync boom');
      });
      captured!.lifecycle.onTurnStart(async (sessionId) => {
        drained.push(sessionId);
      });

      await expect(support.fireTurnStart('s1')).rejects.toThrow('sync boom');
      expect(drained).toEqual(['s1']);
      await release();
    } finally {
      spy.mockRestore();
    }
  });
});
