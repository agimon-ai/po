import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { chromium, type BrowserContext, type Page } from 'playwright';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { nodeBrowserServiceHost, readBrowseSettings } from '../../src/container/index';
import { BrowserSessionConflictError } from '../../src/dataTypes/BrowserSessionConflictError';
import type { IBrowserLockManager } from '../../src/services/BrowserLockManager';
import { BrowserService } from '../../src/services/BrowserService';
import type { IChromeForTestingService } from '../../src/services/ChromeForTestingService';
import type { IPageRegistry } from '../../src/services/PageRegistry';
import type { BrowserProfile, IProfileService } from '../../src/services/ProfileService';
import { runWithOwner } from '../../src/utils/ownerContext';

const { launchPersistentContextMock } = vi.hoisted(() => ({ launchPersistentContextMock: vi.fn() }));

const ensureBinaryMock = vi.hoisted(() => vi.fn(async () => '/fixture/chrome'));
vi.mock('cloakbrowser', () => ({
  ensureBinary: ensureBinaryMock,
  launchPersistentContext: launchPersistentContextMock,
}));
vi.mock('playwright', () => ({
  chromium: { launch: vi.fn() },
  firefox: { launch: vi.fn() },
  webkit: { launch: vi.fn() },
}));

function createContext() {
  const handlers = new Map<string, () => void>();
  const page = { once: vi.fn(), close: vi.fn().mockResolvedValue(undefined) } as unknown as Page;
  const context = {
    pages: vi.fn().mockReturnValue([page]),
    addInitScript: vi.fn().mockResolvedValue(undefined),
    newPage: vi.fn(),
    addCookies: vi.fn(),
    storageState: vi.fn().mockResolvedValue({ cookies: [], origins: [] }),
    close: vi.fn(async () => handlers.get('close')?.()),
    on: vi.fn((event: string, handler: () => void) => handlers.set(event, handler)),
  } as unknown as BrowserContext;
  return { context, page, handlers };
}

describe('BrowserService cloak engine', () => {
  let profilesDir: string;
  let poHome: string;
  let lockManager: { ensureAvailable: ReturnType<typeof vi.fn>; cleanupOrphanedLocks: ReturnType<typeof vi.fn> };
  const chromeForTesting = { getExecutablePath: vi.fn().mockResolvedValue('/cft/chrome') };
  let profileService: IProfileService;
  let service: BrowserService;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.BROWSE_TOOL_ENGINE = 'cloak';
    // Never read the developer's real ~/.po/config.yaml.
    poHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cloak-test-po-home-'));
    process.env.PO_HOME = poHome;
    profilesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloak-test-profiles-'));
    profileService = {
      getProfilesDir: () => profilesDir,
      list: vi.fn(),
      get: vi.fn().mockResolvedValue(null),
      create: vi.fn(async (profile) => ({ ...profile, createdAt: '', updatedAt: '' }) as BrowserProfile),
      update: vi.fn(),
      delete: vi.fn(),
      saveStorageState: vi.fn(),
      loadStorageState: vi.fn().mockResolvedValue(null),
    };
    const pageRegistry = {
      register: vi.fn().mockResolvedValue('page-1'),
      findByBrowser: vi.fn().mockReturnValue([]),
      remove: vi.fn(),
    } as unknown as IPageRegistry;
    lockManager = { ensureAvailable: vi.fn(), cleanupOrphanedLocks: vi.fn().mockResolvedValue(true) };
    service = new BrowserService(
      profileService,
      pageRegistry,
      lockManager as unknown as IBrowserLockManager,
      chromeForTesting as unknown as IChromeForTestingService,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { settings: () => readBrowseSettings(process.env) },
      undefined,
      path,
      undefined,
      nodeBrowserServiceHost(),
    );
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    delete process.env.BROWSE_TOOL_ENGINE;
    delete process.env.PO_HOME;
    fs.rmSync(poHome, { recursive: true, force: true });
    fs.rmSync(profilesDir, { recursive: true, force: true });
  });

  it('launches a headed persistent context in the profile user-data folder', async () => {
    vi.stubEnv('DISPLAY', ':99');
    const { context, page } = createContext();
    launchPersistentContextMock.mockResolvedValue(context);
    vi.mocked(profileService.get).mockResolvedValue({
      name: 'alice',
      browserType: 'chromium',
      userAgent: 'must-not-pass',
      locale: 'de-DE',
      timezone: 'Europe/Berlin',
      createdAt: '',
      updatedAt: '',
    });

    const result = await service.launch({ profileName: 'alice', baseURL: 'https://example.com' });

    const options = launchPersistentContextMock.mock.calls[0][0];
    expect(options).toMatchObject({
      userDataDir: path.join(profilesDir, 'alice', 'user-data'),
      headless: false,
      locale: 'de-DE',
      timezone: 'Europe/Berlin',
      contextOptions: { baseURL: 'https://example.com' },
    });
    expect(options).not.toHaveProperty('userAgent');
    expect(options).not.toHaveProperty('humanize');
    expect(options).not.toHaveProperty('humanPreset');
    expect(result.page).toBe(page);
    expect(result.browserInstance.browser).toBeUndefined();
    expect(result.browserInstance.engine).toBe('cloak');
    expect(profileService.saveStorageState).not.toHaveBeenCalled();
  });

  it('serializes last-page and final-close snapshots, capturing final state only after the older write', async () => {
    const { context } = createContext();
    launchPersistentContextMock.mockResolvedValue(context);
    const older = {
      cookies: [],
      origins: [{ origin: 'https://example.test', localStorage: [{ name: 'login', value: 'old' }] }],
    };
    const final = {
      cookies: [],
      origins: [{ origin: 'https://example.test', localStorage: [{ name: 'login', value: 'final' }] }],
    };
    vi.mocked(context.storageState).mockResolvedValueOnce(older).mockResolvedValueOnce(final);
    let release: (() => void) | undefined;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const writes: unknown[] = [];
    vi.mocked(profileService.saveStorageState).mockImplementation(async (_profile, state) => {
      if (state === older) await blocked;
      writes.push(state);
    });
    const { browserInstance } = await service.launch({ profileName: 'save-race' });
    browserInstance.pageIds.clear();
    const lastPage = service.handleLastPageClosed(browserInstance.id);
    await vi.waitFor(() => expect(profileService.saveStorageState).toHaveBeenCalledOnce());
    const closing = service.closeBrowser(browserInstance.id);
    await new Promise((resolve) => setImmediate(resolve));
    expect(context.storageState).toHaveBeenCalledOnce();
    expect(context.close).not.toHaveBeenCalled();
    release?.();
    await Promise.all([lastPage, closing]);
    expect(writes).toEqual([older, final]);
    expect(service.listBrowsers()).toHaveLength(0);
  });

  it('retains a failed cookie import when cleanup fails, without falling back or overwriting saved login', async () => {
    fs.writeFileSync(path.join(poHome, 'config.yaml'), 'browse:\n  fallback: chrome-for-testing\n');
    const { context } = createContext();
    launchPersistentContextMock.mockResolvedValue(context);
    vi.mocked(profileService.loadStorageState).mockResolvedValue({
      cookies: [{ name: 'login', expires: -1 }],
      origins: [],
    });
    vi.mocked(context.addCookies).mockRejectedValueOnce(new Error('invalid cookie'));
    vi.mocked(context.close).mockRejectedValueOnce(new Error('close failed'));
    await expect(service.launch({ profileName: 'failed-import' })).rejects.toThrow('invalid cookie');
    expect(service.getBrowserByProfile('failed-import')).toBeDefined();
    expect(chromium.launch).not.toHaveBeenCalled();
    await service.closeAll();
    expect(context.close).toHaveBeenCalledTimes(2);
    expect(profileService.saveStorageState).not.toHaveBeenCalled();
    expect(service.listBrowsers()).toHaveLength(0);
  });

  it('shares a concurrent update, releases failed refreshes and checks again on the next launch', async () => {
    let rejectUpdate!: (error: Error) => void;
    const update = new Promise<string>((_, reject) => {
      rejectUpdate = reject;
    });
    ensureBinaryMock.mockClear().mockReturnValueOnce(update);
    const pending = Promise.allSettled([service.launch({ profileName: 'a' }), service.launch({ profileName: 'b' })]);
    await vi.waitFor(() => expect(ensureBinaryMock).toHaveBeenCalledOnce());
    expect(launchPersistentContextMock).not.toHaveBeenCalled();
    rejectUpdate(new Error('update failed'));
    expect((await pending).map((r) => r.status)).toEqual(['rejected', 'rejected']);
    expect(ensureBinaryMock).toHaveBeenCalledOnce();
    launchPersistentContextMock.mockResolvedValue(createContext().context);
    await service.launch({ profileName: 'a' });
    expect(ensureBinaryMock).toHaveBeenCalledTimes(2);
    expect(launchPersistentContextMock).toHaveBeenCalledOnce();
  });

  it('honours an explicit headless flag', async () => {
    launchPersistentContextMock.mockResolvedValue(createContext().context);
    await service.launch({ profileName: 'bob', headless: true });
    expect(launchPersistentContextMock.mock.calls[0][0].headless).toBe(true);
  });

  it.each([true, false])('passes humanization=%s and the preset to a headed cloak context', async (humanize) => {
    launchPersistentContextMock.mockResolvedValue(createContext().context);
    await service.launch({ headless: false, identity: { humanize, humanPreset: 'careful' } });
    expect(launchPersistentContextMock).toHaveBeenCalledWith(
      expect.objectContaining({
        headless: false,
        humanize,
        humanPreset: 'careful',
      }),
    );
  });

  it('refuses to reuse a profile with different humanization settings', async () => {
    launchPersistentContextMock.mockResolvedValue(createContext().context);
    await service.launch({ profileName: 'human', identity: { humanize: true, humanPreset: 'default' } });
    await expect(
      service.launch({
        profileName: 'human',
        identity: { humanize: true, humanPreset: 'careful' },
      }),
    ).rejects.toThrow('different mode, browser type, proxy or identity');
    expect(launchPersistentContextMock).toHaveBeenCalledOnce();
  });
  it('imports legacy cookies once, on first use of the user-data folder', async () => {
    const { context } = createContext();
    launchPersistentContextMock.mockResolvedValue(context);
    const cookies = [{ name: 'sid', value: '1', domain: 'example.com', path: '/' }];
    vi.mocked(profileService.loadStorageState).mockResolvedValue({ cookies, origins: [] });

    await service.launch({ profileName: 'carol' });
    expect(context.addCookies).toHaveBeenCalledWith(cookies);

    await service.closeBrowser('browser-carol');
    vi.mocked(context.addCookies).mockClear();
    await service.launch({ profileName: 'carol' });
    expect(context.addCookies).not.toHaveBeenCalled();
  });

  it('restores session cookies on a later launch without overwriting native persistent cookies', async () => {
    const { context } = createContext();
    launchPersistentContextMock.mockResolvedValue(context);
    const session = { name: 'session', value: 'login', domain: 'example.com', path: '/', expires: -1 };
    const persistent = { name: 'persistent', value: 'old', domain: 'example.com', path: '/', expires: 4_000_000_000 };
    vi.mocked(profileService.loadStorageState).mockResolvedValue({ cookies: [session, persistent], origins: [] });
    await service.launch({ profileName: 'restore-session' });
    expect(context.addCookies).toHaveBeenLastCalledWith([session, persistent]);
    await service.closeBrowser('browser-restore-session');
    expect(profileService.saveStorageState).toHaveBeenCalledWith('restore-session', { cookies: [], origins: [] });
    vi.mocked(context.addCookies).mockClear();
    await service.launch({ profileName: 'restore-session' });
    expect(context.addCookies).toHaveBeenCalledExactlyOnceWith([session]);
  });

  it('forgets the profile browser when the context closes on its own', async () => {
    const { context } = createContext();
    launchPersistentContextMock.mockResolvedValue(context);
    await service.launch({ profileName: 'dave' });
    expect(service.getBrowserByProfile('dave')).toBeDefined();

    await context.close();
    expect(service.getBrowserByProfile('dave')).toBeUndefined();
  });

  it('stores the resolved headless flag on the instance', async () => {
    launchPersistentContextMock.mockResolvedValue(createContext().context);
    const result = await service.launch({ profileName: 'erin', headless: true });
    expect(result.browserInstance.headless).toBe(true);
  });

  it('records a crash with its owners when the context closes on its own', async () => {
    const { context } = createContext();
    launchPersistentContextMock.mockResolvedValue(context);
    await runWithOwner('po-a', () => service.launch({ profileName: 'frank', headless: false }));
    await runWithOwner('po-b', () => service.launch({ profileName: 'frank' }));

    await context.close();

    expect(service.listRecentCrashes()).toEqual([
      {
        browserId: 'browser-frank',
        profileName: 'frank',
        headless: false,
        ownerIds: ['po-a', 'po-b'],
        at: expect.any(Number),
      },
    ]);
  });

  it('records no crash when browse-tool closes the browser', async () => {
    launchPersistentContextMock.mockResolvedValue(createContext().context);
    await runWithOwner('po-a', () => service.launch({ profileName: 'gina' }));

    await service.closeBrowser('browser-gina');

    expect(service.listRecentCrashes()).toEqual([]);
  });

  it('forgets crash records after 10 minutes', async () => {
    vi.useFakeTimers();
    try {
      const { context } = createContext();
      launchPersistentContextMock.mockResolvedValue(context);
      await runWithOwner('po-a', () => service.launch({ profileName: 'hank' }));
      await context.close();
      expect(service.listRecentCrashes()).toHaveLength(1);

      vi.advanceTimersByTime(10 * 60_000 + 1);

      expect(service.listRecentCrashes()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('removes the temp user-data folder of a profile-less launch on close', async () => {
    const { context } = createContext();
    launchPersistentContextMock.mockResolvedValue(context);
    await service.launch();
    const userDataDir = launchPersistentContextMock.mock.calls[0][0].userDataDir as string;
    expect(fs.existsSync(userDataDir)).toBe(true);

    await service.closeBrowser('browser-1');

    expect(fs.existsSync(userDataDir)).toBe(false);
  });

  describe('launch identity', () => {
    it('overrides the profile locale and timezone and passes geoip and fingerprint flags', async () => {
      launchPersistentContextMock.mockResolvedValue(createContext().context);
      vi.mocked(profileService.get).mockResolvedValue({
        name: 'mia',
        browserType: 'chromium',
        locale: 'de-DE',
        timezone: 'Europe/Berlin',
        createdAt: '',
        updatedAt: '',
      });

      await service.launch({
        profileName: 'mia',
        identity: {
          locale: 'en-US',
          timezone: 'America/Chicago',
          geoip: true,
          fingerprint: { platform: 'windows', seed: 12345 },
        },
      });

      expect(launchPersistentContextMock.mock.calls[0][0]).toMatchObject({
        locale: 'en-US',
        timezone: 'America/Chicago',
        geoip: true,
        args: ['--fingerprint-platform=windows', '--fingerprint=12345'],
      });
    });

    it('passes no flags for an identity without a fingerprint', async () => {
      launchPersistentContextMock.mockResolvedValue(createContext().context);
      await service.launch({ profileName: 'ned', identity: { geoip: true } });
      expect(launchPersistentContextMock.mock.calls[0][0]).not.toHaveProperty('args');
    });

    it('uses the cloak engine for a required fingerprint even when no engine is set', async () => {
      delete process.env.BROWSE_TOOL_ENGINE;
      launchPersistentContextMock.mockResolvedValue(createContext().context);
      const result = await service.launch({ profileName: 'olga', identity: { fingerprint: { required: true } } });
      expect(result.browserInstance.engine).toBe('cloak');
    });

    it('never falls back when the fingerprint is required', async () => {
      fs.writeFileSync(path.join(poHome, 'config.yaml'), 'browse:\n  fallback: chrome-for-testing\n');
      launchPersistentContextMock.mockRejectedValue(new Error('binary missing'));
      await expect(
        service.launch({ profileName: 'pia', identity: { fingerprint: { required: true } } }),
      ).rejects.toThrow('binary missing');
      expect(chromium.launch).not.toHaveBeenCalled();
    });

    it('rejects a required fingerprint for a non-chromium browser', async () => {
      await expect(
        service.launch({ profileName: 'quin', browserType: 'firefox', identity: { fingerprint: { required: true } } }),
      ).rejects.toThrow('A required fingerprint needs the chromium browser type.');
    });

    it('reuses a running browser only for the same identity', async () => {
      launchPersistentContextMock.mockResolvedValue(createContext().context);
      await service.launch({ profileName: 'rae' });

      await expect(service.launch({ profileName: 'rae', identity: { timezone: undefined } })).resolves.toBeDefined();
      await expect(service.launch({ profileName: 'rae', identity: { timezone: 'America/Chicago' } })).rejects.toThrow(
        'already running with a different mode, browser type, proxy or identity',
      );
    });
  });
  describe('engine and fallback settings', () => {
    const writeSettings = (yaml: string) => fs.writeFileSync(path.join(poHome, 'config.yaml'), yaml);
    const fallbackBrowser = () => {
      const { context } = createContext();
      const browser = { newContext: vi.fn().mockResolvedValue(context), on: vi.fn(), close: vi.fn() };
      vi.mocked(chromium.launch).mockResolvedValue(browser as never);
      return browser;
    };

    it('reads the engine from Po settings when the env var is unset', async () => {
      delete process.env.BROWSE_TOOL_ENGINE;
      writeSettings('browse:\n  engine: cloak\n');
      launchPersistentContextMock.mockResolvedValue(createContext().context);
      const result = await service.launch({ profileName: 'ivy' });
      expect(result.browserInstance.engine).toBe('cloak');
    });

    it('does not infer a browser engine from a profile proxy', async () => {
      delete process.env.BROWSE_TOOL_ENGINE;
      writeSettings('browse:\n  engine: chrome-for-testing\n');
      fallbackBrowser();
      const proxy = { server: 'http://proxy.test:8080' };
      await service.launch({ profileName: 'writer', proxy });
      expect(launchPersistentContextMock).not.toHaveBeenCalled();
      expect(vi.mocked(chromium.launch).mock.calls[0][0]).toMatchObject({ executablePath: '/cft/chrome', proxy });
    });

    it.each(['missing', 'invalid'])('keeps the proxy on Chrome for Testing with a %s license', async (reason) => {
      const proxy = { server: 'http://proxy.test:8080' };
      const error = new Error(`license ${reason}`);
      error.name = 'CloakBrowserLicenseError';
      launchPersistentContextMock.mockRejectedValue(error);
      fallbackBrowser();
      delete process.env.BROWSE_TOOL_ENGINE;
      const result = await service.launch({
        profileName: 'writer',
        proxy,
        identity: { fingerprint: { required: true } },
      });
      expect(vi.mocked(chromium.launch).mock.calls[0][0]).toMatchObject({ executablePath: '/cft/chrome', proxy });
      expect(result.warning).toContain('Chrome for Testing');
      expect(result.warning).not.toContain(error.message);
    });

    it('stops with the CloakBrowser error when no fallback is set', async () => {
      launchPersistentContextMock.mockRejectedValue(new Error('binary missing'));
      await expect(service.launch({ profileName: 'jay' })).rejects.toThrow('binary missing');
      expect(chromium.launch).not.toHaveBeenCalled();
    });

    it('falls back to Chrome for Testing with a warning when configured', async () => {
      writeSettings('browse:\n  fallback: chrome-for-testing\n');
      launchPersistentContextMock.mockRejectedValue(new Error('binary missing'));
      fallbackBrowser();

      const result = await service.launch({ profileName: 'kim' });

      expect(vi.mocked(chromium.launch).mock.calls[0][0]).toMatchObject({ executablePath: '/cft/chrome' });
      expect(result.warning).toContain('CloakBrowser could not start');
      expect(result.warning).not.toContain('binary missing');
      expect(result.browserInstance.engine).toBeUndefined();
    });

    it('never falls back when the profile is open elsewhere', async () => {
      writeSettings('browse:\n  fallback: chrome-for-testing\n');
      fs.mkdirSync(path.join(profilesDir, 'lee', 'user-data'), { recursive: true });
      lockManager.ensureAvailable.mockRejectedValue(
        new BrowserSessionConflictError({ message: 'in use', pid: undefined, userDataDir: 'x' }),
      );

      await expect(service.launch({ profileName: 'lee' })).rejects.toBeInstanceOf(BrowserSessionConflictError);
      expect(chromium.launch).not.toHaveBeenCalled();
    });
  });
});
