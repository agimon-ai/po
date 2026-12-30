import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  loadCloudHosts: vi.fn(),
  loadHost: vi.fn(),
  openBrowser: vi.fn(),
  alert: vi.fn(),
  visible: true,
  cursor: 0,
  slots: [] as unknown[],
  effects: [] as (() => void)[],
  cleanups: [] as (() => void)[],
}));
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useState: (initial: unknown) => {
    const index = mocks.cursor++;
    if (!(index in mocks.slots)) mocks.slots[index] = typeof initial === 'function' ? initial() : initial;
    return [
      mocks.slots[index],
      (value: unknown) => {
        mocks.slots[index] = typeof value === 'function' ? value(mocks.slots[index]) : value;
      },
    ];
  },
  useRef: (initial: unknown) => {
    const index = mocks.cursor++;
    if (!(index in mocks.slots)) mocks.slots[index] = { current: initial };
    return mocks.slots[index];
  },
  useEffect: (effect: () => (() => void) | undefined, deps: unknown[]) => {
    const index = mocks.cursor++;
    const old = mocks.slots[index] as unknown[] | undefined;
    if (!old || deps.some((value, key) => value !== old[key])) {
      mocks.effects.push(() => {
        mocks.cleanups[index]?.();
        mocks.cleanups[index] = effect() ?? (() => {});
      });
      mocks.slots[index] = deps;
    }
  },
}));
vi.mock('@agimon-ai/po-web-dashboard/core', () => ({
  configureOfflineOutboxStorage: async () => undefined,
  purgeOutboxForAuthority: async () => undefined,
  splitHostId: (id: string) => (id.startsWith('owner:') ? { hostId: 'owner', localId: id.slice(6) } : undefined),
  transportForHost: (host: string) => {
    expect(host).toBe('owner');
    return { invokeServerMethod: mocks.invoke };
  },
}));
vi.mock('react-native', () => ({ View: 'View', Platform: { OS: 'ios' }, Alert: { alert: mocks.alert } }));
vi.mock('react-native-webview', () => ({ WebView: 'WebView' }));
vi.mock('react-native-unistyles', () => ({ useUnistyles: () => ({ rt: { themeName: 'dark' } }) }));
vi.mock('expo-web-browser', () => ({ openBrowserAsync: mocks.openBrowser }));
vi.mock('../src/services/deviceTrust', () => ({ loadHost: mocks.loadHost }));
vi.mock('../src/services/cloudHosts', () => ({ loadCloudHosts: mocks.loadCloudHosts }));
vi.mock('../src/components/richActivity/createRichActivityRenderers', () => ({
  isolatedWebViewProps: { incognito: true },
  useVisible: () => mocks.visible,
}));
vi.mock('../src/components/richActivity/McpAppChrome', () => ({ McpAppChrome: 'Chrome' }));

import { McpAppView } from '../src/components/richActivity/McpAppView';

const opened = {
  leaseId: 'native-only-lease',
  state: null,
  html: '<p>App</p>',
  protocol: 'openai',
  resourceMeta: {},
  args: {},
  result: { content: [] },
  tool: { name: 'test', description: '', inputSchema: { type: 'object' }, _meta: {} },
  readOnly: true,
};
function render(sessionId = 'owner:session') {
  mocks.cursor = 0;
  const node = McpAppView({ sessionId, toolCallId: 'call' });
  const effects = mocks.effects.splice(0);
  effects.forEach((effect) => effect());
  return node as ReactElement<Record<string, unknown>>;
}
function find(node: ReactNode, name: string): ReactElement<Record<string, unknown>> | undefined {
  if (!isValidElement<Record<string, unknown>>(node)) return undefined;
  if (node.type === name) return node;
  return Children.toArray(node.props.children as ReactNode)
    .map((child) => find(child, name))
    .find(Boolean);
}
async function settle() {
  for (let i = 0; i < 12; i++) await Promise.resolve();
}
async function mount() {
  render();
  await settle();
  return render();
}
function bootstrap(web: ReactElement<Record<string, unknown>>) {
  const html = (web.props.source as { html: string }).html;
  return { html, config: JSON.parse(html.match(/window.poMcpConfig=(.*?);document.currentScript.remove/)![1]) };
}
function send(web: ReactElement<Record<string, unknown>>, value: unknown) {
  (web.props.onMessage as (event: unknown) => void)({ nativeEvent: { data: JSON.stringify(value) } });
}
beforeEach(() => {
  vi.useFakeTimers();
  mocks.cursor = 0;
  mocks.slots = [];
  mocks.effects = [];
  mocks.cleanups = [];
  mocks.visible = true;
  mocks.invoke
    .mockReset()
    .mockImplementation(async ({ method }) =>
      method === 'open' ? { ...opened } : method === 'activate' ? { readOnly: false } : {},
    );
  mocks.loadHost.mockReset().mockResolvedValue({ origin: 'https://owner.example.com' });
  mocks.loadCloudHosts.mockReset().mockResolvedValue([]);
  mocks.alert.mockReset();
  mocks.openBrowser.mockReset();
});
afterEach(() => {
  mocks.cleanups.forEach((cleanup) => cleanup?.());
  vi.useRealTimers();
});

describe('native MCP App view', () => {
  it('opens on the owning host, strips lease from HTML and closes on unmount', async () => {
    const node = await mount();
    const web = find(node, 'WebView')!;
    const { html, config } = bootstrap(web);
    expect(mocks.invoke).toHaveBeenCalledWith({
      mount: { scope: 'session', sessionId: 'owner:session' },
      service: 'mcp.apps',
      method: 'open',
      input: { toolCallId: 'call' },
    });
    expect(html).not.toContain(opened.leaseId);
    expect(config.data).not.toHaveProperty('token');
    expect(config.data).not.toHaveProperty('leaseId');
    expect(config.hostOrigin).toBe('https://owner.example.com');
    expect(config.token).toMatch(/^[0-9a-f]{64}$/);
    mocks.cleanups.forEach((cleanup) => cleanup?.());
    expect(mocks.invoke).toHaveBeenCalledWith(
      expect.objectContaining({ method: 'close', input: { leaseId: opened.leaseId } }),
    );
  });
  it('opens a private edge App on its exact cloud host without using a paired host', async () => {
    mocks.loadHost.mockResolvedValue(undefined);
    mocks.loadCloudHosts.mockResolvedValue([
      { kind: 'cloud', id: 'different', origin: 'https://other.example.com' },
      { kind: 'cloud', id: 'owner', origin: 'https://cloud.example.com', networkId: 'org' },
    ]);
    const web = find(await mount(), 'WebView')!;
    expect(bootstrap(web).config.hostOrigin).toBe('https://cloud.example.com');
    expect(mocks.invoke).toHaveBeenCalledWith(
      expect.objectContaining({ method: 'open', mount: { scope: 'session', sessionId: 'owner:session' } }),
    );
  });
  it('does not substitute a different saved cloud host for a missing owner', async () => {
    mocks.loadHost.mockResolvedValue(undefined);
    mocks.loadCloudHosts.mockResolvedValue([{ kind: 'cloud', id: 'different', origin: 'https://other.example.com' }]);
    const node = await mount();
    expect(node.props.status).toBe('failure');
    expect(mocks.invoke).not.toHaveBeenCalled();
  });
  it('closes when backgrounded and reopens with a fresh token', async () => {
    const first = bootstrap(find(await mount(), 'WebView')!).config.token;
    mocks.visible = false;
    render();
    expect(find(render(), 'WebView')).toBeUndefined();
    expect(mocks.invoke).toHaveBeenCalledWith(expect.objectContaining({ method: 'close' }));
    mocks.visible = true;
    render();
    await settle();
    expect(bootstrap(find(render(), 'WebView')!).config.token).not.toBe(first);
  });
  it('times out and closes even if open resolves late', async () => {
    let resolve!: (value: unknown) => void;
    mocks.invoke.mockImplementation(({ method }) =>
      method === 'open'
        ? new Promise((done) => {
            resolve = done;
          })
        : Promise.resolve({}),
    );
    render();
    await settle();
    vi.advanceTimersByTime(15000);
    expect(render().props.status).toBe('failure');
    resolve({ ...opened });
    await settle();
    expect(mocks.invoke).toHaveBeenCalledWith(expect.objectContaining({ method: 'close' }));
    expect(find(render(), 'WebView')).toBeUndefined();
  });
  it('native confirms validated links, ignores forged messages and blocks read-only calls', async () => {
    const web = find(await mount(), 'WebView')!;
    const { token } = bootstrap(web).config;
    const count = mocks.invoke.mock.calls.length;
    send(web, { token: 'forged', type: 'request', id: 1, method: 'callTool', input: { name: 'x', arguments: {} } });
    send(web, { token, type: 'request', id: 2, method: 'callTool', input: { name: 'x', arguments: {} } });
    await settle();
    expect(mocks.invoke.mock.calls.length).toBe(count);
    send(web, { token, type: 'request', id: 3, method: 'openLink', input: { url: 'https://example.com' } });
    expect(mocks.alert).toHaveBeenCalled();
    expect(mocks.openBrowser).not.toHaveBeenCalled();
    const buttons = mocks.alert.mock.calls[0][2];
    buttons[1].onPress();
    await settle();
    expect(mocks.openBrowser).toHaveBeenCalledWith('https://example.com');
  });
  it('activates only on the server then remounts writable, ignores old frame events', async () => {
    let node = await mount();
    const oldWeb = find(node, 'WebView')!;
    const oldToken = bootstrap(oldWeb).config.token;
    send(oldWeb, { token: oldToken, type: 'ready' });
    node = render();
    (node.props.enable as () => void)();
    await settle();
    node = render();
    const web = find(node, 'WebView')!;
    const { config } = bootstrap(web);
    expect(config.token).not.toBe(oldToken);
    expect(config.data.readOnly).toBe(false);
    send(oldWeb, { token: oldToken, type: 'revoked' });
    expect(find(render(), 'WebView')).toBeDefined();
    send(web, {
      token: config.token,
      type: 'request',
      id: 1,
      method: 'callTool',
      input: { name: 'allowed', arguments: {} },
    });
    await settle();
    expect(mocks.invoke).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'callTool',
        input: { name: 'allowed', arguments: {}, leaseId: opened.leaseId },
      }),
    );
  });
  it.each(['unsupported', 'revoked'])('closes the lease on %s', async (type) => {
    const web = find(await mount(), 'WebView')!;
    const { token } = bootstrap(web).config;
    send(web, { token, type });
    expect(find(render(), 'WebView')).toBeUndefined();
    expect(mocks.invoke).toHaveBeenCalledWith(expect.objectContaining({ method: 'close' }));
  });
  it('refuses unowned sessions without using any host transport', async () => {
    render('unqualified');
    await settle();
    expect(mocks.invoke).not.toHaveBeenCalled();
    expect(render('unqualified').props.status).toBe('failure');
  });
  it('does not open a confirmed link after the mount is retired', async () => {
    const web = find(await mount(), 'WebView')!;
    const { token } = bootstrap(web).config;
    send(web, { token, type: 'request', id: 1, method: 'openLink', input: { url: 'https://example.com' } });
    mocks.visible = false;
    render();
    mocks.alert.mock.calls[0][2][1].onPress();
    await settle();
    expect(mocks.openBrowser).not.toHaveBeenCalled();
  });
  it('fails closed on unsafe navigation', async () => {
    const web = find(await mount(), 'WebView')!;
    const { token } = bootstrap(web).config;
    expect(
      (web.props.onShouldStartLoadWithRequest as (value: unknown) => boolean)({
        url: 'https://evil.example',
        isTopFrame: true,
      }),
    ).toBe(false);
    expect(find(render(), 'WebView')).toBeUndefined();
    send(web, { token, type: 'ready' });
    expect(render().props.status).toBe('failure');
  });
});
