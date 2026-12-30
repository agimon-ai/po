import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { downloadHandler } from '../../src/extension/tools/handlers/download.js';
import { clickHandler } from '../../src/extension/tools/handlers/input.js';

vi.mock('../../src/extension/tools/handlers/input.js', () => ({ clickHandler: vi.fn() }));

type DebuggerListener = (source: chrome.debugger.Debuggee, eventName: string, params?: Record<string, unknown>) => void;

const CLICKED = { content: [{ type: 'text' as const, text: 'Click performed successfully' }] };

let originalChrome: typeof globalThis.chrome | undefined;
let listeners: Set<DebuggerListener>;
let attach: ReturnType<typeof vi.fn>;
let detach: ReturnType<typeof vi.fn>;
let sendCommand: ReturnType<typeof vi.fn>;
let nextTab = 400;

function emit(tabId: number, eventName: string, params: Record<string, unknown>): void {
  for (const listener of listeners) listener({ tabId }, eventName, params);
}

function begin(tabId: number, guid: string, suggestedFilename: string): void {
  emit(tabId, 'Page.downloadWillBegin', { guid, suggestedFilename, url: 'https://files.example/blob?sig=secret' });
}

function progress(tabId: number, guid: string, state: string, receivedBytes: number, totalBytes = receivedBytes): void {
  emit(tabId, 'Page.downloadProgress', { guid, state, receivedBytes, totalBytes });
}

function parse(result: { content: Array<{ type: string; text?: string }> }): Record<string, unknown> {
  return JSON.parse(result.content[0]?.text ?? '{}') as Record<string, unknown>;
}

function behaviors(): unknown[] {
  return sendCommand.mock.calls
    .filter((call) => call[1] === 'Page.setDownloadBehavior')
    .map((call) => call[2] as Record<string, unknown>);
}

describe('downloadHandler', () => {
  beforeEach(() => {
    originalChrome = globalThis.chrome;
    listeners = new Set();
    attach = vi.fn(async () => {});
    detach = vi.fn(async () => {});
    sendCommand = vi.fn(async () => ({}));
    vi.mocked(clickHandler).mockReset();
    (globalThis as typeof globalThis & { chrome: typeof globalThis.chrome }).chrome = {
      debugger: {
        attach,
        detach,
        sendCommand,
        onEvent: {
          addListener: vi.fn((listener: DebuggerListener) => listeners.add(listener)),
          removeListener: vi.fn((listener: DebuggerListener) => listeners.delete(listener)),
        },
      },
    } as unknown as typeof globalThis.chrome;
    nextTab += 1;
  });

  afterEach(() => {
    vi.useRealTimers();
    if (originalChrome) {
      (globalThis as typeof globalThis & { chrome: typeof globalThis.chrome }).chrome = originalChrome;
    } else {
      delete (globalThis as Partial<typeof globalThis> & { chrome?: typeof globalThis.chrome }).chrome;
    }
  });

  it('refuses to run without a tab', async () => {
    const result = await downloadHandler({ downloadPath: '/tmp/d' }, {} as never, undefined);

    expect(result.isError).toBe(true);
    expect(attach).not.toHaveBeenCalled();
  });

  it('refuses a missing or relative download path before touching the browser', async () => {
    const missing = await downloadHandler({ uid: 'e1' }, {} as never, nextTab);
    const relative = await downloadHandler({ uid: 'e1', downloadPath: 'downloads' }, {} as never, nextTab);

    expect(missing.isError).toBe(true);
    expect(relative.isError).toBe(true);
    expect(attach).not.toHaveBeenCalled();
    expect(clickHandler).not.toHaveBeenCalled();
  });

  it('names downloads into the given folder, clicks, and reports the completed download', async () => {
    const tabId = nextTab;
    vi.mocked(clickHandler).mockImplementation(async () => {
      begin(tabId, 'guid-1', 'example-report.csv');
      progress(tabId, 'guid-1', 'inProgress', 10, 42);
      progress(tabId, 'guid-1', 'completed', 42);
      return CLICKED;
    });

    const result = await downloadHandler({ uid: 'e290', downloadPath: '/tmp/session/d1' }, {} as never, tabId);

    expect(result.isError).toBeFalsy();
    expect(parse(result)).toEqual({
      guid: 'guid-1',
      suggestedFilename: 'example-report.csv',
      receivedBytes: 42,
      totalBytes: 42,
    });
    expect(behaviors()).toEqual([
      { behavior: 'allowAndName', downloadPath: '/tmp/session/d1' },
      { behavior: 'default' },
    ]);
    expect(clickHandler).toHaveBeenCalledWith(expect.objectContaining({ uid: 'e290' }), {}, tabId);
    expect(listeners.size).toBe(0);
    expect(detach).toHaveBeenCalledOnce();
  });

  it('waits for a download that finishes after the click returns', async () => {
    const tabId = nextTab;
    vi.mocked(clickHandler).mockImplementation(async () => {
      setTimeout(() => {
        begin(tabId, 'late', 'late.csv');
        progress(tabId, 'late', 'completed', 5);
      }, 20);
      return CLICKED;
    });

    const result = await downloadHandler({ uid: 'e1', downloadPath: '/tmp/d' }, {} as never, tabId);

    expect(parse(result)).toMatchObject({ guid: 'late', receivedBytes: 5 });
  });

  it('ignores events from other tabs and downloads beyond the first', async () => {
    const tabId = nextTab;
    vi.mocked(clickHandler).mockImplementation(async () => {
      begin(tabId + 1, 'other-tab', 'other.csv');
      progress(tabId + 1, 'other-tab', 'completed', 1);
      begin(tabId, 'first', 'first.csv');
      begin(tabId, 'second', 'second.csv');
      progress(tabId, 'second', 'canceled', 0);
      progress(tabId, 'first', 'completed', 7);
      return CLICKED;
    });

    const result = await downloadHandler({ uid: 'e1', downloadPath: '/tmp/d' }, {} as never, tabId);

    expect(parse(result)).toMatchObject({ guid: 'first', suggestedFilename: 'first.csv', receivedBytes: 7 });
  });

  it('returns the click failure and restores the default download behavior', async () => {
    const tabId = nextTab;
    vi.mocked(clickHandler).mockResolvedValue({
      content: [{ type: 'text', text: 'Element not found' }],
      isError: true,
    });

    const result = await downloadHandler({ uid: 'missing', downloadPath: '/tmp/d' }, {} as never, tabId);

    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({ text: 'Element not found' });
    expect(behaviors().at(-1)).toEqual({ behavior: 'default' });
    expect(listeners.size).toBe(0);
    expect(detach).toHaveBeenCalledOnce();
  });

  it('reports a timeout when no download completes', async () => {
    vi.useFakeTimers();
    const tabId = nextTab;
    vi.mocked(clickHandler).mockResolvedValue(CLICKED);

    const pending = downloadHandler({ uid: 'e1', downloadPath: '/tmp/d', timeoutMs: 5_000 }, {} as never, tabId);
    await vi.advanceTimersByTimeAsync(5_000);
    const result = await pending;

    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({ text: expect.stringContaining('Timed out waiting for the download') });
    expect(listeners.size).toBe(0);
    expect(behaviors().at(-1)).toEqual({ behavior: 'default' });
  });

  it('reports a canceled download', async () => {
    const tabId = nextTab;
    vi.mocked(clickHandler).mockImplementation(async () => {
      begin(tabId, 'g', 'x.csv');
      progress(tabId, 'g', 'canceled', 0);
      return CLICKED;
    });

    const result = await downloadHandler({ uid: 'e1', downloadPath: '/tmp/d' }, {} as never, tabId);

    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({ text: expect.stringContaining('canceled') });
  });

  it('stops a download that grows past the size limit', async () => {
    const tabId = nextTab;
    vi.mocked(clickHandler).mockImplementation(async () => {
      begin(tabId, 'big', 'big.csv');
      progress(tabId, 'big', 'inProgress', 2_048, 1_000_000);
      return CLICKED;
    });

    const result = await downloadHandler({ uid: 'e1', downloadPath: '/tmp/d', maxBytes: 1_024 }, {} as never, tabId);

    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({ text: expect.stringContaining('size limit') });
  });

  it('still restores the browser when resetting the behavior fails', async () => {
    const tabId = nextTab;
    sendCommand.mockImplementation(async (_target: unknown, method: string, params?: { behavior?: string }) => {
      if (method === 'Page.setDownloadBehavior' && params?.behavior === 'default') throw new Error('detached');
      return {};
    });
    vi.mocked(clickHandler).mockImplementation(async () => {
      begin(tabId, 'g', 'x.csv');
      progress(tabId, 'g', 'completed', 3);
      return CLICKED;
    });

    const result = await downloadHandler({ uid: 'e1', downloadPath: '/tmp/d' }, {} as never, tabId);

    expect(result.isError).toBeFalsy();
    expect(detach).toHaveBeenCalledOnce();
  });
});
