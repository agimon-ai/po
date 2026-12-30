import { bindSessionApiWorkspace } from '@agimon-ai/po-core/web';
import { beforeEach as beforeEachApiRoutes } from 'vitest';
beforeEachApiRoutes(() => bindSessionApiWorkspace(() => 'test-workspace'));
import { browserTransport } from '@agimon-ai/po-web-security/browser';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RUNNER_LOG_STREAM_EVENT, RUNNER_SCREEN_EVENT } from '../../src/constants/webRunnerLog';
import { fetchRunnerLog, followRunnerLog } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/logApi';
import {
  decodeChunk,
  sendRunnerInput,
  watchRunnerScreen,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/screenApi';

vi.mock('@agimon-ai/po-web-security/browser', () => ({ browserTransport: { fetch: vi.fn() } }));

const fetch = vi.mocked(browserTransport.fetch);

type Listener = (event: { data?: string }) => void;

class FakeEventSource {
  static instances: FakeEventSource[] = [];

  readonly listeners = new Map<string, Listener>();
  readonly close = vi.fn();

  constructor(readonly url: string | URL) {
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: EventListener): void {
    this.listeners.set(type, listener as unknown as Listener);
  }

  emit(type: string, data?: string): void {
    this.listeners.get(type)?.({ data });
  }
}

beforeEach(() => {
  fetch.mockReset();
  FakeEventSource.instances.length = 0;
  vi.stubGlobal('EventSource', FakeEventSource);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('runner log HTTP API', () => {
  it('returns a valid log slice and forwards the abort signal', async () => {
    const controller = new AbortController();
    const slice = { text: 'done', exists: true, running: false };
    fetch.mockResolvedValue(Response.json(slice));

    await expect(fetchRunnerLog('session/a', 'run one', { grep: 'done' }, controller.signal)).resolves.toEqual({
      slice,
    });
    expect(fetch).toHaveBeenCalledWith(
      '/api/workspaces/test-workspace/sessions/session%2Fa/plugins/runner/runners/run%20one/log?grep=done',
      { method: 'GET', signal: controller.signal },
    );
  });

  it('leaves an unasked-for parameter out rather than sending an empty one', async () => {
    fetch.mockResolvedValue(Response.json({ text: '' }));

    await fetchRunnerLog('s', 'r', { grep: '', ignoreCase: false });

    expect(fetch).toHaveBeenCalledWith('/api/workspaces/test-workspace/sessions/s/plugins/runner/runners/r/log', {
      method: 'GET',
    });
  });

  it('uses a structured hub error when one is returned', async () => {
    fetch.mockResolvedValue(Response.json({ error: 'not found' }, { status: 404 }));

    await expect(fetchRunnerLog('s', 'r')).resolves.toEqual({ error: 'not found', kind: 'missing' });
  });

  it('falls back to the response status for invalid and unreadable bodies', async () => {
    fetch.mockResolvedValueOnce(Response.json({ text: 42 }));
    await expect(fetchRunnerLog('s', 'r')).resolves.toEqual({ error: 'The hub answered 200.', kind: 'error' });

    fetch.mockResolvedValueOnce(Response.json({ error: 42 }, { status: 503 }));
    await expect(fetchRunnerLog('s', 'r')).resolves.toEqual({ error: 'The hub answered 503.', kind: 'error' });

    fetch.mockResolvedValueOnce(new Response('not json', { status: 502 }));
    await expect(fetchRunnerLog('s', 'r')).resolves.toEqual({ error: 'The hub answered 502.', kind: 'error' });
  });

  it('distinguishes replaced requests from an unreachable hub', async () => {
    // The client reports every unanswered call the same way, so the caller's
    // own signal is what says whether it was this caller that abandoned it.
    const controller = new AbortController();
    controller.abort();
    fetch.mockRejectedValueOnce(new DOMException('replaced', 'AbortError'));
    await expect(fetchRunnerLog('s', 'r', {}, controller.signal)).resolves.toEqual({ error: '', kind: 'offline' });

    fetch.mockRejectedValueOnce(new Error('offline'));
    await expect(fetchRunnerLog('s', 'r')).resolves.toEqual({
      error: 'The cockpit hub is unreachable.',
      kind: 'offline',
    });
  });
});

describe('runner log stream', () => {
  it('ignores malformed frames, resumes from delivered offsets, and stands down after the end event', () => {
    const onEvent = vi.fn();
    followRunnerLog('s', 'r', 4, { onEvent });
    const source = FakeEventSource.instances[0]!;

    source.emit(RUNNER_LOG_STREAM_EVENT, '{');
    source.emit(RUNNER_LOG_STREAM_EVENT, JSON.stringify(null));
    source.emit(RUNNER_LOG_STREAM_EVENT, JSON.stringify({ lines: 'wrong' }));
    source.emit(RUNNER_LOG_STREAM_EVENT, JSON.stringify({ lines: ['done'], offset: 9, ended: true }));
    source.emit('error');

    expect(onEvent).toHaveBeenCalledWith({ lines: ['done'], offset: 9, ended: true });
    expect(onEvent).toHaveBeenCalledOnce();
    expect(fetch).not.toHaveBeenCalled();
    expect(source.close).toHaveBeenCalledTimes(2);
  });

  it('resumes a replacement generation from the last accepted cursor', async () => {
    vi.useFakeTimers();
    const onEvent = vi.fn();
    const follow = followRunnerLog('s', 'r', 40, { onEvent }, 'old');
    const source = FakeEventSource.instances[0]!;
    expect(String(source.url)).toContain('generation=old');
    source.emit(RUNNER_LOG_STREAM_EVENT, JSON.stringify({ lines: ['new'], offset: 4, reset: true, generation: 'new' }));
    source.emit('error');
    await vi.runOnlyPendingTimersAsync();
    expect(String(FakeEventSource.instances[1]!.url)).toContain('from=4&generation=new');
    expect(onEvent).toHaveBeenCalledWith({ lines: ['new'], offset: 4, reset: true, generation: 'new' });
    follow.close();
  });
  it('falls back from the newest stream offset, drains chunks, and stops at the end', async () => {
    vi.useFakeTimers();
    const onEvent = vi.fn();
    fetch.mockResolvedValueOnce(Response.json({ chunk: 'dGljay0yCg==', offset: 14, hasMore: false, ended: false }));
    fetch.mockResolvedValueOnce(Response.json({ chunk: '4g==', offset: 15, hasMore: true, ended: false }));
    fetch.mockResolvedValueOnce(Response.json({ chunk: 'nJM=', offset: 17, hasMore: false, ended: true }));
    followRunnerLog('s', 'r', 2, { onEvent });

    FakeEventSource.instances[0]!.emit(RUNNER_LOG_STREAM_EVENT, JSON.stringify({ lines: ['x'], offset: 7 }));
    for (let attempt = 0; attempt < 6; attempt += 1) {
      FakeEventSource.instances.at(-1)!.emit('error');
      if (attempt < 5) await vi.runOnlyPendingTimersAsync();
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(onEvent).toHaveBeenCalledWith({ lines: ['tick-2'], offset: 14, ended: false });
    expect(String(FakeEventSource.instances[1]!.url)).toContain('from=7');
    expect(fetch.mock.calls[0]![0]).toContain('/log/read?from=7');
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.runAllTimersAsync();
    expect(fetch.mock.calls[1]![0]).toContain('from=14');
    expect(fetch.mock.calls[2]![0]).toContain('from=15');
    expect(onEvent).toHaveBeenLastCalledWith({ lines: ['✓'], offset: 17, ended: true });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(FakeEventSource.instances).toHaveLength(6);
  });

  it('reads through the client at once when the stream never opens', async () => {
    vi.useFakeTimers();
    fetch.mockResolvedValueOnce(Response.json({ chunk: 'dGljay0xCg==', offset: 7, hasMore: false, ended: true }));
    const onEvent = vi.fn();
    followRunnerLog('s', 'r', 0, { onEvent });
    FakeEventSource.instances[0]!.emit('error');
    await vi.advanceTimersByTimeAsync(0);
    expect(FakeEventSource.instances).toHaveLength(1);
    expect(fetch.mock.calls[0]![0]).toContain('/log/read?from=0');
    expect(onEvent).toHaveBeenCalledWith({ lines: ['tick-1'], offset: 7, ended: true });
  });

  it('keeps the starting offset when an event omits one and cancels a scheduled reconnect', () => {
    vi.useFakeTimers();
    const onEvent = vi.fn();
    const follow = followRunnerLog('s', 'r', 6, { onEvent });
    const source = FakeEventSource.instances[0]!;
    source.emit(RUNNER_LOG_STREAM_EVENT, JSON.stringify({ lines: ['still running'] }));
    source.emit('error');

    follow.close();
    vi.runAllTimers();

    expect(onEvent).toHaveBeenCalledWith({ lines: ['still running'] });
    expect(FakeEventSource.instances).toHaveLength(1);
    expect(String(source.url)).toContain('from=6');
    expect(source.close).toHaveBeenCalledTimes(2);
  });
  it('polls when EventSource cannot open, retries read failures, and aborts on close', async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'EventSource',
      class {
        constructor() {
          throw new Error('unavailable');
        }
      },
    );
    fetch.mockRejectedValueOnce(new Error('offline'));
    fetch.mockResolvedValueOnce(Response.json({ chunk: 'cGFydA==', offset: 4, ended: false }));
    fetch.mockResolvedValueOnce(Response.json({ chunk: 'bmV3Cg==', offset: 4, reset: true, ended: false }));
    const onEvent = vi.fn();
    const follow = followRunnerLog('s', 'r', 0, { onEvent });
    await vi.advanceTimersByTimeAsync(4_000);
    expect(fetch.mock.calls[1]![0]).toContain('from=0');
    expect(onEvent).toHaveBeenLastCalledWith({ lines: ['new'], offset: 4, reset: true, ended: false });
    follow.close();
    expect(fetch.mock.calls[0]![1]?.signal?.aborted).toBe(true);
    await vi.runAllTimersAsync();
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('ignores a polling response delivered after close', async () => {
    vi.stubGlobal(
      'EventSource',
      class {
        constructor() {
          throw new Error('unavailable');
        }
      },
    );
    let resolve!: (response: Response) => void;
    fetch.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      }),
    );
    const onEvent = vi.fn();
    const follow = followRunnerLog('s', 'r', 0, { onEvent });
    follow.close();
    resolve(Response.json({ chunk: 'eAo=', offset: 2, ended: true }));
    await new Promise((done) => setTimeout(done, 0));
    expect(onEvent).not.toHaveBeenCalled();
  });
});

describe('runner screen API', () => {
  it('decodes base64 terminal bytes and reports accepted, rejected, and failed input', async () => {
    expect([...decodeChunk('AEF6')]).toEqual([0, 65, 122]);
    fetch.mockResolvedValueOnce(new Response(null, { status: 204 }));

    await expect(sendRunnerInput('session/a', 'run one', 'x')).resolves.toBe(true);
    expect(fetch).toHaveBeenCalledWith(
      '/api/workspaces/test-workspace/sessions/session%2Fa/plugins/runner/runners/run%20one/screen/input',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'x' }),
      },
    );

    fetch.mockResolvedValueOnce(new Response(null, { status: 409 }));
    await expect(sendRunnerInput('s', 'r', 'x')).resolves.toBe(false);

    fetch.mockRejectedValueOnce(new Error('offline'));
    await expect(sendRunnerInput('s', 'r', 'x')).resolves.toBe(false);
  });

  it('ignores malformed frames and closes after an end event', () => {
    const onEvent = vi.fn();
    const onLost = vi.fn();
    watchRunnerScreen('s', 'r', 3, { onEvent, onLost });
    const source = FakeEventSource.instances[0]!;

    source.emit(RUNNER_SCREEN_EVENT, '{');
    source.emit(RUNNER_SCREEN_EVENT, JSON.stringify([]));
    source.emit(RUNNER_SCREEN_EVENT, JSON.stringify({ chunk: 4 }));
    source.emit(RUNNER_SCREEN_EVENT, JSON.stringify({ chunk: 'QQ==', offset: 8, ended: true }));
    source.emit('error');

    expect(onEvent).toHaveBeenCalledWith({ chunk: 'QQ==', offset: 8, ended: true });
    expect(onEvent).toHaveBeenCalledOnce();
    expect(onLost).not.toHaveBeenCalled();
    expect(source.close).toHaveBeenCalledTimes(2);
  });

  it('retries from the newest offset, reports loss, and supports explicit close', async () => {
    vi.useFakeTimers();
    const onLost = vi.fn();
    const watch = watchRunnerScreen('s', 'r', 1, { onEvent: vi.fn(), onLost });
    FakeEventSource.instances[0]!.emit(
      RUNNER_SCREEN_EVENT,
      JSON.stringify({ chunk: 'eA==', offset: 5, generation: 'pane' }),
    );

    for (let attempt = 0; attempt < 6; attempt += 1) {
      FakeEventSource.instances.at(-1)!.emit('error');
      await vi.runOnlyPendingTimersAsync();
    }

    expect(String(FakeEventSource.instances[1]!.url)).toContain('from=5&generation=pane');
    expect(onLost).toHaveBeenCalledOnce();
    watch.close();
    expect(FakeEventSource.instances.at(-1)!.close).toHaveBeenCalled();
  });
});
