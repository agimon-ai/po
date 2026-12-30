import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import { PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { PO_MODE_CATALOG_CONTRACT, type ModeCatalogService, type ModeRecord } from '@agimon-ai/po-mode';
import { describe, expect, it, vi } from 'vitest';

import { PromptCacheTelemetry } from '../../src/models/promptCacheTelemetry';
import { createCacheRuntime } from '../../src/services/cacheRuntime';
import { cacheEnvironment as nativeEnvironment } from '../../src/services/environment/sync';
import { cacheEnvironment } from '../../src/services/environment/sync.edge';
import { cacheProcessIdentity } from '../../src/services/nativeOptimizer/sync.edge';

function execution(sessionId: string): PoHeadlessExecutionContext {
  return { sessionId } as PoHeadlessExecutionContext;
}
const readHarness = () => ({ preset: 'development', domains: [] });

describe('native cache ownership', () => {
  it('uses injected harness snapshots and isolates namespaces between edge sessions', async () => {
    const ambient = process.env.PO_PROMPT_CACHE_PARENT_NAMESPACE;
    const admitted = Object.freeze({});
    const leftEnvironment = cacheEnvironment(admitted);
    const rightEnvironment = cacheEnvironment(admitted);
    expect(cacheProcessIdentity()).toEqual({ pid: 0, ppid: 0 });
    let profile = 'first';
    const harness = () => ({ preset: 'development', domains: ['coding'], profile });
    const left = createCacheRuntime(
      { telemetry: new PromptCacheTelemetry(), now: Date.now },
      admitted,
      harness,
      leftEnvironment,
    );
    const right = createCacheRuntime(
      { telemetry: new PromptCacheTelemetry(), now: Date.now },
      admitted,
      harness,
      rightEnvironment,
    );
    try {
      await left.events.session_start({}, execution('edge-left'));
      await right.events.session_start({}, execution('edge-right'));
      const rightKey = rightEnvironment.PO_PROMPT_CACHE_PARENT_NAMESPACE;
      const leftKey = leftEnvironment.PO_PROMPT_CACHE_PARENT_NAMESPACE;
      expect(leftKey).toMatch(/^dpn1_/);
      expect(rightKey).not.toBe(leftKey);
      profile = 'second';
      await left.events.session_start({}, execution('edge-left'));
      expect(leftEnvironment.PO_PROMPT_CACHE_PARENT_NAMESPACE).not.toBe(leftKey);
      expect(rightEnvironment.PO_PROMPT_CACHE_PARENT_NAMESPACE).toBe(rightKey);
      expect(process.env.PO_PROMPT_CACHE_PARENT_NAMESPACE).toBe(ambient);
    } finally {
      left.dispose();
      right.dispose();
    }
    expect(leftEnvironment).toEqual({});
    expect(rightEnvironment).toEqual({});
    expect(admitted).toEqual({});
  });
  it('preserves native namespace initialization and restores values on disposal', async () => {
    const environment = nativeEnvironment({});
    const parent = environment.PO_PROMPT_CACHE_PARENT_NAMESPACE;
    const root = environment.PO_PROMPT_CACHE_ROOT_SESSION;
    const telemetry = new PromptCacheTelemetry();
    const runtime = createCacheRuntime({ telemetry, now: () => 123 }, {}, readHarness, environment);
    try {
      await runtime.events.session_start({}, execution('native-cache-session'));
      expect(nativeEnvironment({}).PO_PROMPT_CACHE_PARENT_NAMESPACE).toBeUndefined();
      expect(environment.PO_PROMPT_CACHE_PARENT_NAMESPACE).toMatch(/^dpn1_/);
      expect(environment.PO_PROMPT_CACHE_ROOT_SESSION).toBeTypeOf('string');
      await runtime.events.message_end(
        { message: { stopReason: 'error', usage: { input: 10, cacheRead: 90 } } },
        execution('native-cache-session'),
      );
      expect(telemetry.snapshot().observations).toEqual([]);
    } finally {
      runtime.dispose();
    }
    expect(environment.PO_PROMPT_CACHE_PARENT_NAMESPACE).toBe(parent);
    expect(environment.PO_PROMPT_CACHE_ROOT_SESSION).toBe(root);
  });

  it('uses admitted child projection rather than ambient process values', async () => {
    const environment = nativeEnvironment({});
    const before = environment.PO_PROMPT_CACHE_PARENT_NAMESPACE;
    const runtime = createCacheRuntime(
      { telemetry: new PromptCacheTelemetry(), now: Date.now },
      {
        PO_PROMPT_CACHE_PARENT_NAMESPACE: 'projected-parent',
        PO_PROMPT_CACHE_CHILD_PROJECTION: 'same-child-projection',
      },
      readHarness,
      environment,
    );
    try {
      await runtime.events.session_start({}, execution('child-a'));
      await runtime.events.session_start({}, execution('child-b'));
      expect(environment.PO_PROMPT_CACHE_PARENT_NAMESPACE).toBe(before);
    } finally {
      runtime.dispose();
    }
  });

  it('keeps the last namespace when the session configuration is gone, as during teardown', async () => {
    const environment: Record<string, string | undefined> = {};
    let harness: ReturnType<typeof readHarness> | undefined = readHarness();
    const runtime = createCacheRuntime(
      { telemetry: new PromptCacheTelemetry(), now: Date.now },
      {},
      () => harness,
      environment,
    );
    try {
      await runtime.events.session_start({}, execution('teardown'));
      const kept = environment.PO_PROMPT_CACHE_PARENT_NAMESPACE;
      harness = undefined;
      await runtime.events.session_start({}, execution('teardown'));
      expect(environment.PO_PROMPT_CACHE_PARENT_NAMESPACE).toBe(kept);
    } finally {
      runtime.dispose();
    }
  });
});

describe('native namespace mode lifecycle', () => {
  it.each([false, true])(
    'subscribes under the catalog provider and preserves child projection, child=%s',
    async (child) => {
      const environment = nativeEnvironment({});
      const baseline = environment.PO_PROMPT_CACHE_PARENT_NAMESPACE;
      const telemetry = new PromptCacheTelemetry();
      const runtime = createCacheRuntime(
        { telemetry, now: () => 456 },
        child
          ? { PO_PROMPT_CACHE_PARENT_NAMESPACE: 'projected', PO_PROMPT_CACHE_CHILD_PROJECTION: 'child' }
          : environment,
        readHarness,
        environment,
      );
      let modes: ModeRecord[] = [];
      const listeners = new Set<() => void>();
      const unsubscribe = vi.fn();
      const catalog = {
        getSnapshot: () => ({ modes }),
        subscribe: vi.fn((listener: () => void) => {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
            unsubscribe();
          };
        }),
      } as unknown as ModeCatalogService;
      const root = await PoServerScope.open('session');
      await root.bind(PO_MODE_CATALOG_CONTRACT, catalog);
      let stopModes: (() => void) | undefined = runtime.followModes(root);
      const stop = () => {
        stopModes?.();
        stopModes = undefined;
      };
      try {
        await runtime.events.session_start({}, execution('native-mode'));
        const before = environment.PO_PROMPT_CACHE_PARENT_NAMESPACE;
        modes = [
          {
            descriptor: { source: '@test/mode', id: 'focus' },
            state: { activation: 'active', modelContextVariant: 'focused' },
          } as unknown as ModeRecord,
        ];
        for (const listener of listeners) listener();
        if (child) {
          expect(catalog.subscribe).not.toHaveBeenCalled();
          expect(environment.PO_PROMPT_CACHE_PARENT_NAMESPACE).toBe(baseline);
        } else {
          expect(environment.PO_PROMPT_CACHE_PARENT_NAMESPACE).not.toBe(before);
          stop();
          expect(unsubscribe).toHaveBeenCalledTimes(1);
          expect(listeners.size).toBe(0);
          const disposedNamespace = environment.PO_PROMPT_CACHE_PARENT_NAMESPACE;
          modes = [];
          for (const listener of listeners) listener();
          expect(environment.PO_PROMPT_CACHE_PARENT_NAMESPACE).toBe(disposedNamespace);
        }
        telemetry.beginRequest({
          capability: 'key-only',
          namespace: 'request-namespace',
          modelFingerprint: 'selected-model',
        });
        await runtime.events.message_end(
          { message: { role: 'assistant', usage: { input: 10, cacheRead: 90 } } },
          execution('native-mode'),
        );
        expect(telemetry.snapshot().observations).toHaveLength(1);
      } finally {
        stop();
        await root.dispose();
        runtime.dispose();
      }
      expect(environment.PO_PROMPT_CACHE_PARENT_NAMESPACE).toBe(baseline);
      expect(telemetry.snapshot().observations).toEqual([]);
    },
  );
});
