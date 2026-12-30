// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

const mockCreateBrowserClientIdentity = vi.fn();
const mockBindClientMetadata = vi.fn();
const mockRefreshIdentityDeviceName = vi.fn();
const mockCommitClientDevice = vi.fn(async () => undefined);

vi.mock('@agimon-ai/po-web-security/browser', () => ({
  bindClientMetadata: mockBindClientMetadata,
  createBrowserClientIdentity: mockCreateBrowserClientIdentity,
  refreshClientDeviceName: mockRefreshIdentityDeviceName,
}));

vi.mock('../../src/pwa/bundleCache', () => ({
  commitClientDevice: mockCommitClientDevice,
}));

function makeIdentity(deviceName: string) {
  const metadata = {
    version: 1 as const,
    deviceId: '11111111-1111-4111-8111-111111111111',
    clientKind: 'web' as const,
    deviceName,
    osName: 'macOS',
    browserName: 'Chrome',
    nameUpdatedAt: 1,
  };
  return {
    current: () => ({ ...metadata }),
    persistent: () => true,
    updateName: vi.fn(async () => undefined),
    subscribe: vi.fn(() => () => undefined),
  };
}

afterEach(() => {
  vi.clearAllMocks();
  vi.resetModules();
  delete (window as Window & { poDesktop?: unknown }).poDesktop;
});

describe('initializeClientIdentity', () => {
  it('clears the cached rejection so a subsequent call retries and succeeds', async () => {
    const failure = new Error('identity storage unavailable');
    const identity = makeIdentity('Recovered Mac');
    mockCreateBrowserClientIdentity.mockRejectedValueOnce(failure).mockResolvedValueOnce(identity);

    const addListener = vi.spyOn(window, 'addEventListener');
    const removeListener = vi.spyOn(window, 'removeEventListener');
    const mod = await import('../../src/web/lib/clientIdentity');

    await expect(mod.initializeClientIdentity()).rejects.toThrow(failure);
    expect(() => mod.currentClientMetadata()).toThrow('Client identity is not ready.');

    const pageHideAdds = addListener.mock.calls.filter(([event]) => (event as string) === 'pagehide');
    const pageHideRemoves = removeListener.mock.calls.filter(([event]) => (event as string) === 'pagehide');
    expect(pageHideAdds).toHaveLength(1);
    expect(pageHideRemoves).toHaveLength(1);
    expect(pageHideRemoves[0]?.[1]).toBe(pageHideAdds[0]?.[1]);

    const resolved = await mod.initializeClientIdentity();
    expect(resolved).toBe(identity);
    expect(mod.currentClientMetadata().deviceName).toBe('Recovered Mac');
    expect(mockCreateBrowserClientIdentity).toHaveBeenCalledTimes(2);
    expect(mockBindClientMetadata).toHaveBeenCalledTimes(1);
    expect(mockCommitClientDevice).toHaveBeenCalledTimes(1);
  });

  it('retries desktop identity read after a rejection', async () => {
    const desktopIdentity = makeIdentity('Desktop Po');
    const read = vi
      .fn()
      .mockRejectedValueOnce(new Error('ipc timeout'))
      .mockResolvedValueOnce({ metadata: desktopIdentity.current(), persistent: true });
    Reflect.set(window, 'poDesktop', {
      identity: {
        read,
        updateName: vi.fn(async () => ({ metadata: desktopIdentity.current(), persistent: true })),
        onChange: vi.fn(() => () => undefined),
      },
    });

    const mod = await import('../../src/web/lib/clientIdentity');

    await expect(mod.initializeClientIdentity()).rejects.toThrow('ipc timeout');
    expect(() => mod.currentClientMetadata()).toThrow('Client identity is not ready.');

    await mod.initializeClientIdentity();
    expect(mod.currentClientMetadata().deviceName).toBe('Desktop Po');
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('deduplicates concurrent initialization attempts', async () => {
    let resolveIdentity!: (value: ReturnType<typeof makeIdentity>) => void;
    mockCreateBrowserClientIdentity.mockImplementationOnce(
      () =>
        new Promise((res) => {
          resolveIdentity = res;
        }),
    );

    const mod = await import('../../src/web/lib/clientIdentity');
    const first = mod.initializeClientIdentity();
    const second = mod.initializeClientIdentity();
    expect(first).toBe(second);

    const identity = makeIdentity('Shared Attempt');
    resolveIdentity(identity);

    await expect(first).resolves.toBe(identity);
    await expect(second).resolves.toBe(identity);
    expect(mockCreateBrowserClientIdentity).toHaveBeenCalledTimes(1);
  });
});
