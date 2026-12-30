import { describe, expect, it } from 'vitest';

import { createQuickJsIsolate } from '../../src/builders/isolate/quickjs';

describe('Node QuickJS remote isolate', () => {
  it('recognizes rethrown host errors but not lookalikes', async () => {
    const original = new TypeError('same');
    const isolate = createQuickJsIsolate();
    const seen: unknown[] = [];
    for (const source of ['await fail()', 'try {await fail()} catch {throw new TypeError("same")}']) {
      await isolate.run({
        source,
        globals: {
          fail() {
            throw original;
          },
        },
        signal: new AbortController().signal,
        deadlineMs: 5000,
        onUncaught(origin, error) {
          seen.push(origin, error);
        },
      });
    }
    expect(seen).toEqual(['host', original, 'script', undefined]);
  });
  it('runs bounded JSON-only scripts and returns JSON values', async () => {
    const isolate = createQuickJsIsolate();
    expect(isolate.liveObjects).toBe(false);
    const result = await isolate.run({
      source: 'const doubled = await math.double(21); return { doubled };',
      globals: { math: { double: (n: unknown) => Number(n) * 2 } },
      deadlineMs: 5_000,
      signal: new AbortController().signal,
    });
    expect(result).toEqual({ ok: true, value: { doubled: 42 } });
  });

  it('refuses non-JSON live object globals', async () => {
    const isolate = createQuickJsIsolate();
    class LiveHandle {
      read() {
        return 'secret';
      }
    }
    const result = await isolate.run({
      source: 'return 1;',
      globals: { handle: new LiveHandle() },
      deadlineMs: 5_000,
      signal: new AbortController().signal,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.name).toBe('TypeError');
      expect(result.error.message).toContain('live objects are not available');
    }
  });

  it('rejects static and dynamic import()', async () => {
    const isolate = createQuickJsIsolate();
    const staticResult = await isolate.run({
      source: "import fs from 'node:fs'; return fs;",
      globals: {},
      deadlineMs: 5_000,
      signal: new AbortController().signal,
    });
    expect(staticResult.ok).toBe(false);
    if (!staticResult.ok) expect(staticResult.error.kind).toBe('compile');

    const dynamicResult = await isolate.run({
      source: "return await import('node:fs');",
      globals: {},
      deadlineMs: 5_000,
      signal: new AbortController().signal,
    });
    expect(dynamicResult.ok).toBe(false);
    if (!dynamicResult.ok) expect(dynamicResult.error.message).toContain('import()');
  });

  it('enforces real QuickJS memory limits and recovers cleanly on the next run', async () => {
    const isolate = createQuickJsIsolate();
    const oom = await isolate.run({
      source: 'const chunks = []; while (true) chunks.push("x".repeat(64 * 1024));',
      globals: {},
      deadlineMs: 5_000,
      memoryLimitBytes: 2 * 1024 * 1024,
      signal: new AbortController().signal,
    });
    expect(oom.ok).toBe(false);

    const healthy = await isolate.run({
      source: 'return "ok";',
      globals: {},
      deadlineMs: 5_000,
      signal: new AbortController().signal,
    });
    expect(healthy).toEqual({ ok: true, value: 'ok' });
  });

  it('enforces wall-clock deadline on runaway loops without poisoning subsequent runs', async () => {
    const isolate = createQuickJsIsolate();
    const timedOut = await isolate.run({
      source: 'while (true) {}',
      globals: {},
      deadlineMs: 80,
      signal: new AbortController().signal,
    });
    expect(timedOut.ok).toBe(false);
    if (!timedOut.ok) expect(timedOut.error.kind).toBe('timeout');

    const next = await isolate.run({
      source: 'return 123;',
      globals: {},
      deadlineMs: 5_000,
      signal: new AbortController().signal,
    });
    expect(next).toEqual({ ok: true, value: 123 });
  });

  it('enforces AbortSignal cancellation', async () => {
    const isolate = createQuickJsIsolate();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 40);
    try {
      const aborted = await isolate.run({
        source: 'await wait.forever(); return "never";',
        globals: {
          wait: {
            forever: () => new Promise(() => undefined),
          },
        },
        deadlineMs: 5_000,
        signal: controller.signal,
      });
      expect(aborted.ok).toBe(false);
      if (!aborted.ok) expect(aborted.error.kind).toBe('aborted');
    } finally {
      clearTimeout(timer);
    }
  });

  it('enforces the total host-call budget per script', async () => {
    const isolate = createQuickJsIsolate();
    let calls = 0;
    const result = await isolate.run({
      source: 'for (let i = 0; i < 70; i++) await counter.inc(); return "done";',
      globals: {
        counter: {
          inc: () => {
            calls += 1;
            return calls;
          },
        },
      },
      deadlineMs: 5_000,
      signal: new AbortController().signal,
    });
    expect(result.ok).toBe(false);
    expect(calls).toBe(64);
    if (!result.ok) expect(result.error.message).toContain('Host call limit reached');
  });

  it('handles undefined return, pre-aborted signal, guestSources, host errors with metadata, and JSON limits', async () => {
    const isolate = createQuickJsIsolate();

    // Undefined return
    expect(
      await isolate.run({
        source: 'const x = 1;',
        globals: {},
        deadlineMs: 5_000,
        signal: new AbortController().signal,
      }),
    ).toEqual({ ok: true, value: undefined });

    // Pre-aborted signal
    const aborted = new AbortController();
    aborted.abort();
    const preAborted = await isolate.run({
      source: 'return 1;',
      globals: {},
      deadlineMs: 5_000,
      signal: aborted.signal,
    });
    expect(preAborted.ok).toBe(false);
    if (!preAborted.ok) expect(preAborted.error.kind).toBe('aborted');

    // guestSources wrapping + host error metadata propagation
    const errWithMeta = Object.assign(new Error('boom'), { code: 'E_TEST', details: { step: 2 } });
    const withMeta = await isolate.run({
      source: 'try { await api.fail(); } catch (e) { return { msg: e.message, code: e.code, step: e.details.step }; }',
      globals: {
        api: {
          fail: () => {
            throw errWithMeta;
          },
        },
      },
      guestSources: {
        api: '(raw) => ({ fail: () => raw.fail() })',
      },
      deadlineMs: 5_000,
      signal: new AbortController().signal,
    });
    expect(withMeta).toEqual({ ok: true, value: { msg: 'boom', code: 'E_TEST', step: 2 } });

    // Non-JSON host return value (bigint)
    const badReturn = await isolate.run({
      source: 'return await api.big();',
      globals: { api: { big: () => 42n } },
      deadlineMs: 5_000,
      signal: new AbortController().signal,
    });
    expect(badReturn.ok).toBe(false);

    // Oversized JSON result (> 1 MiB)
    const oversized = await isolate.run({
      source: 'return "a".repeat(1024 * 1024 + 64);',
      globals: {},
      deadlineMs: 5_000,
      signal: new AbortController().signal,
    });
    expect(oversized.ok).toBe(false);
    if (!oversized.ok) expect(oversized.error.message).toContain('1 MiB');

    // Invalid syntax (non-import)
    const syntax = await isolate.run({
      source: 'const x: number = 1;',
      globals: {},
      deadlineMs: 5_000,
      signal: new AbortController().signal,
    });
    expect(syntax.ok).toBe(false);
    if (!syntax.ok) {
      expect(syntax.error.kind).toBe('compile');
      expect(syntax.error.message).toContain('plain JavaScript');
    }
  });
});
