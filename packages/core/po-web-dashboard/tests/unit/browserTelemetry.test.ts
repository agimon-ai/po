import { afterEach, describe, expect, it, vi } from 'vitest';
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.resetModules();
});

describe('browser performance telemetry', () => {
  it('sends a fixed batch only through the sealed HTTP transport', async () => {
    vi.useFakeTimers();
    const { sealedHttpSession } = await import('../../src/web/lib/sealedSession');
    const fetch = vi.spyOn(sealedHttpSession, 'fetch').mockResolvedValue(new Response(null, { status: 204 }));
    const { recordBrowserPerformance } = await import('../../src/web/lib/browserTelemetry');

    recordBrowserPerformance({ name: 'web.browser.ready', duration_ms: 14 });
    expect(fetch).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);

    expect(fetch).toHaveBeenCalledWith('/api/telemetry/browser', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ v: 1, events: [{ name: 'web.browser.ready', duration_ms: 14 }] }),
    });
  });

  it('carries named performance attributes for the route to filter', async () => {
    vi.useFakeTimers();
    const { sealedHttpSession } = await import('../../src/web/lib/sealedSession');
    const fetch = vi.spyOn(sealedHttpSession, 'fetch').mockResolvedValue(new Response(null, { status: 204 }));
    const { recordBrowserPerformance } = await import('../../src/web/lib/browserTelemetry');
    const attributes = { session_id: 's1', phase: 'older', outcome: 'error' };

    recordBrowserPerformance({ name: 'web.browser.transcript_page', duration_ms: 12.4, attributes });
    await vi.advanceTimersByTimeAsync(1000);

    expect(JSON.parse(fetch.mock.calls[0]?.[1]?.body as string).events).toEqual([
      { name: 'web.browser.transcript_page', duration_ms: 12, attributes },
    ]);
  });
  it('bounds queued events and reports aggregate drops rather than exporting each discarded item', async () => {
    vi.useFakeTimers();
    const { sealedHttpSession } = await import('../../src/web/lib/sealedSession');
    const fetch = vi.spyOn(sealedHttpSession, 'fetch').mockResolvedValue(new Response(null, { status: 204 }));
    const { recordBrowserPerformance } = await import('../../src/web/lib/browserTelemetry');

    for (let event = 0; event < 40; event += 1) {
      recordBrowserPerformance({ name: 'web.browser.reconnect', count: 1 });
    }
    await vi.advanceTimersByTimeAsync(1000);

    const body = fetch.mock.calls[0]?.[1]?.body;
    expect(typeof body).toBe('string');
    const batch = JSON.parse(body as string) as { events: Array<{ name: string; count?: number }> };
    expect(batch.events).toHaveLength(10);
    expect(batch.events[0]).toEqual({ name: 'web.browser.telemetry_drop', count: 8 });
  });

  it('sends nothing once disabled, including events queued before the switch', async () => {
    vi.useFakeTimers();
    const { sealedHttpSession } = await import('../../src/web/lib/sealedSession');
    const fetch = vi.spyOn(sealedHttpSession, 'fetch').mockResolvedValue(new Response(null, { status: 204 }));
    const { disableBrowserTelemetry, recordBrowserError, recordBrowserPerformance } =
      await import('../../src/web/lib/browserTelemetry');

    recordBrowserPerformance({ name: 'web.browser.ready' });
    disableBrowserTelemetry();
    recordBrowserPerformance({ name: 'web.browser.protocol_ready', duration_ms: 3 });
    recordBrowserError('window_error', new Error('after the switch'));
    await vi.advanceTimersByTimeAsync(60_000);

    expect(fetch).not.toHaveBeenCalled();
  });

  it('drops permanent client failures instead of retrying forever', async () => {
    vi.useFakeTimers();
    const { sealedHttpSession } = await import('../../src/web/lib/sealedSession');
    const fetch = vi.spyOn(sealedHttpSession, 'fetch').mockResolvedValue(new Response(null, { status: 404 }));
    const { recordBrowserPerformance } = await import('../../src/web/lib/browserTelemetry');

    recordBrowserPerformance({ name: 'web.browser.ready' });
    await vi.advanceTimersByTimeAsync(60_000);

    expect(fetch).toHaveBeenCalledOnce();
  });

  it('retries rate limits and network failures, then resets after success', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const mark = vi.spyOn(performance, 'mark');
    const { sealedHttpSession } = await import('../../src/web/lib/sealedSession');
    const fetch = vi
      .spyOn(sealedHttpSession, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockRejectedValueOnce(new TypeError('network unavailable'))
      .mockResolvedValue(new Response(null, { status: 204 }));
    const { recordBrowserPerformance } = await import('../../src/web/lib/browserTelemetry');

    recordBrowserPerformance({ name: 'web.browser.ready' });
    await vi.advanceTimersByTimeAsync(2000);
    expect(fetch).toHaveBeenCalledTimes(2);

    recordBrowserPerformance({ name: 'web.browser.reconnect' });
    await vi.advanceTimersByTimeAsync(2000);
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(mark).toHaveBeenCalledWith('po.telemetry.fetch_failed', {
      detail: { errorName: 'TypeError', retryDelayMs: 1000 },
    });
    performance.clearMarks('po.telemetry.fetch_failed');
  });

  it('uses capped exponential backoff for retryable responses', async () => {
    vi.useFakeTimers();
    const { sealedHttpSession } = await import('../../src/web/lib/sealedSession');
    const fetch = vi.spyOn(sealedHttpSession, 'fetch').mockResolvedValue(new Response(null, { status: 503 }));
    const { recordBrowserPerformance } = await import('../../src/web/lib/browserTelemetry');

    recordBrowserPerformance({ name: 'web.browser.ready' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1999);
    expect(fetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetch).toHaveBeenCalledTimes(3);

    await vi.advanceTimersByTimeAsync(4000);
    await vi.advanceTimersByTimeAsync(8000);
    await vi.advanceTimersByTimeAsync(16_000);
    const callsBeforeCapWindow = fetch.mock.calls.length;
    await vi.advanceTimersByTimeAsync(29_999);
    expect(fetch).toHaveBeenCalledTimes(callsBeforeCapWindow);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetch).toHaveBeenCalledTimes(callsBeforeCapWindow + 1);
  });
});

describe('browser error telemetry', () => {
  it('reports where an uncaught error was thrown and its class, never its message or stack', async () => {
    vi.useFakeTimers();
    const { sealedHttpSession } = await import('../../src/web/lib/sealedSession');
    const fetch = vi.spyOn(sealedHttpSession, 'fetch').mockResolvedValue(new Response(null, { status: 204 }));
    const { installBrowserErrorReporting } = await import('../../src/web/lib/browserTelemetry');
    const target = new EventTarget();
    const stop = installBrowserErrorReporting({ target, sessionId: () => 'session-7' });

    const thrown = new TypeError('theme.fg is not a function');
    thrown.stack = `TypeError: theme.fg is not a function\n${'  at frame\n'.repeat(200)}`;
    const event = new Event('error') as Event & { error: unknown };
    event.error = thrown;
    target.dispatchEvent(event);
    await vi.advanceTimersByTimeAsync(1000);

    const body = fetch.mock.calls[0]?.[1]?.body;
    const batch = JSON.parse(body as string) as { events: Array<Record<string, unknown>> };
    expect(batch.events[0]).toEqual({
      name: 'web.browser.error',
      source: 'window_error',
      error_name: 'TypeError',
      session_id: 'session-7',
    });
    expect(body).not.toContain('theme.fg');
    stop();
  });

  it('reports an unhandled rejection of a non-error value by kind, without its content', async () => {
    vi.useFakeTimers();
    const { sealedHttpSession } = await import('../../src/web/lib/sealedSession');
    const fetch = vi.spyOn(sealedHttpSession, 'fetch').mockResolvedValue(new Response(null, { status: 204 }));
    const { installBrowserErrorReporting } = await import('../../src/web/lib/browserTelemetry');
    const target = new EventTarget();
    const stop = installBrowserErrorReporting({ target });

    const event = new Event('unhandledrejection') as Event & { reason: unknown };
    event.reason = { code: 'socket_closed' };
    target.dispatchEvent(event);
    await vi.advanceTimersByTimeAsync(1000);

    const batch = JSON.parse(fetch.mock.calls[0]?.[1]?.body as string) as { events: Array<Record<string, unknown>> };
    expect(batch.events[0]).toEqual({
      name: 'web.browser.error',
      source: 'unhandled_rejection',
      error_name: 'ObjectError',
    });
    stop();
  });

  it('stops reporting once uninstalled, so a torn-down page cannot keep posting', async () => {
    vi.useFakeTimers();
    const { sealedHttpSession } = await import('../../src/web/lib/sealedSession');
    const fetch = vi.spyOn(sealedHttpSession, 'fetch').mockResolvedValue(new Response(null, { status: 204 }));
    const { installBrowserErrorReporting } = await import('../../src/web/lib/browserTelemetry');
    const target = new EventTarget();
    installBrowserErrorReporting({ target })();

    const event = new Event('error') as Event & { error: unknown };
    event.error = new Error('after teardown');
    target.dispatchEvent(event);
    await vi.advanceTimersByTimeAsync(1000);

    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('browser UI trace telemetry', () => {
  it('sends store and render rollups under browser event names, marking storms as warnings', async () => {
    vi.useFakeTimers();
    const { sealedHttpSession } = await import('../../src/web/lib/sealedSession');
    const fetch = vi.spyOn(sealedHttpSession, 'fetch').mockResolvedValue(new Response(null, { status: 204 }));
    const { recordBrowserUiTrace } = await import('../../src/web/lib/browserTelemetry');

    recordBrowserUiTrace([
      { event: 'ui.renders', level: 'warn', attributes: { component_name: 'Timeline', renders: 400 } },
      { event: 'ui.store_updates', level: 'info', attributes: { store_name: 'session', updates: 3 } },
    ]);
    await vi.advanceTimersByTimeAsync(1000);

    expect(JSON.parse(fetch.mock.calls[0]?.[1]?.body as string)).toEqual({
      v: 1,
      events: [
        { name: 'web.browser.ui_renders', level: 'warn', attributes: { component_name: 'Timeline', renders: 400 } },
        { name: 'web.browser.ui_store_updates', attributes: { store_name: 'session', updates: 3 } },
      ],
    });
  });
});
