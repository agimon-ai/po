/**
 * Phase 2A Runtime Contract Tests
 *
 * Verifies the invariants that must hold across the Effect 4.2.1 runtime spine migration:
 * - Cold synchronous construction of createBrowseRuntime()
 * - Borrowed telemetry ownership and span forwarding through actual tools
 * - Strict state and disposal isolation between runtime instances
 * - Concurrent runWithOwner and SensitiveInputPolicy AsyncLocalStorage propagation
 *   through actual tools wired by createBrowseRuntime()
 */

import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { CallToolResult } from '@modelcontextprotocol/server';
import type { BrowserContext, Frame, Locator, Page } from 'playwright';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  bindBrowseAsyncContext,
  createBrowseRuntime,
  nodeAsyncContext,
  type BrowseRuntime,
} from '../../src/container/index';
import {
  readSensitiveInputPolicy,
  runWithSensitiveInput,
  type SensitiveInputPolicy,
} from '../../src/services/SensitiveInputPolicy';
import type { ITelemetryService } from '../../src/services/TelemetryService';
import type { AsyncContextService, BrowseOptions } from '../../src/types/index';
import { getCurrentOwnerId, getCurrentProfileName, runWithOwner } from '../../src/utils/ownerContext';
import { getCurrentTelemetryContext, runWithTelemetryContext } from '../../src/utils/telemetryContext';

type BrowserEntry = NonNullable<ReturnType<BrowseRuntime['browserService']['getBrowser']>>;
const FAKE_CONTEXT = {} as BrowserContext;

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createBorrowedTelemetry(
  options: {
    traceId?: string;
    onRunInSpan?: (name: string) => Promise<void> | void;
  } = {},
) {
  const spanNames: string[] = [];
  const telemetry: ITelemetryService = {
    isEnabled: vi.fn(() => true),
    getActiveTraceContext: vi.fn(() => ({ traceId: options.traceId ?? 'borrowed-trace' })),
    runInSpan: vi.fn(async (name, _options, callback) => {
      spanNames.push(name);
      await options.onRunInSpan?.(name);
      return await callback(undefined);
    }),
    log: vi.fn(),
    forceFlush: vi.fn(async () => {}),
    shutdown: vi.fn(async () => {}),
  };
  return { telemetry, spanNames };
}

function resultText(result: CallToolResult): string {
  return result.content.map((item) => (item.type === 'text' ? item.text : '')).join('\n');
}

interface FakePageOptions {
  url: string;
  title?: string;
  onTitle?: () => Promise<string>;
  onFill?: (value: string) => Promise<void> | void;
  onType?: (value: string) => Promise<void> | void;
}

function createFakePlaywrightPage(options: FakePageOptions) {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  let closed = false;
  const filledValues: string[] = [];
  const typedValues: string[] = [];
  const frame = {
    url: () => options.url,
    isDetached: () => closed,
  } as unknown as Frame;

  const handle = {
    ownerFrame: async () => frame,
    fill: async (value: string) => {
      filledValues.push(value);
      await options.onFill?.(value);
    },
    focus: async () => {},
    type: async (value: string) => {
      typedValues.push(value);
      await options.onType?.(value);
    },
    dispose: async () => {},
  };

  const locator = {
    elementHandle: async () => handle,
    fill: async (value: string) => {
      filledValues.push(value);
      await options.onFill?.(value);
    },
    pressSequentially: async (value: string) => {
      typedValues.push(value);
      await options.onType?.(value);
    },
    first: () => locator,
    waitFor: async () => {},
    count: async () => 1,
    isVisible: async () => true,
  } as unknown as Locator;

  const page = {
    url: () => options.url,
    title: async () => (options.onTitle ? await options.onTitle() : (options.title ?? 'Test Page')),
    isClosed: () => closed,
    close: async () => {
      closed = true;
      for (const listener of Array.from(listeners.get('close') ?? [])) listener();
    },
    context: () => ({}),
    video: () => null,
    mainFrame: () => frame,
    locator: () => locator,
    on: (event: string, listener: (...args: unknown[]) => void) => {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(listener);
      return page;
    },
    off: (event: string, listener: (...args: unknown[]) => void) => {
      listeners.get(event)?.delete(listener);
      return page;
    },
    once: (event: string, listener: (...args: unknown[]) => void) => {
      const wrapped = (...args: unknown[]) => {
        listeners.get(event)?.delete(wrapped);
        listener(...args);
      };
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(wrapped);
      return page;
    },
  } as unknown as Page;

  return { page, filledValues, typedValues };
}

function registerFakeBrowser(
  runtime: BrowseRuntime,
  browserId: string,
  pageIds: string[] = [],
  mode: BrowserEntry['mode'] = 'playwright',
): BrowserEntry {
  const entry = {
    id: browserId,
    mode,
    currentPageId: pageIds[0] ?? null,
    pageIds: new Set(pageIds),
    createdAt: new Date(),
  } as unknown as BrowserEntry;

  const originalGetBrowser = runtime.browserService.getBrowser.bind(runtime.browserService);
  vi.spyOn(runtime.browserService, 'getBrowser').mockImplementation((id) =>
    id === browserId ? entry : originalGetBrowser(id),
  );
  return entry;
}

function createSensitivePolicy(overrides: Partial<SensitiveInputPolicy> = {}): SensitiveInputPolicy {
  return {
    allowedOrigins: ['https://allowed.example.test'],
    generation: 1,
    currentGeneration: () => 1,
    signal: new AbortController().signal,
    resolveSecret: vi.fn(async () => 'default-secret'),
    readEnv: () => undefined,
    onResolved: vi.fn(),
    ...overrides,
  };
}

const executionModes: ReadonlyArray<{ name: string; options: BrowseOptions }> = [
  { name: 'default legacy', options: {} },
  { name: 'effectExecution', options: { effectExecution: true } },
];

describe.each(executionModes)('Phase 2A runtime contract ($name)', ({ options: modeOptions }) => {
  let root: string;
  let baseOptions: BrowseOptions;
  const runtimes: BrowseRuntime[] = [];

  const create = (overrides: BrowseOptions = {}, borrowedTelemetry?: ITelemetryService): BrowseRuntime => {
    const runtime = createBrowseRuntime({ ...baseOptions, ...overrides }, borrowedTelemetry);
    runtimes.push(runtime);
    return runtime;
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'browse-runtime-contract-'));
    baseOptions = {
      profilesDirectory: join(root, 'profiles'),
      workspaceRoot: root,
      env: { OTEL_SDK_DISABLED: 'true' },
      ...modeOptions,
    };
  });

  afterEach(async () => {
    await Promise.all(runtimes.splice(0).map((runtime) => runtime.dispose()));
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  describe('cold synchronous construction', () => {
    it('returns synchronously without starting browsers, servers, disk state, or telemetry work', () => {
      const { telemetry } = createBorrowedTelemetry();
      const profilesDir = join(root, 'cold-profiles');
      const originalEnv = process.env;
      const envReads: string[] = [];
      process.env = new Proxy(originalEnv, {
        get(target, key, receiver) {
          if (typeof key === 'string') envReads.push(key);
          return Reflect.get(target, key, receiver);
        },
      });

      let runtime: BrowseRuntime;
      try {
        runtime = create({ profilesDirectory: profilesDir }, telemetry);
      } finally {
        process.env = originalEnv;
      }

      expect(runtime).not.toBeInstanceOf(Promise);
      expect(typeof (runtime as unknown as { then?: unknown }).then).toBe('undefined');
      expect(Object.isFrozen(runtime.tools)).toBe(true);
      expect(Object.keys(runtime.tools).length).toBeGreaterThan(0);
      expect(runtime.browserService.listBrowsers()).toEqual([]);
      expect(runtime.stealthLauncher.listBrowsers()).toEqual([]);
      expect(runtime.extensionSessionRegistry.listSessions()).toEqual([]);
      expect(existsSync(profilesDir)).toBe(false);
      expect(envReads).toEqual([]);
      expect(telemetry.runInSpan).not.toHaveBeenCalled();
      expect(telemetry.log).not.toHaveBeenCalled();
      expect(telemetry.forceFlush).not.toHaveBeenCalled();
      expect(telemetry.shutdown).not.toHaveBeenCalled();
    });

    it('exposes an idempotent dispose() promise on a cold runtime', async () => {
      const { telemetry } = createBorrowedTelemetry();
      const runtime = create({}, telemetry);

      const first = runtime.dispose();
      const second = runtime.dispose();
      expect(first).toBeInstanceOf(Promise);
      expect(second).toBe(first);
      await expect(first).resolves.toBeUndefined();
      expect(telemetry.shutdown).not.toHaveBeenCalled();
    });
  });

  describe('borrowed telemetry', () => {
    it('forwards telemetry methods and wraps actual tool calls without shutting down the owner', async () => {
      const { telemetry, spanNames } = createBorrowedTelemetry({ traceId: 'host-trace-1' });
      const runtime = create({}, telemetry);
      const fake = createFakePlaywrightPage({ url: 'https://example.test/page', title: 'Example' });
      const pageId = await runtime.pageRegistry.register({
        page: fake.page,
        context: FAKE_CONTEXT,
        browserId: 'browser-1',
      });
      registerFakeBrowser(runtime, 'browser-1', [pageId]);

      expect(runtime.telemetry.isEnabled()).toBe(true);
      expect(runtime.telemetry.getActiveTraceContext()).toEqual({ traceId: 'host-trace-1' });
      runtime.telemetry.log('info', 'runtime.contract.event', { attributes: { scope: 'contract' } });
      await runtime.telemetry.forceFlush();

      const result = await runtime.tools.browser_list_pages.execute({ browserId: 'browser-1' });
      expect(result.isError).toBeFalsy();
      expect(resultText(result)).toContain(pageId);
      expect(spanNames).toContain('browse_tool.tool_executor.browser');
      expect(telemetry.log).toHaveBeenCalledOnce();
      expect(telemetry.forceFlush).toHaveBeenCalledOnce();

      await runtime.dispose();
      expect(telemetry.shutdown).not.toHaveBeenCalled();
    });
  });

  describe('runtime isolation', () => {
    it('isolates state, tool views, telemetry, and disposal across concurrent runtimes', async () => {
      const borrowedA = createBorrowedTelemetry({ traceId: 'trace-a' });
      const borrowedB = createBorrowedTelemetry({ traceId: 'trace-b' });
      const runtimeA = create({ profilesDirectory: join(root, 'profiles-a') }, borrowedA.telemetry);
      const runtimeB = create({ profilesDirectory: join(root, 'profiles-b') }, borrowedB.telemetry);

      expect(runtimeA.pageRegistry).not.toBe(runtimeB.pageRegistry);
      expect(runtimeA.profileService).not.toBe(runtimeB.profileService);
      expect(runtimeA.browserService).not.toBe(runtimeB.browserService);
      expect(runtimeA.stealthLauncher).not.toBe(runtimeB.stealthLauncher);
      expect(runtimeA.extensionTaskQueue).not.toBe(runtimeB.extensionTaskQueue);
      expect(runtimeA.extensionSessionRegistry).not.toBe(runtimeB.extensionSessionRegistry);
      expect(runtimeA.webSocketHub).not.toBe(runtimeB.webSocketHub);
      expect(runtimeA.linkTokens).not.toBe(runtimeB.linkTokens);
      expect(runtimeA.telemetry).not.toBe(runtimeB.telemetry);
      expect(runtimeA.tools.browser_list_pages).not.toBe(runtimeB.tools.browser_list_pages);

      const pageA = createFakePlaywrightPage({ url: 'https://a.example.test' });
      const pageB = createFakePlaywrightPage({ url: 'https://b.example.test' });
      const pageIdA = await runtimeA.pageRegistry.register({
        page: pageA.page,
        context: FAKE_CONTEXT,
        browserId: 'shared-browser-id',
      });
      const pageIdB = await runtimeB.pageRegistry.register({
        page: pageB.page,
        context: FAKE_CONTEXT,
        browserId: 'shared-browser-id',
      });
      registerFakeBrowser(runtimeA, 'shared-browser-id', [pageIdA]);
      registerFakeBrowser(runtimeB, 'shared-browser-id', [pageIdB]);

      const tokenA = runtimeA.linkTokens.issue('shared-browser-id');
      const tokenB = runtimeB.linkTokens.issue('shared-browser-id');
      runtimeA.extensionSessionRegistry.register({ browserId: 'shared-browser-id' });
      runtimeB.extensionSessionRegistry.register({ browserId: 'shared-browser-id' });

      const [listA, listB] = await Promise.all([
        runtimeA.tools.browser_list_pages.execute({ browserId: 'shared-browser-id' }),
        runtimeB.tools.browser_list_pages.execute({ browserId: 'shared-browser-id' }),
      ]);

      const parsedA = JSON.parse(resultText(listA)) as { pages: Array<{ pageId: string; url: string }> };
      const parsedB = JSON.parse(resultText(listB)) as { pages: Array<{ pageId: string; url: string }> };
      expect(parsedA.pages).toEqual([expect.objectContaining({ pageId: pageIdA, url: 'https://a.example.test' })]);
      expect(parsedB.pages).toEqual([expect.objectContaining({ pageId: pageIdB, url: 'https://b.example.test' })]);
      expect(borrowedA.telemetry.runInSpan).toHaveBeenCalledTimes(1);
      expect(borrowedB.telemetry.runInSpan).toHaveBeenCalledTimes(1);

      await runtimeA.dispose();

      expect(runtimeA.linkTokens.verify('shared-browser-id', tokenA)).toBe(false);
      expect(runtimeB.linkTokens.verify('shared-browser-id', tokenB)).toBe(true);
      expect(runtimeA.extensionSessionRegistry.listSessions()).toHaveLength(0);
      expect(runtimeB.extensionSessionRegistry.listSessions()).toHaveLength(1);
      expect(borrowedA.telemetry.shutdown).not.toHaveBeenCalled();
      expect(borrowedB.telemetry.shutdown).not.toHaveBeenCalled();

      const afterDisposeB = await runtimeB.tools.browser_list_pages.execute({ browserId: 'shared-browser-id' });
      expect(afterDisposeB.isError).toBeFalsy();
      expect(resultText(afterDisposeB)).toContain(pageIdB);
    });
  });

  describe('concurrent runWithOwner context propagation', () => {
    it('isolates concurrent browser_list_pages and telemetry spans across interleaved async turns', async () => {
      const observedOwnersInSpan: string[] = [];
      const { telemetry } = createBorrowedTelemetry({
        onRunInSpan: async () => {
          const owner = getCurrentOwnerId() ?? 'unscoped';
          const profile = getCurrentProfileName() ?? 'none';
          observedOwnersInSpan.push(`${owner}:${profile}`);
        },
      });
      const runtime = create({}, telemetry);

      let listing = false;
      const gateAStarted = createDeferred<void>();
      const gateBStarted = createDeferred<void>();
      const releaseA = createDeferred<void>();
      const releaseB = createDeferred<void>();

      const pageA = createFakePlaywrightPage({
        url: 'https://owner-a.example.test',
        onTitle: async () => {
          if (!listing) return 'Owner A Page';
          gateAStarted.resolve();
          await releaseA.promise;
          expect(getCurrentOwnerId()).toBe('owner-a');
          expect(getCurrentProfileName()).toBe('profile-a');
          return 'Owner A Page';
        },
      });
      const pageB = createFakePlaywrightPage({
        url: 'https://owner-b.example.test',
        onTitle: async () => {
          if (!listing) return 'Owner B Page';
          gateBStarted.resolve();
          await releaseB.promise;
          expect(getCurrentOwnerId()).toBe('owner-b');
          expect(getCurrentProfileName()).toBe('profile-b');
          return 'Owner B Page';
        },
      });

      const pageIdA = await runWithOwner(
        'owner-a',
        () =>
          runtime.pageRegistry.register({
            page: pageA.page,
            context: FAKE_CONTEXT,
            browserId: 'browser-1',
            profileName: 'profile-a',
          }),
        'profile-a',
      );
      const pageIdB = await runWithOwner(
        'owner-b',
        () =>
          runtime.pageRegistry.register({
            page: pageB.page,
            context: FAKE_CONTEXT,
            browserId: 'browser-1',
            profileName: 'profile-b',
          }),
        'profile-b',
      );
      registerFakeBrowser(runtime, 'browser-1', [pageIdA, pageIdB]);

      listing = true;
      const callA = runWithOwner(
        'owner-a',
        () => runtime.tools.browser_list_pages.execute({ browserId: 'browser-1' }),
        'profile-a',
      );
      const callB = runWithOwner(
        'owner-b',
        () => runtime.tools.browser_list_pages.execute({ browserId: 'browser-1' }),
        'profile-b',
      );

      await Promise.all([gateAStarted.promise, gateBStarted.promise]);
      releaseB.resolve();
      releaseA.resolve();

      const [resultA, resultB] = await Promise.all([callA, callB]);
      expect(resultA.isError).toBeFalsy();
      expect(resultB.isError).toBeFalsy();
      const parsedA = JSON.parse(resultText(resultA)) as { pages: Array<{ pageId: string; url: string }> };
      const parsedB = JSON.parse(resultText(resultB)) as { pages: Array<{ pageId: string; url: string }> };
      expect(parsedA.pages.map((p) => p.pageId)).toEqual([pageIdA]);
      expect(parsedB.pages.map((p) => p.pageId)).toEqual([pageIdB]);
      expect(observedOwnersInSpan).toContain('owner-a:profile-a');
      expect(observedOwnersInSpan).toContain('owner-b:profile-b');
      expect(getCurrentOwnerId()).toBeUndefined();
    });

    it('refuses cross-owner browser_close_page while allowing same-owner close concurrently', async () => {
      const runtime = create();
      const pageA = createFakePlaywrightPage({ url: 'https://owner-a.example.test' });
      const pageB = createFakePlaywrightPage({ url: 'https://owner-b.example.test' });

      const pageIdA = await runWithOwner('owner-a', () =>
        runtime.pageRegistry.register({ page: pageA.page, context: FAKE_CONTEXT, browserId: 'browser-1' }),
      );
      const pageIdB = await runWithOwner('owner-b', () =>
        runtime.pageRegistry.register({ page: pageB.page, context: FAKE_CONTEXT, browserId: 'browser-1' }),
      );
      registerFakeBrowser(runtime, 'browser-1', [pageIdA, pageIdB]);

      const [crossClose, ownClose] = await Promise.all([
        runWithOwner('owner-a', () => runtime.tools.browser_close_page.execute({ pageId: pageIdB })),
        runWithOwner('owner-a', () => runtime.tools.browser_close_page.execute({ pageId: pageIdA })),
      ]);

      expect(crossClose.isError).toBe(true);
      expect(resultText(crossClose)).toContain('agent session "owner-b"');
      expect(ownClose.isError).toBeFalsy();
      expect(runtime.pageRegistry.get(pageIdA)).toBeUndefined();
      expect(runtime.pageRegistry.get(pageIdB)).toBeDefined();
    });
  });

  describe('concurrent SensitiveInputPolicy context propagation', () => {
    it('propagates distinct policies concurrently through browser_fill and browser_type without cross-talk or leakage', async () => {
      const { telemetry, spanNames } = createBorrowedTelemetry();
      const runtime = create({}, telemetry);

      const originA = 'https://alpha.example.test';
      const originB = 'https://beta.example.test';
      const secretA = 'alpha-secret-value-1';
      const secretB = 'beta-secret-value-2';

      const pageA = createFakePlaywrightPage({ url: `${originA}/login` });
      const pageB = createFakePlaywrightPage({ url: `${originB}/login` });
      const pageIdA = await runWithOwner('owner-a', () =>
        runtime.pageRegistry.register({ page: pageA.page, context: FAKE_CONTEXT, browserId: 'browser-1' }),
      );
      const pageIdB = await runWithOwner('owner-b', () =>
        runtime.pageRegistry.register({ page: pageB.page, context: FAKE_CONTEXT, browserId: 'browser-1' }),
      );
      registerFakeBrowser(runtime, 'browser-1', [pageIdA, pageIdB]);

      const resolveAStarted = createDeferred<void>();
      const resolveBStarted = createDeferred<void>();
      const releaseA = createDeferred<void>();
      const releaseB = createDeferred<void>();

      const policyA = createSensitivePolicy({
        allowedOrigins: [originA],
        resolveSecret: vi.fn(async (_name, origin) => {
          resolveAStarted.resolve();
          await releaseA.promise;
          expect(getCurrentOwnerId()).toBe('owner-a');
          expect(origin).toBe(originA);
          return secretA;
        }),
      });
      const policyB = createSensitivePolicy({
        allowedOrigins: [originB],
        resolveSecret: vi.fn(async (_name, origin) => {
          resolveBStarted.resolve();
          await releaseB.promise;
          expect(getCurrentOwnerId()).toBe('owner-b');
          expect(origin).toBe(originB);
          return secretB;
        }),
      });

      const fillA = runWithOwner('owner-a', () =>
        runWithSensitiveInput(policyA, () =>
          runtime.tools.browser_fill.execute({
            pageId: pageIdA,
            selector: '#pass-a',
            value: '{{ secrets.PASS_A }}',
          }),
        ),
      );
      const typeB = runWithOwner('owner-b', () =>
        runWithSensitiveInput(policyB, () =>
          runtime.tools.browser_type.execute({
            pageId: pageIdB,
            selector: '#pass-b',
            text: '{{ secrets.PASS_B }}',
          }),
        ),
      );

      await Promise.all([resolveAStarted.promise, resolveBStarted.promise]);
      releaseB.resolve();
      releaseA.resolve();

      const [resultA, resultB] = await Promise.all([fillA, typeB]);
      expect(resultA.isError).toBeFalsy();
      expect(resultB.isError).toBeFalsy();
      expect(pageA.filledValues).toEqual([secretA]);
      expect(pageB.typedValues).toEqual([secretB]);
      expect(policyA.onResolved).toHaveBeenCalledWith(secretA);
      expect(policyB.onResolved).toHaveBeenCalledWith(secretB);
      expect(policyA.onResolved).not.toHaveBeenCalledWith(secretB);
      expect(policyB.onResolved).not.toHaveBeenCalledWith(secretA);

      const textA = resultText(resultA);
      const textB = resultText(resultB);
      expect(textA).not.toContain(secretA);
      expect(textA).not.toContain('PASS_A');
      expect(textA).not.toContain('#pass-a');
      expect(textB).not.toContain(secretB);
      expect(textB).not.toContain('PASS_B');
      expect(textB).not.toContain('#pass-b');
      expect(spanNames).toEqual([]);
    });

    it('refuses template input without a SensitiveInputPolicy and rejects cross-owner template fills', async () => {
      const runtime = create();
      const origin = 'https://login.example.test';
      const pageA = createFakePlaywrightPage({ url: `${origin}/login` });
      const pageB = createFakePlaywrightPage({ url: `${origin}/login` });
      const pageIdA = await runWithOwner('owner-a', () =>
        runtime.pageRegistry.register({ page: pageA.page, context: FAKE_CONTEXT, browserId: 'browser-1' }),
      );
      const pageIdB = await runWithOwner('owner-b', () =>
        runtime.pageRegistry.register({ page: pageB.page, context: FAKE_CONTEXT, browserId: 'browser-1' }),
      );
      registerFakeBrowser(runtime, 'browser-1', [pageIdA, pageIdB]);

      const withoutPolicy = await runWithOwner('owner-a', () =>
        runtime.tools.browser_fill.execute({
          pageId: pageIdA,
          selector: '#pass',
          value: '{{ secrets.PASS }}',
        }),
      );
      expect(withoutPolicy.isError).toBe(true);
      expect(resultText(withoutPolicy)).toBe('Input templates require a profile-bound browser session');

      const policyA = createSensitivePolicy({
        allowedOrigins: [origin],
        resolveSecret: vi.fn(async () => 'should-not-resolve'),
      });
      const crossOwner = await runWithOwner('owner-a', () =>
        runWithSensitiveInput(policyA, () =>
          runtime.tools.browser_fill.execute({
            pageId: pageIdB,
            selector: '#pass',
            value: '{{ secrets.PASS }}',
          }),
        ),
      );
      expect(crossOwner.isError).toBe(true);
      expect(policyA.resolveSecret).not.toHaveBeenCalled();
      expect(pageB.filledValues).toEqual([]);
    });

    it('injects custom asyncContext from createBrowseRuntime into owner, sensitive input, and telemetry contexts', async () => {
      const created = vi.fn();
      const base = nodeAsyncContext();
      const customAsyncContext: AsyncContextService = {
        create<T>() {
          created();
          return base.create<T>();
        },
      };
      const runtime = create({ asyncContext: customAsyncContext });
      try {
        expect(runtime).toBeDefined();
        expect(created).toHaveBeenCalledTimes(3);
        const policy = createSensitivePolicy();
        runWithOwner('custom-owner', () => {
          expect(getCurrentOwnerId()).toBe('custom-owner');
        });
        runWithSensitiveInput(policy, () => {
          expect(readSensitiveInputPolicy()).toBe(policy);
        });
        runWithTelemetryContext({ agentSessionId: 'custom-sess' }, () => {
          expect(getCurrentTelemetryContext()).toEqual({ agentSessionId: 'custom-sess' });
        });
      } finally {
        bindBrowseAsyncContext(nodeAsyncContext());
      }
    });
  });
});
