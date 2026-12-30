import { connectMcpAppFrame, type McpAppFrameOptions } from '@agimon-ai/po-web-components/mcpAppHost';

export interface McpAppHostConfig {
  token: string;
  platform: 'ios' | 'android';
  data: McpAppFrameOptions['data'];
  toolCallId: string;
  savedState: unknown;
  hostOrigin: string;
  theme: 'light' | 'dark';
  locale: string;
}

declare global {
  interface Window {
    poMcpConfig?: McpAppHostConfig;
    ReactNativeWebView?: { postMessage(message: string): void };
    poMcpHost?: {
      reply(id: number, result: unknown, error?: string): void;
      setTheme(theme: 'light' | 'dark'): void;
      dispose(): void;
    };
  }
}

// Capture and erase all bootstrap material before any untrusted frame exists.
const config = window.poMcpConfig;
delete window.poMcpConfig;
document.currentScript?.remove();
if (!config) throw new Error('Missing MCP App host configuration');
const { token } = config;
let live = true;
let sequence = 0;
const pending = new Map<
  number,
  { resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }
>();
const send = (type: string, payload: Record<string, unknown> = {}): void => {
  if (live) window.ReactNativeWebView?.postMessage(JSON.stringify({ token, type, ...payload }));
};
let connection: ReturnType<typeof connectMcpAppFrame> | undefined;
function dispose(): void {
  live = false;
  connection?.dispose();
  for (const request of pending.values()) {
    clearTimeout(request.timer);
    request.reject(new Error('MCP App is closed'));
  }
  pending.clear();
}
function request(method: string, input: Record<string, unknown>): Promise<unknown> {
  if (!live || pending.size >= 16) return Promise.reject(new Error('MCP App request limit reached'));
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('MCP App request timed out'));
    }, 30_000);
    pending.set(id, { resolve, reject, timer });
    send('request', { id, method, input });
  });
}
window.poMcpHost = {
  reply(id, result, error) {
    const item = pending.get(id);
    if (!live || !item) return;
    pending.delete(id);
    clearTimeout(item.timer);
    if (error !== undefined) item.reject(new Error(error));
    else item.resolve(result);
  },
  setTheme(theme) {
    if (live && (theme === 'light' || theme === 'dark')) connection?.setTheme(theme);
  },
  dispose,
};
if (config.platform === 'android' && !('csp' in HTMLIFrameElement.prototype)) {
  send('unsupported');
  dispose();
} else {
  const frame = document.createElement('iframe');
  frame.setAttribute('sandbox', 'allow-scripts');
  frame.setAttribute(
    'allow',
    "camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'",
  );
  frame.setAttribute('title', 'MCP App');
  frame.style.cssText = 'border:0;width:100%;height:100%;display:block';
  document.body.append(frame);
  connection = connectMcpAppFrame(frame, {
    data: config.data,
    toolCallId: config.toolCallId,
    savedState: config.savedState,
    hostOrigin: config.hostOrigin,
    theme: config.theme,
    locale: config.locale,
    device: 'mobile',
    touch: true,
    request,
    openLink: async (url) => {
      await request('openLink', { url });
      return {};
    },
    resize: (height) => send('resize', { height }),
    ready: () => send('ready'),
    fail: (message) => {
      send(
        message.includes('navigation was blocked') ? 'revoked' : 'fail',
        message.includes('navigation was blocked') ? {} : { message: message.slice(0, 4096) },
      );
      dispose();
    },
    close: () => {
      send('closed');
      dispose();
    },
    saveState: () => {}, // The server owns persisted state; it is not duplicated in native storage.
  });
}
window.addEventListener('pagehide', dispose, { once: true });
