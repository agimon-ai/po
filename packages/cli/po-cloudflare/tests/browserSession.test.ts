// The persistent session browser over a faked Browser Run: prepaid metering, reconnect, policy, handoff.
import { runInNewContext } from 'node:vm';

import type { ElementHandle } from '@cloudflare/puppeteer';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';

import type { RenderRequest } from '../src/composition/browser';
import {
  createCloudBrowserSession,
  IDLE_MS,
  targetSelector,
  type SessionBrowser,
  type SessionCdp,
  type SessionDriver,
  type SessionPage,
  type SessionField,
  type SessionFrame,
  type CloudBrowserSessionOptions,
  type SessionStore,
} from '../src/composition/browserSession';

const RUN_ID = 'browser-run-secret-id';

interface FakeOptions {
  /** Where a click navigates, if anywhere. */
  clickTo?: string;
  passwordField?: boolean;
  click?: () => Promise<void>;
  frameOrigin?: () => string;
  detached?: () => boolean;
  domOrigin?: string;
  type?: (value: string) => Promise<void>;
  commit?: (value: string) => void;
  event?: (name: string) => void;
  beforeCommit?: () => void;
  callFunctionOn?: () => Promise<void>;
  controlRequest?: (method: string) => void;
  handoffActive?: () => boolean;
  title?: () => string;
}

function gate() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function fakeRun(fake: FakeOptions = {}) {
  let targets = 0;
  const typed: string[] = [];
  const keyboardTyped: string[] = [];
  const committed: { origin: string; value: string }[] = [];
  const handoffListeners: ((event: unknown) => void)[] = [];
  const sent: { method: string; params?: Record<string, unknown> }[] = [];
  const makePage = (): SessionPage & { closed: boolean } => {
    let handler: ((request: RenderRequest) => void) | undefined;
    let current = 'about:blank';
    const targetId = `target-${++targets}`;
    const navigate = (url: string) =>
      new Promise<void>((resolve, reject) => {
        handler!({
          url: () => url,
          isNavigationRequest: () => true,
          continue: async () => {
            current = url;
            resolve();
          },
          abort: async () => reject(new Error('net::ERR_BLOCKED_BY_CLIENT')),
        });
      });
    const cdp: SessionCdp = {
      send: async (method, params) => {
        if (method === 'Cloudflare.getLiveView' || method === 'Cloudflare.handoff') fake.controlRequest?.(method);
        sent.push({ method, ...(params ? { params } : {}) });
        if (method === 'Runtime.callFunctionOn') await fake.callFunctionOn?.();
        if (method === 'Target.getTargetInfo') return { targetInfo: { targetId } };
        if (method === 'Cloudflare.getLiveView') return { devtoolsFrontendUrl: `https://live.browser.run/${targetId}` };
        if (method === 'Cloudflare.handoff') return { targetId, handoffId: 'handoff-1' };
        if (method === 'Cloudflare.getHandoffState') return { active: fake.handoffActive?.() ?? false };
        return {};
      },
      on: (event, listener) => {
        if (event === 'Cloudflare.handoffComplete') handoffListeners.push(listener);
      },
    };
    const frame: SessionFrame = {
      url: () => fake.frameOrigin?.() ?? current,
      get detached() {
        return fake.detached?.() ?? page.closed;
      },
    };
    const page = {
      closed: false,
      setRequestInterception: async () => {},
      on: (_event: 'request', next: (request: RenderRequest) => void) => {
        handler = next;
      },
      setViewport: async () => {},
      goto: async (url: string) => {
        await navigate(url);
        return { status: () => 200 };
      },
      waitForNavigation: () => new Promise((resolve) => setTimeout(resolve, 5)),
      waitForSelector: async () => ({
        click: async () => {
          // A click onto a refused host is aborted by the guard: report not navigated and let the
          // service close the tab. Any other navigation failure is a broken fake and must surface.
          if (fake.clickTo)
            await navigate(fake.clickTo).catch((error: unknown): false => {
              if (error instanceof Error && error.message === 'net::ERR_BLOCKED_BY_CLIENT') return false;
              throw error;
            });
          await fake.click?.();
        },
        type: vi.fn(async (value: string) => {
          keyboardTyped.push(value);
          typed.push(value);
          await fake.type?.(value);
        }),
        get frame() {
          return frame;
        },
        evaluate: async <T>(
          fn: (element: SessionField, input?: { origin: string; value: string }) => T,
          input?: { origin: string; value: string },
        ) => {
          class NativeInput {
            #value = 'old';
            readonly type = fake.passwordField ? 'password' : 'text';
            readonly tagName = 'INPUT';
            readonly isConnected = !frame.detached;
            readonly ownerDocument = { location: { origin: fake.domOrigin ?? 'https://spoof.example' } };
            get value() {
              return this.#value;
            }
            set value(value: string) {
              this.#value = value;
              if (value) {
                typed.push(value);
                committed.push({ origin: new URL(frame.url()).origin, value });
                fake.commit?.(value);
              }
            }
            dispatchEvent(event: Event) {
              fake.event?.(event.type);
              return true;
            }
          }
          if (input) {
            // Model a submitted CDP command that has not yet executed in the renderer.
            await cdp.send('Runtime.callFunctionOn');
            fake.beforeCommit?.();
          }
          const field = new NativeInput();
          return runInNewContext(`(${fn.toString()})(field, input)`, {
            field,
            input,
            location: { origin: new URL(frame.url()).origin },
            HTMLInputElement: NativeInput,
            HTMLTextAreaElement: NativeInput,
            Event,
          }) as T;
        },
      }),
      keyboard: { press: async () => {} },
      accessibility: { snapshot: async () => ({ role: 'RootWebArea', name: 'Example' }) },
      url: () => current,
      title: async () => fake.title?.() ?? 'Example',
      evaluate: async (expression: string) =>
        expression.includes('document.links') ? [{ text: 'Next', href: 'https://example.com/next' }] : 'Hello',
      screenshot: async () => 'iVBORw0KGgo=',
      createCDPSession: async () => cdp,
      close: async () => {
        page.closed = true;
      },
    };
    return page;
  };
  const makeBrowser = (): SessionBrowser & { pageList: SessionPage[] } => {
    const browser = {
      pageList: [] as SessionPage[],
      get connected() {
        return true;
      },
      sessionId: () => RUN_ID,
      newPage: async () => {
        const page = makePage();
        browser.pageList.push(page);
        return page;
      },
      pages: async () => browser.pageList.filter((page) => !(page as unknown as { closed: boolean }).closed),
      on: () => undefined,
      close: vi.fn(async () => {}),
      disconnect: vi.fn(async () => {}),
    };
    return browser;
  };
  const browsers: ReturnType<typeof makeBrowser>[] = [];
  const driver = {
    launch: vi.fn<SessionDriver['launch']>(async () => {
      const browser = makeBrowser();
      browsers.push(browser);
      return browser;
    }),
    connect: vi.fn<SessionDriver['connect']>(async () => browsers.at(-1) ?? Promise.reject(new Error('gone'))),
  };
  return {
    driver,
    sent,
    typed,
    keyboardTyped,
    committed,
    browsers,
    completeHandoff: (event: unknown) => handoffListeners.forEach((listener) => listener(event)),
  };
}

function memoryStore(): SessionStore & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  return {
    data,
    get: async <T>(key: string) => data.get(key) as T | undefined,
    put: async (key, value) => void data.set(key, value),
    delete: async (key) => data.delete(key),
  };
}

function session(
  run = fakeRun(),
  options: {
    store?: ReturnType<typeof memoryStore>;
    used?: number;
    slotOk?: boolean;
    timeoutMs?: number;
    resolveSecret?: CloudBrowserSessionOptions['resolveSecret'];
  } = {},
) {
  const store = options.store ?? memoryStore();
  const clock = { now: 1_000_000 };
  const usage = { used: options.used ?? 0 };
  const quota = vi.fn(async (seconds: number) => {
    usage.used += seconds;
    return { used: usage.used, limit: 3600 };
  });
  const slot = vi.fn<CloudBrowserSessionOptions['slot']>(async () => ({
    ok: options.slotOk ?? true,
    open: 2,
    limit: 2,
  }));
  const service = createCloudBrowserSession({
    binding: {} as Parameters<SessionDriver['launch']>[0],
    blockedHosts: ['po.example.org'],
    quota,
    slot,
    storage: store,
    driver: run.driver,
    now: () => clock.now,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.resolveSecret ? { resolveSecret: options.resolveSecret } : {}),
  });
  return { service, run, store, clock, quota, slot, usage };
}

it('retires tabs on environment replacement and rejects stale calls', async () => {
  const { service, run } = session();
  const first = new AbortController();
  const next = new AbortController();
  const open = () => service.navigate({ url: 'https://allowed.example/' });
  await service.withEnvironment(first.signal, open);
  await service.withEnvironment(first.signal, open);
  expect(run.browsers).toHaveLength(1);
  first.abort();
  expect(service.ownsEnvironment(first.signal)).toBe(false);
  await service.withEnvironment(next.signal, open);
  expect(run.browsers[0]!.close).toHaveBeenCalledOnce();
  expect(run.browsers).toHaveLength(2);
  await expect(service.withEnvironment(first.signal, open)).rejects.toThrow();
  expect(service.ownsEnvironment(next.signal)).toBe(true);
});

describe('edge profile credential input', () => {
  it('pins the driver frame port to the installed Puppeteer ElementHandle API', () => {
    expectTypeOf<SessionFrame>().toEqualTypeOf<Pick<ElementHandle['frame'], 'url' | 'detached'>>();
  });
  const secret = 'disposable-edge-credential';
  const template = { target: { selector: '#token' }, value: '{{ secret.TOKEN }}' } as const;
  it('delivers only to the protocol-owned frame origin, preserves invocation evidence and suppresses all value-bearing reads', async () => {
    let title = 'Example';
    const run = fakeRun({
      passwordField: true,
      title: () => title,
      commit: () => {
        title = secret;
      },
    });
    const resolve = vi.fn(async (_name: string, _origin: string, signal: AbortSignal, operationSignal: AbortSignal) => {
      expect(signal).not.toBe(operationSignal);
      return secret;
    });
    const { service, store } = session(run, { resolveSecret: resolve });
    const tab = await service.navigate({ url: 'https://allowed.example/form' });
    const operation = new AbortController().signal;
    const result = await service.fill(template, new AbortController().signal, operation);
    expect(resolve).toHaveBeenCalledWith('TOKEN', 'https://allowed.example', expect.any(AbortSignal), operation);
    expect(run.typed).toEqual([secret]);
    expect(result).toMatchObject({ pageId: tab.pageId, url: '[protected]', title: 'Protected page' });
    for (const read of [
      () => service.snapshot({}),
      () => service.screenshot({}),
      () => service.liveView({}),
      () => service.handoff({ instructions: 'Read page' }),
    ])
      await expect(read()).rejects.toThrow('Protected');
    expect(await service.peekFrame(tab.pageId)).toBeUndefined();
    expect(JSON.stringify(await service.peekPages())).not.toContain(secret);
    expect(JSON.stringify(await service.listPages())).not.toContain(secret);
    expect(JSON.stringify([...store.data.values()])).not.toContain(secret);
    expect(store.data.get('browser-session')).toMatchObject({ sensitive: true });
    await service.close();
    title = 'Example';
    await service.navigate({ url: 'https://allowed.example/empty' });
    expect((await service.snapshot({})).text).toBe('Hello');
  });
  it('never follows focus retargeting into another origin or uses the global keyboard for credentials', async () => {
    let origin = 'https://allowed.example';
    const run = fakeRun({
      frameOrigin: () => origin,
      type: async () => {
        origin = 'https://wrong.example';
      },
    });
    const { service } = session(run, { resolveSecret: async () => secret });
    await service.navigate({ url: 'https://allowed.example/' });
    await service.fill(template, undefined, new AbortController().signal);
    expect(run.keyboardTyped).toEqual([]);
    expect(run.committed).toEqual([{ origin: 'https://allowed.example', value: secret }]);
  });
  it('rejects a document navigation between host checks and the atomic element command', async () => {
    let origin = 'https://allowed.example';
    const run = fakeRun({
      frameOrigin: () => origin,
      beforeCommit: () => {
        origin = 'https://wrong.example';
      },
    });
    const { service } = session(run, { resolveSecret: async () => secret });
    await service.navigate({ url: 'https://allowed.example/' });
    await expect(service.fill(template, undefined, new AbortController().signal)).rejects.toThrow(
      'Profile secret fill failed',
    );
    expect(run.typed).toEqual([]);
    expect(run.keyboardTyped).toEqual([]);
  });
  it('has one complete element write, not a lingering key stream, when cancellation arrives during input events', async () => {
    const cancellation = new AbortController();
    const events: string[] = [];
    const run = fakeRun({
      event: (name) => {
        events.push(name);
        if (name === 'input') cancellation.abort();
      },
    });
    const { service } = session(run, { resolveSecret: async () => secret });
    await service.navigate({ url: 'https://allowed.example/' });
    await expect(service.fill(template, cancellation.signal, new AbortController().signal)).rejects.toThrow(
      'Profile secret fill failed',
    );
    expect(run.typed).toEqual([secret]);
    expect(events).toEqual(['input', 'change']);
    expect(run.keyboardTyped).toEqual([]);
    await service.click({ target: { selector: '#next' } });
    expect(run.typed).toEqual([secret]);
  });
  it.each(['resolve', 'reject'] as const)(
    'holds the credential queue after abort until submitted evaluation %s',
    async (outcome) => {
      const submitted = gate();
      const delivery = gate();
      const cancellation = new AbortController();
      const order: string[] = [];
      const nextEntered = vi.fn(async () => {
        order.push('next operation');
      });
      const fulfilled = vi.fn();
      const run = fakeRun({
        callFunctionOn: async () => {
          submitted.resolve();
          await delivery.promise;
        },
        commit: () => {
          order.push('credential effect');
        },
        click: nextEntered,
      });
      const { service, quota } = session(run, { resolveSecret: async () => secret });
      await service.navigate({ url: 'https://allowed.example/' });
      const fill = service.fill(template, cancellation.signal, new AbortController().signal).then(fulfilled);
      const rejected = expect(fill).rejects.toThrow('Profile secret fill failed');
      await submitted.promise;
      expect(run.typed).toEqual([]);
      cancellation.abort();
      await rejected;
      quota.mockClear();
      const next = service.click({ target: { selector: '#next' } });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(quota).not.toHaveBeenCalled();
      expect(nextEntered).not.toHaveBeenCalled();
      expect(fulfilled).not.toHaveBeenCalled();
      expect(run.typed).toEqual([]);
      if (outcome === 'resolve') delivery.resolve();
      else delivery.reject(new Error('Private renderer diagnostic'));
      await next;
      expect(order).toEqual(outcome === 'resolve' ? ['credential effect', 'next operation'] : ['next operation']);
      expect(fulfilled).not.toHaveBeenCalled();
    },
  );
  it.each(['hang', 'reject'] as const)(
    'retires a deadline-stalled credential browser without releasing its replacement slot when provider close %s',
    async (outcome) => {
      const submitted = gate();
      const delivery = gate();
      const run = fakeRun({
        callFunctionOn: async () => {
          submitted.resolve();
          await delivery.promise;
        },
      });
      const { service, store, slot } = session(run, { timeoutMs: 30, resolveSecret: async () => secret });
      await service.navigate({ url: 'https://allowed.example/' });
      const suspect = run.browsers[0]!;
      const oldClose = gate();
      if (outcome === 'hang') vi.mocked(suspect.close).mockImplementation(() => oldClose.promise);
      else vi.mocked(suspect.close).mockRejectedValue(new Error(`Provider diagnostic: ${secret}`));
      const fill = service.fill(template, undefined, new AbortController().signal);
      const rejected = expect(fill).rejects.toThrow('Profile secret fill failed');
      await submitted.promise;
      await rejected;
      const next = await service.navigate({ url: 'https://allowed.example/fresh' });
      expect(next.reason).toBe(outcome === 'reject' ? 'Protected browser close failed.' : undefined);
      expect(JSON.stringify(next)).not.toContain(secret);
      expect(suspect.close).toHaveBeenCalledOnce();
      expect(run.driver.connect).not.toHaveBeenCalled();
      expect(run.driver.launch).toHaveBeenCalledTimes(2);
      expect(run.browsers[1]).not.toBe(suspect);
      expect(store.data.get('browser-session')).not.toHaveProperty('sensitive');
      expect(slot).toHaveBeenLastCalledWith(true);
      oldClose.resolve();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(slot.mock.calls.map(([open]) => open)).toEqual([true, true, false, true]);
      delivery.resolve();
    },
  );
  it('does not commit when the final authorization aborts the operation', async () => {
    const cancellation = new AbortController();
    const resolve = vi
      .fn()
      .mockResolvedValueOnce(secret)
      .mockImplementationOnce(async () => {
        cancellation.abort();
        return secret;
      });
    const { service, run } = session(fakeRun(), { resolveSecret: resolve });
    await service.navigate({ url: 'https://allowed.example/' });
    await expect(service.fill(template, cancellation.signal, new AbortController().signal)).rejects.toThrow(
      'Profile secret fill failed',
    );
    expect(run.typed).toEqual([]);
  });
  it.each(['liveView', 'handoff'] as const)(
    'persists %s exposure before requesting a capability and refuses fill until full close, including cold reconnect',
    async (method) => {
      const store = memoryStore();
      const order: string[] = [];
      vi.spyOn(store, 'put').mockImplementation(async (key, value) => {
        if ((value as { controlExposed?: boolean }).controlExposed) order.push('persist');
        store.data.set(key, value);
      });
      const run = fakeRun({
        controlRequest: () => {
          expect(store.data.get('browser-session')).toMatchObject({ controlExposed: true });
          order.push('request');
        },
      });
      const resolve = vi.fn(async () => secret);
      const { service, clock } = session(run, { store, resolveSecret: resolve });
      const tab = await service.navigate({ url: 'https://allowed.example/' });
      if (method === 'liveView') await service.liveView({});
      else await service.handoff({ instructions: 'Sign in' });
      expect(order.indexOf('persist')).toBeLessThan(order.indexOf('request'));
      await expect(service.fill(template, undefined, new AbortController().signal)).rejects.toThrow(
        'Close it and open a new one',
      );
      clock.now += 180_000;
      run.completeHandoff({ handoffId: 'handoff-1', success: true });
      await expect(service.fill(template, undefined, new AbortController().signal)).rejects.toThrow(
        'Close it and open a new one',
      );
      await service.detach();
      const reopened = session(run, { store, resolveSecret: resolve }).service;
      await reopened.peekFrame(tab.pageId);
      await expect(reopened.fill(template, undefined, new AbortController().signal)).rejects.toThrow(
        'Close it and open a new one',
      );
      expect(resolve).not.toHaveBeenCalled();
      await reopened.close();
      await reopened.navigate({ url: 'https://allowed.example/' });
      await reopened.fill(template, undefined, new AbortController().signal);
      expect(run.typed).toEqual([secret]);
    },
  );
  it('requires a fresh browser when a legacy record has no control-capability history', async () => {
    const run = fakeRun();
    const resolve = vi.fn(async () => secret);
    const { service, store } = session(run, { resolveSecret: resolve });
    await service.navigate({ url: 'https://allowed.example/' });
    const legacy = { ...(store.data.get('browser-session') as Record<string, unknown>) };
    delete legacy.capabilityTracking;
    store.data.set('browser-session', legacy);
    await service.detach();
    const reopened = session(run, { store, resolveSecret: resolve }).service;
    await expect(reopened.fill(template, undefined, new AbortController().signal)).rejects.toThrow(
      'Close it and open a new one',
    );
    expect(resolve).not.toHaveBeenCalled();
    await reopened.close();
    await reopened.navigate({ url: 'https://allowed.example/' });
    await reopened.fill(template, undefined, new AbortController().signal);
    expect(run.typed).toEqual([secret]);
  });
  it.each(['liveView', 'handoff'] as const)(
    'does not request a provider %s capability if its durable fence cannot be saved',
    async (method) => {
      const store = memoryStore();
      vi.spyOn(store, 'put').mockImplementation(async (key, value) => {
        if ((value as { controlExposed?: boolean }).controlExposed) throw new Error('Storage unavailable');
        store.data.set(key, value);
      });
      const { service, run } = session(fakeRun(), { store, resolveSecret: async () => secret });
      await service.navigate({ url: 'https://allowed.example/' });
      await expect(
        method === 'liveView' ? service.liveView({}) : service.handoff({ instructions: 'Sign in' }),
      ).rejects.toThrow('Storage unavailable');
      expect(run.sent.some(({ method }) => method === 'Cloudflare.getLiveView')).toBe(false);
      expect(run.typed).toEqual([]);
    },
  );

  it('does not trust a spoofed DOM origin and sanitizes resolver diagnostics', async () => {
    const run = fakeRun({ frameOrigin: () => 'https://wrong.example/iframe', domOrigin: 'https://allowed.example' });
    const resolve = vi.fn(async (_name: string, origin: string) => {
      if (origin !== 'https://allowed.example') throw new Error(`Never return ${secret}`);
      return secret;
    });
    const { service } = session(run, { resolveSecret: resolve });
    await service.navigate({ url: 'https://allowed.example/' });
    await expect(service.fill(template, undefined, new AbortController().signal)).rejects.toThrow(
      /^Profile secret fill failed/,
    );
    expect(resolve).toHaveBeenCalledWith(
      'TOKEN',
      'https://wrong.example',
      expect.any(AbortSignal),
      expect.any(AbortSignal),
    );
    expect(run.typed).toEqual([]);
  });
  it('refuses a frame that changes origin during resolution and retains its conservative read lock', async () => {
    let origin = 'https://allowed.example';
    const run = fakeRun({ frameOrigin: () => origin });
    const { service } = session(run, {
      resolveSecret: async () => {
        origin = 'https://wrong.example';
        return secret;
      },
    });
    await service.navigate({ url: 'https://allowed.example/' });
    await expect(service.fill(template, undefined, new AbortController().signal)).rejects.toThrow(
      'Profile secret fill failed',
    );
    expect(run.typed).toEqual([]);
    await expect(service.snapshot({})).rejects.toThrow('Protected');
  });
  it('refuses missing invocation evidence, environment injection and unsupported templates before lookup', async () => {
    const resolve = vi.fn(async () => secret);
    const { service, run } = session(fakeRun(), { resolveSecret: resolve });
    await service.navigate({ url: 'https://allowed.example/' });
    await expect(service.fill(template)).rejects.toThrow('Profile secret fill failed');
    for (const value of [
      '{{ env.TOKEN }}',
      '{{ secret.TOKEN | append: "x" }}',
      '{% secret.TOKEN %}',
      '{{ secret.A }}{{ secret.B }}',
    ])
      await expect(service.fill({ ...template, value }, undefined, new AbortController().signal)).rejects.toThrow(
        'Profile secret fill failed',
      );
    expect(resolve).not.toHaveBeenCalled();
    expect(run.typed).toEqual([]);
  });
  it('rechecks the same grant at delivery after asynchronous page preparation', async () => {
    const resolve = vi.fn().mockResolvedValueOnce(secret).mockRejectedValueOnce(new Error('Grant was revoked'));
    const { service, run } = session(fakeRun(), { resolveSecret: resolve });
    await service.navigate({ url: 'https://allowed.example/' });
    await expect(service.fill(template, undefined, new AbortController().signal)).rejects.toThrow(
      'Profile secret fill failed',
    );
    expect(run.typed).toEqual([]);
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it('fences cancellation and never types or returns a resolver error containing the value', async () => {
    const cancellation = new AbortController();
    const { service, run } = session(fakeRun(), {
      resolveSecret: async () => {
        cancellation.abort();
        return secret;
      },
    });
    await service.navigate({ url: 'https://allowed.example/' });
    await expect(service.fill(template, cancellation.signal, new AbortController().signal)).rejects.toThrow(
      'Profile secret fill failed',
    );
    expect(run.typed).toEqual([]);
  });
  it('persists read and screenshot suppression through disconnect and cold reconnect without persisting values', async () => {
    const run = fakeRun();
    const { service, store } = session(run, { resolveSecret: async () => secret });
    const tab = await service.navigate({ url: 'https://allowed.example/' });
    await service.fill(template, undefined, new AbortController().signal);
    await service.detach();
    const { service: reopened } = session(run, { store, resolveSecret: async () => secret });
    const connections = run.driver.connect.mock.calls.length;
    expect(await reopened.peekFrame(tab.pageId)).toBeUndefined();
    expect(run.driver.connect).toHaveBeenCalledTimes(connections);
    expect(JSON.stringify(await reopened.peekPages())).not.toContain(secret);
    await expect(reopened.snapshot({})).rejects.toThrow('Protected');
    await expect(reopened.screenshot({})).rejects.toThrow('Protected');
    expect(JSON.stringify([...store.data.values()])).not.toContain(secret);
  });
  it('sanitizes page errors after a secret reaches an element', async () => {
    const run = fakeRun({
      commit: () => {
        throw new Error(`Browser echoed ${secret}`);
      },
    });
    const { service } = session(run, { resolveSecret: async () => secret });
    await service.navigate({ url: 'https://allowed.example/' });
    await expect(service.fill(template, undefined, new AbortController().signal)).rejects.toThrow(
      /^Profile secret fill failed\. Check the reference and allowed site\.$/,
    );
    expect(run.typed).toEqual([secret]);
    await expect(service.snapshot({})).rejects.toThrow('Protected');
  });
});

describe('createCloudBrowserSession', () => {
  it('launches once, prepays the idle window, and charges only the time that passed on the next call', async () => {
    const { service, run, quota, clock, store } = session();
    const first = await service.navigate({ url: 'https://example.com/' });
    expect(first).toMatchObject({ url: 'https://example.com/', status: 200, title: 'Example' });
    expect(quota).toHaveBeenLastCalledWith(IDLE_MS / 1000);
    clock.now += 10_000;
    await service.snapshot({});
    expect(quota).toHaveBeenLastCalledWith(10);
    expect(run.driver.launch).toHaveBeenCalledTimes(1);
    expect(store.data.get('browser-session')).toEqual({
      capabilityTracking: 1,
      id: RUN_ID,
      paidUntil: clock.now + IDLE_MS,
      current: first.pageId,
      tabs: [{ pageId: first.pageId, url: 'https://example.com/', title: 'Example' }],
    });
  });

  it('reconnects to the stored browser after a restart and charges the gap it stayed open', async () => {
    const run = fakeRun();
    const first = session(run);
    const { pageId } = await first.service.navigate({ url: 'https://example.com/' });
    const restarted = session(run, { store: first.store });
    restarted.clock.now = first.clock.now + IDLE_MS + 60_000;
    const tab = await restarted.service.navigate({ url: 'https://example.com/again' });
    // The restarted session continues in the tab the last call used, instead of opening another.
    expect(tab.pageId).toBe(pageId);
    expect(run.driver.connect).toHaveBeenCalledWith(expect.anything(), RUN_ID);
    expect(run.driver.launch).toHaveBeenCalledTimes(1);
    expect(tab).not.toHaveProperty('reconnected');
    expect(restarted.quota).toHaveBeenLastCalledWith(60 + IDLE_MS / 1000);
    expect(await restarted.service.listPages()).toHaveLength(1);
  });

  it('launches a fresh browser and says the sign-ins are gone when the stored one closed', async () => {
    const run = fakeRun();
    const store = memoryStore();
    store.data.set('browser-session', { id: 'stale', paidUntil: 0 });
    run.driver.connect.mockRejectedValueOnce(new Error('session not found'));
    const { service } = session(run, { store });
    const tab = await service.navigate({ url: 'https://example.com/' });
    expect(tab).toMatchObject({ reconnected: false, reason: expect.stringContaining('sign-ins are gone') });
    expect(run.driver.launch).toHaveBeenCalledTimes(1);
    expect((await service.navigate({ url: 'https://example.com/' })).reconnected).toBeUndefined();
  });

  it('refuses the service zone before launching, and closes a tab a click took there', async () => {
    const { service, run } = session(fakeRun({ clickTo: 'https://po.example.org/admin' }));
    await expect(service.navigate({ url: 'https://po.example.org/' })).rejects.toThrow(/own zone/);
    expect(run.driver.launch).not.toHaveBeenCalled();
    await service.navigate({ url: 'https://example.com/' });
    await expect(service.click({ target: { text: 'Admin' } })).rejects.toThrow(/own zone/);
    expect(await service.listPages()).toEqual([expect.objectContaining({ url: 'https://example.com/' })]);
  });

  it.each(['about:blank', 'chrome-error://chromewebdata/'])(
    'lists and reads an existing %s tab, then navigates it again',
    async (url) => {
      const { service, run } = session();
      const { pageId } = await service.navigate({ url: 'https://example.com/' });
      vi.spyOn(run.browsers[0]!.pageList[0]!, 'url').mockReturnValue(url);
      expect(await service.snapshot({ pageId })).toMatchObject({ pageId, url, text: 'Hello' });
      expect(await service.listPages()).toEqual([expect.objectContaining({ pageId, url })]);
      expect(await service.snapshot({ pageId })).toMatchObject({ pageId, url, text: 'Hello' });
      vi.restoreAllMocks();
      expect(await service.navigate({ pageId, url: 'https://example.com/again' })).toMatchObject({
        pageId,
        url: 'https://example.com/again',
      });
      await expect(service.navigate({ url })).rejects.toThrow(/https: or http:/);
      await expect(service.navigate({ url: 'https://po.example.org/' })).rejects.toThrow(/own zone/);
    },
  );

  it('reconnects to an existing internal error tab without closing it', async () => {
    const run = fakeRun();
    const first = session(run);
    const { pageId } = await first.service.navigate({ url: 'https://example.com/' });
    const url = vi.spyOn(run.browsers[0]!.pageList[0]!, 'url').mockReturnValue('chrome-error://chromewebdata/');
    try {
      const restarted = session(run, { store: first.store });
      expect(await restarted.service.listPages()).toEqual([
        expect.objectContaining({ pageId, url: 'chrome-error://chromewebdata/' }),
      ]);
      expect(await restarted.service.snapshot({ pageId })).toMatchObject({ pageId });
    } finally {
      url.mockRestore();
    }
  });

  it('reports the page a click navigated to when the click loses its page context', async () => {
    const destroyed = new Error('Execution context was destroyed, most likely because of a navigation.');
    const { service, run } = session(
      fakeRun({ clickTo: 'https://example.com/next', click: () => Promise.reject(destroyed) }),
    );
    const { pageId } = await service.navigate({ url: 'https://example.com/' });
    expect(await service.click({ target: { text: 'Next' } })).toMatchObject({
      pageId,
      url: 'https://example.com/next',
    });
    expect(await service.snapshot({})).toMatchObject({ pageId, url: 'https://example.com/next' });
    // The title is read while the next document is still loading.
    vi.spyOn(run.browsers[0]!.pageList[0]!, 'title').mockRejectedValueOnce(destroyed);
    expect(await service.click({ target: { text: 'Next' } })).toMatchObject({ pageId, title: '' });
    const other = session(fakeRun({ click: () => Promise.reject(new Error('Node is detached')) }));
    await other.service.navigate({ url: 'https://example.com/' });
    await expect(other.service.click({ target: { text: 'Next' } })).rejects.toThrow('Node is detached');
  });

  it('uses the blank tab a launched browser starts with instead of opening a second', async () => {
    const run = fakeRun();
    const launch = run.driver.launch.getMockImplementation()!;
    run.driver.launch.mockImplementation(async (...args) => {
      const browser = await launch(...args);
      await browser.newPage();
      return browser;
    });
    const { service } = session(run);
    const { pageId } = await service.navigate({ url: 'https://example.com/' });
    expect(await service.listPages()).toEqual([expect.objectContaining({ pageId, url: 'https://example.com/' })]);
  });

  it('keeps the serial queue and tab usable after a timed-out click', async () => {
    const { service } = session(fakeRun({ click: () => new Promise(() => {}) }), { timeoutMs: 30 });
    const { status: _status, ...tab } = await service.navigate({ url: 'https://example.com/' });
    await expect(service.click({ target: { text: 'Learn more' } })).rejects.toThrow(/did not finish/);
    expect(await service.listPages()).toEqual([expect.objectContaining(tab)]);
    expect(await service.snapshot({ pageId: tab.pageId })).toMatchObject(tab);
    expect(await service.navigate({ url: 'https://example.com/again' })).toMatchObject({ pageId: tab.pageId });
  });

  it('refuses to fill a password field', async () => {
    const { service } = session(fakeRun({ passwordField: true }));
    await service.navigate({ url: 'https://example.com/login' });
    await expect(service.fill({ target: { selector: '#password' }, value: 'hunter2' })).rejects.toThrow(/handoff/);
  });

  it('refuses without launching when the allowance or the org browser limit is used up', async () => {
    const spent = session(fakeRun(), { used: 3600 });
    await expect(spent.service.navigate({ url: 'https://example.com/' })).rejects.toThrow(/allowance is used up/);
    expect(spent.run.driver.launch).not.toHaveBeenCalled();
    const full = session(fakeRun(), { slotOk: false });
    await expect(full.service.navigate({ url: 'https://example.com/' })).rejects.toThrow(/2 of 2 browsers/);
    expect(full.run.driver.launch).not.toHaveBeenCalled();
  });

  it('hands a tab to a person and reports when they are done, never exposing the Browser Run id', async () => {
    const { service, run } = session();
    const { pageId } = await service.navigate({ url: 'https://example.com/login' });
    const started = await service.handoff({ instructions: 'Please sign in', timeoutMs: 5 * 60_000 });
    expect(started).toMatchObject({ handoffId: 'handoff-1', liveViewUrl: `https://live.browser.run/${pageId}` });
    expect(run.sent).toContainEqual({
      method: 'Cloudflare.handoff',
      params: { targetId: pageId, instructions: 'Please sign in', timeout: 300_000 },
    });
    expect(await service.handoffStatus({ handoffId: 'handoff-1' })).toEqual({ state: 'pending' });
    run.completeHandoff({ handoffId: 'handoff-1', success: true });
    const done = await service.handoffStatus({ handoffId: 'handoff-1' });
    expect(done).toMatchObject({ state: 'done', tab: { pageId } });
    expect(JSON.stringify([started, done, await service.listPages()])).not.toContain(RUN_ID);
  });

  it('observes tabs without launching, charging, or extending idle, and sees explicit or idle close', async () => {
    const { service, run, quota, slot, store, clock } = session();
    expect(await service.peekPages()).toBeUndefined();
    expect(run.driver.launch).not.toHaveBeenCalled();
    const { status: _status, ...tab } = await service.navigate({ url: 'https://example.com/' });
    const stored = store.data.get('browser-session');
    const charges = quota.mock.calls.length;
    const slots = slot.mock.calls.length;
    expect(await service.peekPages()).toEqual([{ ...tab, current: true }]);
    expect(quota).toHaveBeenCalledTimes(charges);
    expect(slot).toHaveBeenCalledTimes(slots);
    expect(store.data.get('browser-session')).toEqual(stored);
    // A restarted session object holds no connection: the tabs the last call recorded stand in, without
    // connecting, until the paid window ends.
    const connected = vi.spyOn(run.browsers[0]!, 'connected', 'get').mockReturnValue(false);
    expect(await service.peekPages()).toEqual([{ ...tab, current: true }]);
    clock.now += IDLE_MS;
    expect(await service.peekPages()).toBeUndefined();
    clock.now -= IDLE_MS;
    expect(run.driver.connect).not.toHaveBeenCalled();
    connected.mockRestore();
    await service.close();
    expect(await service.peekPages()).toBeUndefined();
    expect(run.driver.launch).toHaveBeenCalledTimes(1);
  });

  it('closes at the paid idle deadline even if observation kept the driver connected', async () => {
    const { service, run, clock, quota, slot } = session();
    await service.navigate({ url: 'https://example.com/' });
    clock.now += IDLE_MS;
    expect(await service.peekPages()).toBeUndefined();
    expect(run.browsers[0]!.close).toHaveBeenCalledOnce();
    expect(slot).toHaveBeenLastCalledWith(false);
    expect(quota).toHaveBeenCalledTimes(2);
    expect(await service.peekPages()).toBeUndefined();
    expect(run.driver.launch).toHaveBeenCalledTimes(1);
  });

  it('bounds a stuck activity read without poisoning the serial queue', async () => {
    const { service, run } = session(fakeRun(), { timeoutMs: 30 });
    const { pageId } = await service.navigate({ url: 'https://example.com/' });
    const title = vi.spyOn(run.browsers[0]!.pageList[0]!, 'title').mockImplementation(() => new Promise(() => {}));
    await expect(service.peekPages()).rejects.toThrow(/activity read timed out/);
    title.mockRestore();
    expect(await service.snapshot({ pageId })).toMatchObject({ pageId });
  });

  it('gives a watcher frames of an open tab without launching, charging or outliving the paid window', async () => {
    const { service, run, clock, quota, slot } = session();
    expect(await service.peekFrame('target-1')).toBeUndefined();
    expect(run.driver.launch).not.toHaveBeenCalled();
    const { pageId } = await service.navigate({ url: 'https://example.com/' });
    const charges = quota.mock.calls.length;
    const slots = slot.mock.calls.length;
    const first = await service.peekFrame(pageId);
    expect(first).toEqual({ seq: clock.now, src: 'data:image/jpeg;base64,iVBORw0KGgo=' });
    // The frame the watcher holds is still current: no image is sent again.
    expect(await service.peekFrame(pageId, first!.seq)).toEqual({ seq: first!.seq });
    vi.spyOn(run.browsers[0]!.pageList[0]!, 'screenshot').mockResolvedValue('changed');
    const second = await service.peekFrame(pageId, first!.seq);
    expect(second).toEqual({ seq: first!.seq + 1, src: 'data:image/jpeg;base64,changed' });
    expect(await service.peekFrame('target-missing')).toBeUndefined();
    // After the session object let go, watching reconnects to the same browser.
    await service.detach();
    expect(await service.peekFrame(pageId, second!.seq)).toEqual({ seq: second!.seq });
    expect(run.driver.connect).toHaveBeenCalledOnce();
    expect(quota).toHaveBeenCalledTimes(charges);
    expect(slot).toHaveBeenCalledTimes(slots);
    clock.now += IDLE_MS;
    expect(await service.peekFrame(pageId)).toBeUndefined();
    expect(run.driver.launch).toHaveBeenCalledOnce();
  });

  it('closes the browser, forgets it, and frees the org slot', async () => {
    const { service, run, store, slot } = session();
    await service.navigate({ url: 'https://example.com/' });
    await service.close();
    expect(run.browsers[0]!.close).toHaveBeenCalled();
    expect(store.data.has('browser-session')).toBe(false);
    expect(slot).toHaveBeenLastCalledWith(false);
  });

  it('detaches without closing, reconnects to the same tabs, and keeps a pending handoff connected', async () => {
    const { service, run, store } = session();
    const { pageId } = await service.navigate({ url: 'https://example.com/' });
    await service.detach();
    expect(run.browsers[0]!.disconnect).toHaveBeenCalledOnce();
    expect(run.browsers[0]!.close).not.toHaveBeenCalled();
    expect(store.data.has('browser-session')).toBe(true);
    expect(await service.snapshot({})).toMatchObject({ pageId, url: 'https://example.com/' });
    expect(run.driver.connect).toHaveBeenCalledOnce();
    expect(run.driver.launch).toHaveBeenCalledOnce();
    await service.handoff({ instructions: 'Sign in' });
    await service.detach();
    expect(run.browsers[0]!.disconnect).toHaveBeenCalledOnce();
  });

  it('reconnects to re-guard tabs when a popup cannot be guarded, but ignores one that already closed', async () => {
    const { service, run } = session();
    const launch = run.driver.launch.getMockImplementation()!;
    let created: ((target?: { page(): Promise<SessionPage | null> }) => void) | undefined;
    run.driver.launch.mockImplementationOnce(async (...args) => {
      const browser = await launch(...args);
      browser.on = (event, handler) => {
        if (event === 'targetcreated') created = handler;
      };
      return browser;
    });
    await service.navigate({ url: 'https://example.com/' });
    const popup = (message: string) => created!({ page: async () => Promise.reject(new Error(message)) });
    popup('Protocol error: Target closed.');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(run.browsers[0]!.disconnect).not.toHaveBeenCalled();
    popup('guard failed');
    await vi.waitFor(() => expect(run.browsers[0]!.disconnect).toHaveBeenCalledOnce());
    await service.snapshot({});
    expect(run.driver.connect).toHaveBeenCalledOnce();
  });
});

describe('targetSelector', () => {
  it('maps targets to puppeteer selectors with quoted arguments', () => {
    expect(targetSelector({ selector: '#go' })).toBe('#go');
    expect(targetSelector({ text: 'Sign "in"' })).toBe('::-p-text("Sign \\"in\\"")');
    expect(targetSelector({ role: 'button', name: 'Save' })).toBe('::-p-aria([name="Save"][role="button"])');
    expect(targetSelector({ role: 'link' })).toBe('::-p-aria([role="link"])');
  });
});
