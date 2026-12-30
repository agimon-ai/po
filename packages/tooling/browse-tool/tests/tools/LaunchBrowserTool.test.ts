import type { Page } from 'playwright';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const stubProxyConfigService = { getProxyConfigDir: () => '/tmp/proxy-config', resolve: async () => undefined };

import type {
  BrowserInstance,
  BrowserLaunchResult,
  ExtensionBrowserLaunchResult,
  IBrowserService,
} from '../../src/services/BrowserService';
import type { IPageRegistry } from '../../src/services/PageRegistry';
import type { IProxyConfigService } from '../../src/services/ProxyConfigService';
import type { IStealthLauncher, StealthBrowserInstance } from '../../src/services/StealthLauncher';

const request = vi.fn();
const TEST_BROWSER_ID = 'browser-1';
const TEST_PAGE_ID = 'page-1';
const TEST_URL = 'https://example.com';
const CONTENT_TYPE_TEXT = 'text';
const ERROR_LAUNCH_FAILED = 'Failed to launch browser';
const MOCK_DATE = new Date('2024-01-01T00:00:00.000Z');
const EXTENSION_MODE = 'extension';
const PLAYWRIGHT_MODE = 'playwright';
const VM_MODE = 'vm';
const STEALTH_MODE = 'stealth';
const EXTENSION_BOOTSTRAP_HOST = '127.0.0.1';
const EXTENSION_BOOTSTRAP_PORT = 3381;
const EXTENSION_BOOTSTRAP_ORIGIN = `http://${EXTENSION_BOOTSTRAP_HOST}:${EXTENSION_BOOTSTRAP_PORT}`;
const EXTENSION_BROWSER_ID_PREFIX = 'browser-extension-';
const BOOTSTRAP_FLAG_PARAM = 'playwright_mcp_connect';
const BOOTSTRAP_SERVER_PARAM = 'playwright_mcp_server';
const BOOTSTRAP_NAVIGATE_PARAM = 'playwright_mcp_navigate';
const BOOTSTRAP_BROWSER_PARAM = 'playwright_mcp_browser_id';
const ABOUT_BLANK_URL = 'about:blank';
import { nodeAsyncContext, nodeLinkTokenCrypto } from '../../src/container/index';
import { ExtensionLinkTokens } from '../../src/server/extensionLinkTokens';
import { LaunchBrowserTool, LaunchBrowserToolInputSchema } from '../../src/tools/LaunchBrowserTool';
import { bindOwnerAsyncContext, runWithOwner } from '../../src/utils/ownerContext';

bindOwnerAsyncContext(nodeAsyncContext());

function createMockPage(): Partial<Page> {
  return {
    url: vi.fn().mockReturnValue('about:blank'),
    goto: vi.fn().mockResolvedValue(undefined),
  };
}

function createMockBrowserInstance(): BrowserInstance {
  return {
    mode: 'playwright',
    lastAccessedAt: MOCK_DATE,
    id: TEST_BROWSER_ID,
    browser: {} as never,
    context: {} as never,
    pageIds: new Set([TEST_PAGE_ID]),
    currentPageId: TEST_PAGE_ID,
    createdAt: MOCK_DATE,
  };
}

function createMockLaunchResult(): BrowserLaunchResult {
  return {
    browserInstance: createMockBrowserInstance(),
    pageId: TEST_PAGE_ID,
    page: createMockPage() as Page,
  };
}

function createMockExtensionLaunchResult(): ExtensionBrowserLaunchResult {
  return {
    browserInstance: createMockBrowserInstance(),
    pageId: TEST_PAGE_ID,
    process: { pid: 999 } as never,
  };
}

function createMockStealthLaunchResult(): StealthBrowserInstance {
  return {
    pageId: TEST_PAGE_ID,
    lastAccessedAt: MOCK_DATE,
    id: 'stealth-browser',
    process: { pid: 333 } as never,
    pid: 333,
    userDataDir: '/tmp/stealth',
    extensionPath: '/tmp/ext',
    isRunning: true,
    createdAt: MOCK_DATE,
  };
}

describe('LaunchBrowserTool', () => {
  let mockBrowserService: Partial<IBrowserService>;
  let mockStealthLauncher: Partial<IStealthLauncher>;
  let tool: LaunchBrowserTool;

  beforeEach(() => {
    request
      .mockReset()
      .mockResolvedValue({ lease: { port: EXTENSION_BOOTSTRAP_PORT, pid: 123, processLeaseId: 'daemon' } });
    mockBrowserService = {
      launch: vi.fn().mockResolvedValue(createMockLaunchResult()),
      launchWithExtension: vi.fn().mockResolvedValue(createMockExtensionLaunchResult()),
      getBrowser: vi.fn().mockReturnValue(undefined),
    };
    mockStealthLauncher = {
      launch: vi.fn().mockResolvedValue(createMockStealthLaunchResult()),
    };

    tool = new LaunchBrowserTool(
      mockBrowserService as IBrowserService,
      mockStealthLauncher as IStealthLauncher,
      stubProxyConfigService,
      { env: process.env },
      undefined,
      undefined,
      { request },
      process.platform,
    );
  });

  it('should have correct metadata', () => {
    const definition = tool.getDefinition();
    expect(definition.name).toBe('browser_launch');
    expect(definition.description).toContain('Launches a new browser instance');
    expect(definition.inputSchema).toBeDefined();
  });

  it('should execute successfully and launch browser', async () => {
    const result = await tool.execute({ mode: PLAYWRIGHT_MODE });

    expect(result.content).toBeDefined();
    expect(result.content[0].type).toBe(CONTENT_TYPE_TEXT);
    expect(result.isError).toBeFalsy();
    expect(mockBrowserService.launch).toHaveBeenCalled();

    const data = JSON.parse(result.content.filter((item) => item.type === 'text')[0].text as string);
    expect(data.pageId).toBe(TEST_PAGE_ID);
    expect(data.browserId).toBe(TEST_BROWSER_ID);
  });

  it('should resolve proxy config before launching browser', async () => {
    const proxyConfigService: IProxyConfigService = {
      getProxyConfigDir: vi.fn().mockReturnValue('/tmp/proxy-config'),
      resolve: vi.fn().mockReturnValue({ server: 'http://resolved.example:8080' }),
    };
    tool = new LaunchBrowserTool(
      mockBrowserService as IBrowserService,
      mockStealthLauncher as IStealthLauncher,
      proxyConfigService,
      {},
      undefined,
      undefined,
      { request },
    );

    const result = await tool.execute({ mode: PLAYWRIGHT_MODE, profileName: 'work', proxy: true });

    expect(result.isError).toBeFalsy();
    expect(proxyConfigService.resolve).toHaveBeenCalledWith({ proxy: true, profileName: 'work' });
    expect(mockBrowserService.launch).toHaveBeenCalledWith(
      expect.objectContaining({
        profileName: 'work',
        proxy: { server: 'http://resolved.example:8080' },
      }),
    );
  });

  it('pins the launch to the profile the request is bound to', async () => {
    const result = await runWithOwner('agent-a', () => tool.execute({ mode: PLAYWRIGHT_MODE }), 'work');

    expect(result.isError).toBeFalsy();
    expect(mockBrowserService.launch).toHaveBeenCalledWith(expect.objectContaining({ profileName: 'work' }));
  });

  it('refuses to launch another profile than the bound one', async () => {
    const result = await runWithOwner('agent-a', () => tool.execute({ profileName: 'home' }), 'work');

    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({ text: expect.stringContaining('bound to browser profile "work"') });
    expect(mockBrowserService.launch).not.toHaveBeenCalled();
  });

  it('passes the launch identity to a playwright launch', async () => {
    const identity = {
      timezone: 'America/Chicago',
      locale: 'en-US',
      geoip: true,
      fingerprint: { platform: 'windows' as const, seed: 12345, required: true },
    };
    const result = await tool.execute({ mode: PLAYWRIGHT_MODE, ...identity });

    expect(result.isError).toBeFalsy();
    expect(mockBrowserService.launch).toHaveBeenCalledWith(expect.objectContaining({ identity }));
  });

  it.each([true, false])('forwards humanization=%s with an explicit headed launch', async (humanize) => {
    const input = LaunchBrowserToolInputSchema.parse({
      mode: PLAYWRIGHT_MODE,
      headless: false,
      humanize,
      humanPreset: 'careful',
    });
    expect(input).toMatchObject({ headless: false, humanize, humanPreset: 'careful' });
    const result = await tool.execute(input);
    expect(result.isError).toBeFalsy();
    expect(mockBrowserService.launch).toHaveBeenCalledWith(
      expect.objectContaining({
        headless: false,
        identity: expect.objectContaining({ humanize, humanPreset: 'careful' }),
      }),
    );
  });

  it('validates humanization options without enabling them by default', () => {
    for (const input of [{ humanize: 'true' }, { humanPreset: 'fast' }])
      expect(LaunchBrowserToolInputSchema.safeParse(input).success).toBe(false);
    expect(LaunchBrowserToolInputSchema.parse({})).not.toHaveProperty('humanize');
    expect(LaunchBrowserToolInputSchema.parse({})).not.toHaveProperty('humanPreset');
    expect(LaunchBrowserToolInputSchema.safeParse({ humanPreset: 'default' }).success).toBe(true);
  });
  it('refuses a required fingerprint outside playwright mode', async () => {
    const result = await tool.execute({ mode: EXTENSION_MODE, fingerprint: { required: true } });

    expect(result.isError).toBe(true);
    expect(mockBrowserService.launchWithExtension).not.toHaveBeenCalled();
  });

  it('rejects an invalid identity without echoing the value', () => {
    for (const input of [
      { timezone: 'Mars/Olympus_Mons' },
      { locale: 'not a locale!' },
      { fingerprint: { seed: 42 } },
      { fingerprint: { platform: 'linux' } },
      { fingerprint: { extra: true } },
    ]) {
      const parsed = LaunchBrowserToolInputSchema.safeParse(input);
      expect(parsed.success).toBe(false);
      expect(JSON.stringify(parsed.error?.issues)).not.toMatch(/Mars|not a locale/);
    }
    expect(LaunchBrowserToolInputSchema.safeParse({ timezone: 'America/Chicago', locale: 'en-US' }).success).toBe(true);
  });
  it('should navigate to URL when provided', async () => {
    const mockPage = createMockPage();
    mockBrowserService.launch = vi.fn().mockResolvedValue({
      ...createMockLaunchResult(),
      page: mockPage,
    });

    const result = await tool.execute({ mode: PLAYWRIGHT_MODE, url: TEST_URL });

    expect(result.isError).toBeFalsy();
    expect(mockPage.goto).toHaveBeenCalledWith(TEST_URL);
  });

  it('refreshes the page registry after opening a url, so listings show the page and not about:blank', async () => {
    const order: string[] = [];
    const goto = vi.fn(async () => {
      order.push('goto');
      return null;
    });
    const mockPage = { ...createMockPage(), goto } as unknown as Page;
    mockBrowserService.launch = vi.fn().mockResolvedValue({ ...createMockLaunchResult(), page: mockPage });
    const updateMetadata = vi.fn(async () => {
      order.push('refresh');
    });
    tool = new LaunchBrowserTool(
      mockBrowserService as IBrowserService,
      mockStealthLauncher as IStealthLauncher,
      stubProxyConfigService,
      {},
      undefined,
      { updateMetadata } as unknown as IPageRegistry,
      { request },
    );

    const result = await tool.execute({ mode: PLAYWRIGHT_MODE, url: TEST_URL });

    expect(result.isError).toBeFalsy();
    expect(order).toEqual(['goto', 'refresh']);
    expect(updateMetadata).toHaveBeenCalledWith(createMockLaunchResult().pageId);
  });

  it('should handle launch errors gracefully', async () => {
    mockBrowserService.launch = vi.fn().mockRejectedValue(new Error(ERROR_LAUNCH_FAILED));

    const result = await tool.execute({ mode: PLAYWRIGHT_MODE });

    expect(result.isError).toBe(true);
    expect(result.content.filter((item) => item.type === 'text')[0].text).toContain(ERROR_LAUNCH_FAILED);
  });

  describe('default mode', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    beforeEach(() => {
      // Extension mode needs a display; give Linux CI one so the default path is exercised.
      vi.stubEnv('DISPLAY', ':99');
    });

    it('launches extension mode when mode is unset', async () => {
      const result = await tool.execute({});

      expect(result.isError).toBeFalsy();
      expect(mockBrowserService.launchWithExtension).toHaveBeenCalled();
      expect(mockBrowserService.launch).not.toHaveBeenCalled();
    });

    it('launches playwright when headless is requested', async () => {
      await tool.execute({ headless: true });

      expect(mockBrowserService.launch).toHaveBeenCalled();
      expect(mockBrowserService.launchWithExtension).not.toHaveBeenCalled();
    });

    it('falls back to playwright with a warning when the extension cannot start', async () => {
      mockBrowserService.launchWithExtension = vi
        .fn()
        .mockRejectedValue(new Error('Extension not found. Build the extension first'));

      const result = await tool.execute({});
      const data = JSON.parse((result.content[0] as { text: string }).text);

      expect(result.isError).toBeFalsy();
      expect(data.mode).toBe(PLAYWRIGHT_MODE);
      expect(data.warning).toContain('Extension launch unavailable');
    });

    it('reports session conflicts instead of falling back', async () => {
      mockBrowserService.launchWithExtension = vi
        .fn()
        .mockRejectedValue(new Error('Browser ID "browser-work" is already in use'));

      const result = await tool.execute({});

      expect(result.isError).toBe(true);
      expect(mockBrowserService.launch).not.toHaveBeenCalled();
    });

    it('fails instead of falling back when extension mode is explicit', async () => {
      mockBrowserService.launchWithExtension = vi.fn().mockRejectedValue(new Error('Extension not found'));

      const result = await tool.execute({ mode: EXTENSION_MODE });

      expect(result.isError).toBe(true);
      expect(mockBrowserService.launch).not.toHaveBeenCalled();
    });
  });

  it('strict Chrome for Testing bypasses profile proxy resolution and never defaults to another mode', async () => {
    const resolve = vi.fn();
    tool = new LaunchBrowserTool(
      mockBrowserService as IBrowserService,
      mockStealthLauncher as IStealthLauncher,
      { resolve, getProxyConfigDir: vi.fn() },
      { serverOrigin: EXTENSION_BOOTSTRAP_ORIGIN },
      undefined,
      undefined,
      { request },
    );
    const input = { profileName: 'po-shared-work', strictChromeForTesting: true };
    expect((await tool.execute(input)).isError).toBe(true);
    expect((await tool.execute({ ...input, mode: 'extension', proxy: true })).isError).toBe(true);
    const args = tool.getInputSchema().parse({ ...input, mode: 'extension' });
    expect((await tool.execute(args)).isError).toBeFalsy();
    expect(resolve).not.toHaveBeenCalled();
    expect(mockBrowserService.launchWithExtension).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ ...input, mode: 'extension', proxy: undefined }),
    );
    expect(mockBrowserService.launch).not.toHaveBeenCalled();
  });

  it('should launch in extension mode', async () => {
    const result = await tool.execute({ mode: EXTENSION_MODE });

    expect(result.isError).toBeFalsy();
    expect(mockBrowserService.launchWithExtension).toHaveBeenCalled();

    const launchArgs = (mockBrowserService.launchWithExtension as ReturnType<typeof vi.fn>).mock.calls[0]?.[0];
    expect(launchArgs.browserId).toMatch(new RegExp(`^${EXTENSION_BROWSER_ID_PREFIX}`));
    const bootstrapUrl = new URL(launchArgs.bootstrapUrl(launchArgs.browserId));
    expect(bootstrapUrl.origin).toBe(EXTENSION_BOOTSTRAP_ORIGIN);
    expect(bootstrapUrl.searchParams.get(BOOTSTRAP_FLAG_PARAM)).toBe('1');
    expect(bootstrapUrl.searchParams.get(BOOTSTRAP_SERVER_PARAM)).toBe(EXTENSION_BOOTSTRAP_ORIGIN);
    expect(bootstrapUrl.searchParams.get(BOOTSTRAP_NAVIGATE_PARAM)).toBe(ABOUT_BLANK_URL);
    expect(bootstrapUrl.searchParams.get(BOOTSTRAP_BROWSER_PARAM)).toBe(launchArgs.browserId);

    const data = JSON.parse(result.content.filter((item) => item.type === 'text')[0].text as string);
    expect(data.mode).toBe(EXTENSION_MODE);
  });

  it('should pass resolved proxy to extension mode launches', async () => {
    const proxyConfigService: IProxyConfigService = {
      getProxyConfigDir: vi.fn().mockReturnValue('/tmp/proxy-config'),
      resolve: vi.fn().mockReturnValue({ server: 'http://extension-proxy.example:8080' }),
    };
    tool = new LaunchBrowserTool(
      mockBrowserService as IBrowserService,
      mockStealthLauncher as IStealthLauncher,
      proxyConfigService,
      {},
      undefined,
      undefined,
      { request },
    );

    const result = await tool.execute({ mode: EXTENSION_MODE, proxy: true });

    expect(result.isError).toBeFalsy();
    expect(mockBrowserService.launchWithExtension).toHaveBeenCalledWith(
      expect.objectContaining({
        proxy: { server: 'http://extension-proxy.example:8080' },
      }),
    );
  });

  it('shares the extension browser only for unattended runs, and not when a proxy is set', async () => {
    tool = new LaunchBrowserTool(
      mockBrowserService as IBrowserService,
      mockStealthLauncher as IStealthLauncher,
      {
        getProxyConfigDir: vi.fn().mockReturnValue('/tmp/proxy-config'),
        resolve: vi.fn(async ({ proxy }) => (proxy ? { server: 'http://extension-proxy.example:8080' } : undefined)),
      },
      {},
      undefined,
      undefined,
      { request },
    );
    const launchArgs = () => vi.mocked(mockBrowserService.launchWithExtension!).mock.lastCall?.[0];

    await tool.execute({ mode: EXTENSION_MODE });
    expect(launchArgs()?.shared).toBe(false);

    await runWithOwner('agent-a', () => tool.execute({ mode: EXTENSION_MODE }), undefined, undefined, true);
    expect(launchArgs()?.shared).toBe(true);

    const result = await runWithOwner(
      'agent-a',
      () => tool.execute({ mode: EXTENSION_MODE, proxy: true }),
      undefined,
      undefined,
      true,
    );
    expect(launchArgs()?.shared).toBe(false);
    const data = JSON.parse(result.content.filter((item) => item.type === 'text')[0].text as string);
    expect(data.sharedSkipped).toBe('proxy');
  });
  it('refuses to guess a daemon port', async () => {
    request.mockResolvedValue({ lease: null });
    expect((await tool.execute({ mode: EXTENSION_MODE })).isError).toBe(true);
    expect(request).toHaveBeenCalledExactlyOnceWith('lease/lookup', { tool: 'browse-tool', resourceKey: 'daemon' });
    expect(mockBrowserService.launchWithExtension).not.toHaveBeenCalled();
  });
  it('does not launch when registry discovery fails', async () => {
    request.mockRejectedValue(new Error('Po server unavailable'));
    expect((await tool.execute({ mode: VM_MODE })).isError).toBe(true);
    expect(mockBrowserService.launchWithExtension).not.toHaveBeenCalled();
  });
  it('should bootstrap the extension from serverOrigin without a registry lookup', async () => {
    tool = new LaunchBrowserTool(
      mockBrowserService as IBrowserService,
      mockStealthLauncher as IStealthLauncher,
      stubProxyConfigService,
      {
        serverOrigin: () => 'http://127.0.0.1:4400/',
      },
      undefined,
      undefined,
      { request },
    );

    const result = await tool.execute({ mode: EXTENSION_MODE });

    expect(result.isError).toBeFalsy();
    const launchArgs = (mockBrowserService.launchWithExtension as ReturnType<typeof vi.fn>).mock.calls[0]?.[0];
    expect(new URL(launchArgs.bootstrapUrl(launchArgs.browserId)).origin).toBe('http://127.0.0.1:4400');
    expect(request).not.toHaveBeenCalled();
  });

  it('should put the Po browse path in serverUrl and the link token only in the fragment', async () => {
    const tokens = new ExtensionLinkTokens({ crypto: nodeLinkTokenCrypto() });
    tool = new LaunchBrowserTool(
      mockBrowserService as IBrowserService,
      mockStealthLauncher as IStealthLauncher,
      stubProxyConfigService,
      { serverOrigin: 'http://127.0.0.1:4400' },
      tokens,
      undefined,
      { request },
    );

    await tool.execute({ mode: EXTENSION_MODE });

    const launchArgs = (mockBrowserService.launchWithExtension as ReturnType<typeof vi.fn>).mock.calls[0]?.[0];
    const bootstrapUrl = new URL(launchArgs.bootstrapUrl(launchArgs.browserId));
    expect(bootstrapUrl.pathname).toBe('/api/plugins/browse');
    expect(bootstrapUrl.searchParams.get('playwright_mcp_server')).toBe('http://127.0.0.1:4400/api/plugins/browse');
    const token = new URLSearchParams(bootstrapUrl.hash.slice(1)).get('t');
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(bootstrapUrl.search).not.toContain(token);
    expect(tokens.verify(launchArgs.browserId, token)).toBe(true);
  });

  it('should launch in vm mode with custom command and options', async () => {
    const result = await tool.execute({
      mode: VM_MODE,
      vmCommand: '/usr/bin/chrome',
      vmCommandArgs: ['--headless'],
      vmBrowserId: 'vm-browser',
      startupDelayMs: 1,
    });

    expect(result.isError).toBeFalsy();
    expect(mockBrowserService.launchWithExtension).toHaveBeenCalledWith(
      expect.objectContaining({
        command: '/usr/bin/chrome',
        commandArgs: expect.arrayContaining(['--headless']),
        browserId: 'vm-browser',
        startupDelayMs: 1,
      }),
    );
    const data = JSON.parse(result.content.filter((item) => item.type === 'text')[0].text as string);
    expect(data.mode).toBe(VM_MODE);

    const calledUrl = (mockBrowserService.launchWithExtension as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]?.url;
    expect(calledUrl).toContain('http://127.0.0.1:3381');
  });

  it('should use chrome-for-testing when vmDockerBrowser is set in vm mode', async () => {
    const result = await tool.execute({
      mode: VM_MODE,
      vmCommand: '/usr/bin/chrome',
      vmDockerBrowser: 'chrome-for-testing',
      vmCommandArgs: ['--headless'],
      vmBrowserId: 'vm-browser-alt',
      startupDelayMs: 1,
    });

    expect(result.isError).toBeFalsy();
    expect(mockBrowserService.launchWithExtension).toHaveBeenCalledWith(
      expect.objectContaining({
        command: '/usr/bin/chrome',
        vmDockerBrowser: 'chrome-for-testing',
      }),
    );
  });

  it('should use vmServerUrl override for vm bootstrap endpoint', async () => {
    const result = await tool.execute({
      mode: VM_MODE,
      vmServerUrl: 'http://host.docker.internal:4625/path?ignored=1',
    });

    expect(result.isError).toBeFalsy();
    const calledUrl = (mockBrowserService.launchWithExtension as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]?.url;
    expect(calledUrl).toContain('http://host.docker.internal:4625');
    expect(calledUrl).not.toContain('/path');
  });

  it('should use the configured vm server URL when vmServerUrl is not provided', async () => {
    tool = new LaunchBrowserTool(
      mockBrowserService as IBrowserService,
      mockStealthLauncher as IStealthLauncher,
      stubProxyConfigService,
      {
        vm: { serverUrl: 'http://10.0.2.2:7777' },
      },
      undefined,
      undefined,
      { request },
    );

    const result = await tool.execute({ mode: VM_MODE });

    expect(result.isError).toBeFalsy();
    const calledUrl = (mockBrowserService.launchWithExtension as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]?.url;
    expect(calledUrl).toContain('http://10.0.2.2:7777');
  });

  it('should default docker vm bootstrap endpoint to host.docker.internal', async () => {
    const result = await tool.execute({
      mode: VM_MODE,
      vmCommand: 'docker',
    });

    expect(result.isError).toBeFalsy();
    const calledUrl = (mockBrowserService.launchWithExtension as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]?.url;
    expect(calledUrl).toContain('http://host.docker.internal:3381');
  });

  it('should fail vm launch when vmServerUrl is invalid', async () => {
    const result = await tool.execute({
      mode: VM_MODE,
      vmServerUrl: 'not-a-url',
    });

    expect(result.isError).toBe(true);
    expect(result.content.filter((item) => item.type === 'text')[0].text).toContain('Invalid vmServerUrl');
    expect(mockBrowserService.launchWithExtension).not.toHaveBeenCalled();
  });

  it('should pass vmExtensionPath when provided', async () => {
    const result = await tool.execute({
      mode: VM_MODE,
      vmExtensionPath: '/vm/extensions/playwright-chrome-extension',
    });

    expect(result.isError).toBeFalsy();
    expect(mockBrowserService.launchWithExtension).toHaveBeenCalledWith(
      expect.objectContaining({
        extensionPath: '/vm/extensions/playwright-chrome-extension',
      }),
    );
  });

  it('should use the configured vm extension path when vmExtensionPath is not provided', async () => {
    tool = new LaunchBrowserTool(
      mockBrowserService as IBrowserService,
      mockStealthLauncher as IStealthLauncher,
      stubProxyConfigService,
      {
        vm: { extensionPath: '/vm/ext/from-env' },
      },
      undefined,
      undefined,
      { request },
    );

    const result = await tool.execute({ mode: VM_MODE });

    expect(result.isError).toBeFalsy();
    expect(mockBrowserService.launchWithExtension).toHaveBeenCalledWith(
      expect.objectContaining({
        extensionPath: '/vm/ext/from-env',
      }),
    );
  });

  it('should pass docker VNC run args and password for vm mode', async () => {
    const result = await tool.execute({
      mode: VM_MODE,
      vmCommand: 'docker-chrome-testing',
      vmEnableVnc: true,
      vmVncPort: 5905,
      vmNoVncPort: 7905,
      vmVncPassword: 'secret',
    });

    expect(result.isError).toBeFalsy();
    expect(mockBrowserService.launchWithExtension).toHaveBeenCalledWith(
      expect.objectContaining({
        dockerRunArgs: ['-p', '5905:5900', '-p', '7905:7900'],
        dockerEnv: { SE_VNC_PASSWORD: 'secret' },
        dockerEnableVnc: true,
      }),
    );

    const data = JSON.parse(result.content.filter((item) => item.type === 'text')[0].text as string);
    expect(data.vm.vncUrl).toBe('vnc://localhost:5905');
    expect(data.vm.noVncUrl).toBe('http://localhost:7905/');
  });

  it('should launch in stealth mode', async () => {
    const result = await tool.execute({ mode: STEALTH_MODE });

    expect(result.isError).toBeFalsy();
    expect(mockStealthLauncher.launch).toHaveBeenCalled();
    const data = JSON.parse(result.content.filter((item) => item.type === 'text')[0].text as string);
    expect(data.mode).toBe(STEALTH_MODE);
    expect(data.browserId).toBe('stealth-browser');
    expect(data.pid).toBe(333);
  });

  it('should pass resolved proxy to stealth launches', async () => {
    const proxyConfigService: IProxyConfigService = {
      getProxyConfigDir: vi.fn().mockReturnValue('/tmp/proxy-config'),
      resolve: vi.fn().mockReturnValue({ server: 'http://stealth-proxy.example:8080' }),
    };
    tool = new LaunchBrowserTool(
      mockBrowserService as IBrowserService,
      mockStealthLauncher as IStealthLauncher,
      proxyConfigService,
      {},
      undefined,
      undefined,
      { request },
    );

    const result = await tool.execute({ mode: STEALTH_MODE, proxy: true });

    expect(result.isError).toBeFalsy();
    expect(mockStealthLauncher.launch).toHaveBeenCalledWith(
      expect.objectContaining({
        proxy: { server: 'http://stealth-proxy.example:8080' },
      }),
    );
  });
});
