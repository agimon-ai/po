import { afterEach, describe, expect, it, vi } from 'vitest';

import { connectMcpAppFrame, type McpAppFrameOptions } from '../../src/lib/mcpAppFrame';
import { supportsMcpAppSandbox } from '../../src/lib/mcpAppSandbox';

vi.mock('@modelcontextprotocol/ext-apps/app-bridge', () => ({
  AppBridge: class {
    connect = vi.fn(async () => {});
    close = vi.fn(async () => {});
    setHostContext = vi.fn();
  },
  PostMessageTransport: class {},
}));

function fixture(readOnly = false) {
  const port = {
    onmessage: null as null | ((event: { data: unknown }) => void),
    start: vi.fn(),
    close: vi.fn(),
    postMessage: vi.fn(),
  };
  const other = { close: vi.fn() };
  vi.stubGlobal(
    'MessageChannel',
    class {
      port1 = port;
      port2 = other;
    },
  );
  const frame = {
    contentWindow: { postMessage: vi.fn() },
    srcdoc: '',
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };
  const options: McpAppFrameOptions = {
    data: {
      html: '<p>App</p>',
      protocol: 'openai',
      resourceMeta: {},
      args: {},
      result: { content: [] },
      tool: { name: 'test', description: '', inputSchema: { type: 'object' }, _meta: {} },
      readOnly,
    },
    toolCallId: 'call',
    savedState: null,
    hostOrigin: 'https://po.example',
    theme: 'light',
    locale: 'en',
    device: 'desktop',
    request: vi.fn(async () => ({ structuredContent: { answer: 42 } })),
    openLink: vi.fn(async () => ({})),
    resize: vi.fn(),
    ready: vi.fn(),
    fail: vi.fn(),
    close: vi.fn(),
    saveState: vi.fn(),
  };
  const host = connectMcpAppFrame(frame as unknown as HTMLIFrameElement, options);
  const send = async (method: string, input: unknown = {}) => {
    port.onmessage!({ data: { type: 'legacy', data: { channel: 'po.openai', id: 1, method, input } } });
    await new Promise<void>((resolve) => setImmediate(resolve));
  };
  return { frame, options, host, port, other, send };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('browser App host', () => {
  it('relays the document and callbacks, preserves tool output, and disposes', async () => {
    const { frame, options, host, port, other, send } = fixture();
    const load = frame.addEventListener.mock.calls[0]![1] as () => void;
    load();
    expect(frame.contentWindow.postMessage).toHaveBeenCalledWith(expect.objectContaining({ protocol: 'openai' }), '*', [
      other,
    ]);
    host.setTheme('dark');
    await send('initialized');
    expect(options.ready).toHaveBeenCalledOnce();
    await send('height', { height: 5000 });
    expect(options.resize).toHaveBeenCalledWith(1200);
    await send('setState', { state: { saved: true } });
    expect(options.saveState).toHaveBeenCalledWith({ saved: true });
    await send('callTool', { name: 'test', arguments: {} });
    expect(options.request).toHaveBeenCalledWith('callTool', { name: 'test', arguments: {} });
    expect(port.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ globals: { toolOutput: { answer: 42 }, toolResponseMetadata: {} } }),
    );
    await send('followUp', { prompt: 'Continue' });
    expect(options.request).toHaveBeenCalledWith('followUp', { prompt: 'Continue' });
    await send('openLink', { url: 'https://example.com' });
    expect(options.openLink).toHaveBeenCalledWith('https://example.com');
    await send('close');
    expect(options.close).toHaveBeenCalledOnce();
    host.dispose();
    expect(frame.srcdoc).toBe('');
    expect(port.close).toHaveBeenCalledOnce();
  });

  it('refuses read-only interactions and malformed legacy requests', async () => {
    const { send, options, port, host } = fixture(true);
    await send('callTool', { name: 'test' });
    await send('followUp', { prompt: 'No' });
    await send('unknown');
    await send('height', []);
    expect(options.request).not.toHaveBeenCalled();
    expect(port.postMessage.mock.calls.map(([value]) => value.error)).toEqual([
      'Enable interactions in the conversation before calling tools',
      'Enable interactions in the conversation before sending a follow-up',
      'Unsupported ChatGPT widget method',
      'Invalid App request',
    ]);
    host.dispose();
  });

  it('revokes navigation and closes the lease', async () => {
    const { port, frame, options, host } = fixture();
    port.onmessage!({ data: { type: 'revoked' } });
    expect(options.fail).toHaveBeenCalledWith('MCP App navigation was blocked; reopen it to continue');
    expect(options.request).toHaveBeenCalledWith('close', {});
    expect(frame.srcdoc).toBe('');
    host.dispose();
  });

  it('times out an uninitialized App', () => {
    vi.useFakeTimers();
    const { options, host } = fixture();
    vi.advanceTimersByTime(15000);
    expect(options.fail).toHaveBeenCalledWith('MCP App initialization timed out');
    host.dispose();
  });

  it('detects support only on the supplied frame or document', () => {
    expect(supportsMcpAppSandbox({ csp: '' } as unknown as HTMLIFrameElement)).toBe(true);
    expect(supportsMcpAppSandbox({ createElement: () => ({}) } as unknown as Document)).toBe(false);
  });
});
