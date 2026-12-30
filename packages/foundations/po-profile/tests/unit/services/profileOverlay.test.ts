import { parseProfileBinding } from '@agimon-ai/po-config/profiles';
import { afterEach, expect, it, vi } from 'vitest';

import {
  createProfileEnrichmentHookRegistry,
  type ProfileEnrichmentView,
} from '../../../src/services/profileEnrichment';
import { createSessionProfileRuntime } from '../../../src/services/profileRuntime';

const browser = { profileName: 'test', allowedOrigins: ['https://example.org'] };
const binding = parseProfileBinding({
  provider: 'mail',
  organizationId: 'o',
  mailboxId: 'm',
  credentialRef: 'r',
  secrets: {},
});
const reference = { credentialId: 'credential', field: 'password', allowedOrigins: browser.allowedOrigins };
const patch = { browser, secrets: { PASS: reference } };
function setup(readBinding: () => typeof binding | undefined = () => undefined) {
  const registry = createProfileEnrichmentHookRegistry();
  const view: ProfileEnrichmentView = {
    snapshot: () => registry.snapshot().map((h) => ({ ...h, scope: 'session' })),
    revision: () => String(registry.revision()),
    subscribe: registry.subscribe,
    dispose: vi.fn(),
  };
  const runLog = vi.fn();
  const runtime = createSessionProfileRuntime({
    profileName: 'a',
    readBinding,
    runLog,
    enrichment: { view, sessionId: 's', workspaceId: 'w', hookTimeoutMs: 30, totalTimeoutMs: 50, retryMs: 100 },
  });
  return { runtime, register: registry.register, runLog };
}
afterEach(() => {
  vi.useRealTimers();
});

it('coalesces mixed callers, exposes only frozen identity, and never republishes the base', async () => {
  const { runtime, register } = setup(() => binding);
  const factory = vi.fn(async () => ({ resolveSecret: vi.fn(), dispose: vi.fn() }));
  const listener = vi.fn();
  runtime.subscribe(listener);
  const ready = Promise.withResolvers<void>();
  const work = Promise.withResolvers<{ browser: typeof browser }>();
  const enrich = vi.fn((context: unknown) => {
    expect(Object.isFrozen(context)).toBe(true);
    ready.resolve();
    return work.promise;
  });
  register({ id: 'test', enrich });
  await runtime.attachProvider('mail', factory);
  const base = runtime.readSelection();
  expect(enrich).not.toHaveBeenCalled();
  const cancel = new AbortController();
  const one = runtime.ensureEnriched({ signal: cancel.signal });
  const others = Promise.all(Array.from({ length: 9 }, () => runtime.ensureEnriched({ reason: 'browser-launch' })));
  await ready.promise;
  expect(enrich.mock.calls[0]?.[0]).toEqual({
    profileName: 'a',
    workspaceId: 'w',
    sessionId: 's',
    integration: { provider: 'mail', organizationId: 'o', mailboxId: 'm', credentialRef: 'r' },
    baseGeneration: 1,
    reason: 'before-agent-start',
  });
  cancel.abort();
  await expect(one).rejects.toThrow();
  work.resolve({ browser });
  await others;
  const effective = runtime.readApplied()!;
  expect(effective.browser).toBe(effective.integration?.browser);
  expect(effective.browser?.profileName).toBe('test');
  expect(effective.signal).toBe(base.signal);
  expect(effective.generation).toBe(base.generation);
  expect(base.integration?.browser).toBeUndefined();
  await runtime.ensureEnriched();
  expect(runtime.readSelection()).toBe(effective);
  expect(enrich).toHaveBeenCalledTimes(1);
  expect(factory).toHaveBeenCalledTimes(1);
  expect(listener).toHaveBeenCalledTimes(1);
  await runtime.dispose();
});

it('isolates synchronous failures, async rejection and timeouts, retries only after cooldown, and ignores late results', async () => {
  vi.useFakeTimers();
  const { runtime, register, runLog } = setup();
  const sentinel = 'DO_NOT_LOG_credential';
  const slow = Promise.withResolvers<{ browser: typeof browser }>();
  const first = vi.fn(() => slow.promise);
  register({ id: 'a', enrich: first });
  register({
    id: 'b',
    enrich() {
      throw new Error(sentinel);
    },
  });
  register({
    id: 'c',
    enrich: async () => {
      throw new Error(sentinel);
    },
  });
  register({ id: 'd', enrich: () => ({ browser, extensions: { a: [1, true] } }) });
  register({ id: 'e', enrich: () => ({ browser: { ...browser, profileName: 'later' } }) });
  const load = runtime.ensureEnriched();
  await vi.advanceTimersByTimeAsync(31);
  await load;
  const snapshot = runtime.readSelection();
  expect(snapshot.extensions).toEqual({ d: { a: [1, true] } });
  expect(snapshot.browser?.profileName).toBe('test');
  expect(runLog).toHaveBeenCalledTimes(3);
  expect(JSON.stringify([runLog.mock.calls, snapshot])).not.toContain(sentinel);
  slow.resolve({ browser: { ...browser, profileName: 'earlier' } });
  await runtime.ensureEnriched();
  expect(first).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(101);
  await runtime.ensureEnriched();
  expect(first).toHaveBeenCalledTimes(2);
  expect(runtime.readSelection().browser?.profileName).toBe('earlier');
  expect(snapshot.browserSignal?.aborted).toBe(true);
  await runtime.dispose();
});

it('cancels shared work when all callers leave, without clearing a newer flight', async () => {
  const { runtime, register } = setup();
  const started = Promise.withResolvers<AbortSignal>();
  const late = Promise.withResolvers<undefined>();
  const enrich = vi.fn((_context: unknown, signal: AbortSignal) => {
    started.resolve(signal);
    return late.promise;
  });
  register({ id: 'cancel', enrich });
  const caller = new AbortController();
  const load = runtime.ensureEnriched({ signal: caller.signal });
  const signal = await started.promise;
  caller.abort();
  await expect(load).rejects.toThrow();
  expect(signal.aborted).toBe(true);
  const next = runtime.ensureEnriched();
  late.resolve(undefined);
  await next;
  await runtime.ensureEnriched();
  expect(enrich).toHaveBeenCalledTimes(2);
  await runtime.dispose();
});

it.each(['switch', 'reload', 'dispose', 'invalidate', 'remove', 'detach', 'drift'])(
  'fences a late result after %s',
  async (change) => {
    let selected = binding;
    const { runtime, register } = setup(() => selected);
    const detach = await runtime.attachProvider('mail', async () => ({ resolveSecret: vi.fn(), dispose: vi.fn() }));
    const pending = Promise.withResolvers<{ browser: typeof browser }>();
    const started = Promise.withResolvers<void>();
    const handle = register({
      id: 'test',
      enrich() {
        started.resolve();
        return pending.promise;
      },
    });
    const work = runtime.ensureEnriched();
    await started.promise;
    if (change === 'switch') {
      await runtime.select('b');
      await runtime.select('a');
    }
    if (change === 'reload') await runtime.select('a', { force: true });
    if (change === 'dispose') await runtime.dispose();
    if (change === 'invalidate') handle.invalidate();
    if (change === 'remove') handle.dispose();
    if (change === 'detach') await detach();
    if (change === 'drift') selected = { ...binding, credentialRef: 'other' };
    pending.resolve({ browser });
    await work;
    expect(runtime.readSelection().browser).toBeUndefined();
    await runtime.dispose();
  },
);

it.each(['remove', 'replace', 'identity'])(
  'authorizes the selected connection and fences in-flight aliases on %s',
  async (change) => {
    let selected = binding;
    const { runtime, register } = setup(() => selected);
    const started = Promise.withResolvers<AbortSignal>();
    const secret = Promise.withResolvers<string>();
    const authorize = vi.fn(async () => {});
    const remove = register({ id: 'mail', provider: 'mail', enrich: () => patch });
    await runtime.attachProvider('mail', async () => ({
      authorizeEnrichedSecrets: authorize,
      dispose: vi.fn(),
      resolveSecret: async (_ref, signal) => {
        started.resolve(signal);
        return secret.promise;
      },
    }));
    await runtime.ensureEnriched();
    expect(authorize).toHaveBeenCalledTimes(1);
    const base = runtime.readSelection();
    const read = runtime.resolveSecret('PASS', { origin: 'https://example.org' });
    const signal = await started.promise;
    if (change === 'identity') selected = { ...binding, mailboxId: 'other' };
    else {
      remove.dispose();
      expect(signal.aborted).toBe(true);
      expect(base.signal.aborted).toBe(false);
      if (change === 'replace') {
        register({ id: 'mail', provider: 'mail', enrich: () => patch });
        await runtime.ensureEnriched();
      }
    }
    secret.resolve('not delivered');
    await expect(read).rejects.toThrow('invalidated');
    await runtime.dispose();
  },
);

it('preserves base secrets and falls back atomically past denied bundles', async () => {
  const { runtime, register } = setup(() => binding);
  register({ id: 'first', provider: 'mail', enrich: () => patch });
  register({ id: 'second', enrich: () => ({ browser: { ...browser, profileName: 'safe' } }) });
  await runtime.attachProvider('mail', async () => ({
    authorizeEnrichedSecrets: async () => {
      throw new Error('denied');
    },
    resolveSecret: vi.fn(),
    dispose: vi.fn(),
  }));
  await runtime.ensureEnriched();
  expect(runtime.readSelection().browser?.profileName).toBe('safe');
  expect(runtime.readSelection().integration?.secrets).toEqual({});
  await runtime.ready();
  await runtime.dispose();
});
