import { runInNewContext } from 'node:vm';

import { describe, expect, it, vi } from 'vitest';

import { isolatedContent, mediaDataUri } from '../src/components/richActivity/isolatedContent';
import { followTerminal, terminalInput } from '../src/components/richActivity/terminalFollow';

describe('rich content boundary', () => {
  it('keeps story scripts inside an opaque child and file scripts disabled', () => {
    const story = isolatedContent('<script>fetch("https://evil.test")</script>', true, '"title');
    expect(story).toContain('sandbox="allow-scripts"');
    expect(story).not.toContain('allow-same-origin');
    expect(story).toContain("connect-src 'none'");
    expect(story).toContain('title="&quot;title"');
    expect(isolatedContent('<h1>File</h1>', false, 'file')).toContain("script-src 'none'");
  });
  it('adds the inspect relay only when requested, keeping both CSP headers and the sandbox', () => {
    const nonce = 'a'.repeat(64);
    const plain = isolatedContent('<h1>Story</h1>', true, 'Story');
    expect(plain).not.toContain('ReactNativeWebView');
    expect(plain).not.toContain('__poInspect');
    expect(plain).not.toContain('po-author-html:');
    const inspected = isolatedContent('<h1>Story</h1>', true, 'Story', { inspect: { nonce } });
    const policies = inspected.match(/http-equiv=(?:&quot;|")Content-Security-Policy/gu) ?? [];
    expect(policies).toHaveLength(2);
    expect(inspected).toContain("connect-src 'none'");
    expect(inspected).toContain('sandbox="allow-scripts"');
    expect(inspected).not.toContain('allow-same-origin');
    expect(inspected).toContain(`const nonce = "${nonce}"`);
    expect(inspected).toContain('event.source !== child.contentWindow');
    // The bridge lands inside the child, right after the child's own CSP and before caller bytes.
    const srcdoc = /srcdoc="([^"]*)"/u.exec(inspected)![1]!;
    expect(srcdoc.indexOf('Content-Security-Policy')).toBeLessThan(srcdoc.indexOf('po-author-html:'));
    expect(srcdoc.indexOf('po-author-html:')).toBeLessThan(srcdoc.indexOf('&lt;h1&gt;Story'));
    expect(srcdoc).not.toContain(nonce);
    expect(isolatedContent('<h1>File</h1>', false, 'file', { inspect: { nonce } })).not.toContain('__poInspect');
    expect(() => isolatedContent('x', true, 'x', { inspect: { nonce: '"</script>' } })).toThrow('nonce');
  });

  it('relays only inspection replies to a request in flight across the native bridge', () => {
    const nonce = 'b'.repeat(64);
    const html = isolatedContent('<h1>Story</h1>', true, 'Story', { inspect: { nonce } });
    const source = /<\/iframe><script>([\s\S]*)<\/script><\/body>/u.exec(html)![1]!;
    const childWindow = { postMessage: vi.fn() };
    const posted: string[] = [];
    let listener: (event: { source: unknown; data: unknown }) => void = () => undefined;
    const window: Record<string, unknown> = {
      ReactNativeWebView: { postMessage: (value: string) => posted.push(value) },
    };
    runInNewContext(source, {
      window,
      document: { querySelector: () => ({ contentWindow: childWindow }) },
      addEventListener: (_type: string, handler: typeof listener) => {
        listener = handler;
      },
    });
    const send = (data: unknown) => listener({ source: childWindow, data });
    const reply = { type: 'po-author-html:inspected', id: 7 };
    send({ type: 'po-author-html:view', scrollX: 0, scrollY: 1, width: 1, height: 1 });
    send(reply);
    expect(posted).toHaveLength(0);
    (window.__poInspect as (message: unknown) => void)({ type: 'po-author-html:inspect', id: 7 });
    expect(childWindow.postMessage).toHaveBeenCalledOnce();
    send(reply);
    send(reply);
    expect(posted).toEqual([JSON.stringify({ nonce, payload: JSON.stringify(reply) })]);
  });
  it('rejects remote media and malformed bytes', () => {
    expect(mediaDataUri('image/png', 'YQ==')).toBe('data:image/png;base64,YQ==');
    expect(() => mediaDataUri('text/html', 'YQ==')).toThrow();
    expect(() => mediaDataUri('image/png', 'https://evil.test')).toThrow();
  });
  it('allows only bounded session input', () => {
    expect(terminalInput(JSON.stringify({ type: 'input', session: 'a', text: '\u001b[A' }), 'a')).toBe('\u001b[A');
    expect(terminalInput(JSON.stringify({ type: 'input', session: 'b', text: 'x' }), 'a')).toBeUndefined();
    expect(terminalInput(JSON.stringify({ type: 'input', session: 'a', text: 'x', url: '/api' }), 'a')).toBeUndefined();
    expect(terminalInput('{', 'a')).toBeUndefined();
  });
  it('ignores an in-flight reply after disposal', async () => {
    let resolve!: (reply: {
      chunk: string;
      offset: number;
      reset: boolean;
      exists: boolean;
      hasMore: boolean;
      ended: boolean;
    }) => void;
    const read = vi.fn(
      () =>
        new Promise<Parameters<typeof resolve>[0]>((settle) => {
          resolve = settle;
        }),
    );
    const sink = { reset: vi.fn(), write: vi.fn().mockResolvedValue(undefined) };
    const report = vi.fn();
    const stop = followTerminal({ key: 'test', read, write: vi.fn() }, sink, report);
    stop();
    resolve({ chunk: 'YQ==', offset: 1, reset: true, exists: true, hasMore: false, ended: true });
    await Promise.resolve();
    expect(sink.write).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();
    expect(read.mock.calls).toHaveLength(1);
  });
  it('fails closed on malformed base64', async () => {
    const read = vi
      .fn()
      .mockResolvedValue({ chunk: '@@@@', offset: 3, reset: true, exists: true, hasMore: false, ended: true });
    const sink = { reset: vi.fn(), write: vi.fn().mockResolvedValue(undefined) };
    const report = vi.fn();
    const stop = followTerminal({ key: 'test', read, write: vi.fn() }, sink, report);
    await Promise.resolve();
    expect(report).toHaveBeenCalledWith(expect.any(Error));
    expect(sink.write).not.toHaveBeenCalled();
    stop();
  });
  it('drains ended output, resets generation even when offset regrows, and passes raw split bytes', async () => {
    vi.useFakeTimers();
    const read = vi
      .fn()
      .mockResolvedValueOnce({
        chunk: '4g==',
        offset: 1,
        reset: false,
        generation: 'a',
        exists: true,
        hasMore: true,
        ended: true,
      })
      .mockResolvedValueOnce({
        chunk: 'gqw=',
        offset: 3,
        reset: false,
        generation: 'a',
        exists: true,
        hasMore: true,
        ended: true,
      })
      .mockResolvedValueOnce({
        chunk: 'YQ==',
        offset: 100,
        reset: false,
        generation: 'b',
        exists: true,
        hasMore: false,
        ended: true,
      });
    const sink = { reset: vi.fn(), write: vi.fn().mockResolvedValue(undefined) };
    const report = vi.fn();
    const stop = followTerminal({ key: 'test', read, write: vi.fn() }, sink, report);
    await vi.runAllTimersAsync();
    expect(sink.reset).toHaveBeenCalledTimes(2);
    expect(sink.write.mock.calls.map(([chunk]) => chunk)).toEqual(['4g==', 'gqw=', 'YQ==']);
    expect(read).toHaveBeenCalledTimes(3);
    expect(report).not.toHaveBeenCalled();
    stop();
    vi.useRealTimers();
  });
});
