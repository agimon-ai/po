/**
 * createBrowseRuntime Tests
 *
 * TESTING PATTERNS:
 * - Build the runtime from explicit options, the way an in-process host does
 * - Check the wiring through the public runtime object only
 * - Prove the runtime leaves no listeners on `process` and reads no environment
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { browseOptionsFromEnv, createBrowseRuntime, type BrowseRuntime } from '../../src/container/index';
import { BrowserService } from '../../src/services/BrowserService';
import { ProfileService } from '../../src/services/ProfileService';
import type { BrowseOptions } from '../../src/types/index';

const PROCESS_EVENTS = [
  'SIGINT',
  'SIGTERM',
  'SIGHUP',
  'exit',
  'beforeExit',
  'uncaughtException',
  'unhandledRejection',
] as const;

describe('createBrowseRuntime', () => {
  let root: string;
  let options: BrowseOptions;
  const runtimes: BrowseRuntime[] = [];

  const create = (overrides: BrowseOptions = {}): BrowseRuntime => {
    const runtime = createBrowseRuntime({ ...options, ...overrides });
    runtimes.push(runtime);
    return runtime;
  };

  it('holds extension capacity until registry removal and returns it once', () => {
    const release = vi.fn();
    const reserve = vi.fn(() => release);
    const { pageRegistry } = create({ browserCapacity: { reserve, acquire: async () => () => undefined } });
    const id = pageRegistry.registerExtensionPage('browser');
    expect(reserve).toHaveBeenCalledWith('page');
    expect(release).not.toHaveBeenCalled();
    pageRegistry.remove(id);
    pageRegistry.remove(id);
    expect(release).toHaveBeenCalledOnce();
  });

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'browse-runtime-'));
    options = {
      profilesDirectory: join(root, 'profiles'),
      workspaceRoot: root,
      // Keep telemetry inert: no exporters, no log files.
      env: { OTEL_SDK_DISABLED: 'true' },
    };
  });

  afterEach(async () => {
    await Promise.all(runtimes.splice(0).map((runtime) => runtime.dispose()));
    rmSync(root, { recursive: true, force: true });
  });

  it('seals Effect execution immediately on disposal without sealing another runtime', async () => {
    const first = create({ effectExecution: true });
    const second = create({ effectExecution: true });
    const closing = first.dispose();
    expect(first.dispose()).toBe(closing);
    await expect(first.tools.browser_list_pages!.execute({})).rejects.toThrow('Browser runtime disposed');
    await expect(second.tools.browser_list_pages!.execute({})).resolves.toHaveProperty('content');
    await closing;
  });
  it('returns the browser service and every tool keyed by its name', () => {
    const runtime = create();

    expect(runtime.browserService).toBeInstanceOf(BrowserService);
    expect(runtime.profileService).toBeInstanceOf(ProfileService);
    expect(Object.keys(runtime.tools)).toHaveLength(46);
    for (const [name, tool] of Object.entries(runtime.tools)) {
      expect(tool.getDefinition().name).toBe(name);
    }
    expect(runtime.tools).toHaveProperty('browser_launch');
    expect(runtime.tools).toHaveProperty('browser_snapshot');
    expect(runtime.tools).toHaveProperty('browser_click');
    expect(runtime.tools).toHaveProperty('browser_download');
  });

  it('uses the injected profiles directory', () => {
    const runtime = create();

    expect(runtime.profileService.getProfilesDir()).toBe(join(root, 'profiles'));
  });

  it('builds independent runtimes', () => {
    const first = create();
    const second = create();

    expect(first.browserService).not.toBe(second.browserService);
    expect(first.tools.browser_launch).not.toBe(second.tools.browser_launch);
  });

  it('reads no process.env while it is created', () => {
    const original = process.env;
    const read = new Set<string>();
    process.env = new Proxy(original, {
      get(target, key, receiver) {
        if (typeof key === 'string') read.add(key);
        return Reflect.get(target, key, receiver);
      },
    });
    try {
      create();
    } finally {
      process.env = original;
    }

    expect([...read]).toEqual([]);
  });

  it('leaves process listener counts unchanged after create and dispose', async () => {
    const before = PROCESS_EVENTS.map((event) => process.listenerCount(event));

    const runtime = createBrowseRuntime(options);
    expect(PROCESS_EVENTS.map((event) => process.listenerCount(event))).toEqual(before);

    await runtime.dispose();
    expect(PROCESS_EVENTS.map((event) => process.listenerCount(event))).toEqual(before);
  });

  it('closes browsers once, even when disposed twice', async () => {
    const runtime = create();
    const closeAll = vi.spyOn(runtime.browserService, 'closeAll');
    const stealthCloseAll = vi.spyOn(runtime.stealthLauncher, 'closeAll');

    await Promise.all([runtime.dispose(), runtime.dispose()]);

    expect(closeAll).toHaveBeenCalledTimes(1);
    expect(stealthCloseAll).toHaveBeenCalledTimes(1);
  });

  it('disposes active WS connections, queued tasks, sessions, and tokens cleanly', async () => {
    const runtime = create();
    const revokeAll = vi.spyOn(runtime.linkTokens, 'revokeAll');
    const closeAllWs = vi.spyOn(runtime.webSocketHub, 'closeAll');
    const clearAllTasks = vi.spyOn(runtime.extensionTaskQueue, 'clearAllTasks');
    const markBrowserDisposed = vi.spyOn(runtime.browserService, 'markDisposed');
    const markStealthDisposed = vi.spyOn(runtime.stealthLauncher, 'markDisposed');
    const stopLivenessSweep = vi.spyOn(runtime.webSocketHub, 'stopLivenessSweep');

    const token = runtime.linkTokens.issue('browser-active');
    runtime.extensionSessionRegistry.register({ browserId: 'browser-active' });
    const taskError = runtime.extensionTaskQueue.queueTask('snapshot', {}, 5000, 'browser-active').then(
      () => null,
      (error: unknown) => error,
    );

    await runtime.dispose();

    expect(await taskError).toBeInstanceOf(Error);
    expect(((await taskError) as Error).message).toBe('Browser runtime disposed');
    expect(markBrowserDisposed).toHaveBeenCalledTimes(1);
    expect(markStealthDisposed).toHaveBeenCalledTimes(1);
    expect(revokeAll).toHaveBeenCalledTimes(1);
    expect(stopLivenessSweep).toHaveBeenCalledTimes(1);
    expect(closeAllWs).toHaveBeenCalled();
    expect(clearAllTasks).toHaveBeenCalledWith('Browser runtime disposed');
    expect(runtime.extensionSessionRegistry.listSessions()).toEqual([]);
    expect(runtime.linkTokens.verify('browser-active', token)).toBe(false);
    await expect(runtime.browserService.launchWithExtension({ url: 'https://example.com' })).rejects.toThrow(
      /shutting down/i,
    );
    await expect(runtime.stealthLauncher.launch()).rejects.toThrow(/shutting down/i);
  });
});

describe('browseOptionsFromEnv', () => {
  it('maps the legacy environment variables', () => {
    const options = browseOptionsFromEnv({
      PLAYWRIGHT_PROFILES_DIR: '/profiles',
      BROWSE_TOOL_SNIPPETS_DIR: '/snippets',
      BROWSE_TOOL_PROXY_CONFIG_DIR: '/proxies',
      BROWSE_TOOL_WORKSPACE_ROOT: '/repo',
      CHROME_BIN: '/chrome',
      BROWSE_TOOL_CHROME_FOR_TESTING_VERSION: ' 147.0.7727.3 ',
      BROWSE_TOOL_DISABLE_GPU: 'true',
      BROWSE_TOOL_PROFILE_LAUNCH_TIMEOUT_MS: '500',
      PLAYWRIGHT_BROWSER_IDLE_TIMEOUT_MINUTES: '5',
      BROWSE_TOOL_SERVER_IDLE_TIMEOUT_MINUTES: '0',
      PLAYWRIGHT_VM_SERVER_URL: 'http://10.0.2.2:7777',
      PLAYWRIGHT_VM_DOCKER_IMAGE: 'custom:latest',
      NODE_ENV: 'test',
    });

    expect(options).toMatchObject({
      profilesDirectory: '/profiles',
      snippetsDirectory: '/snippets',
      workspaceRoot: '/repo',
      chrome: { executablePath: '/chrome', chromeForTestingVersion: '147.0.7727.3', disableGpu: true },
      timeouts: { profileLaunchMs: 500, browserIdleMs: 300_000, serverIdleMs: 0 },
      vm: { serverUrl: 'http://10.0.2.2:7777', docker: { image: 'custom:latest' } },
    });
  });

  it('reads the engine override through settings()', async () => {
    await expect(browseOptionsFromEnv({ BROWSE_TOOL_ENGINE: 'cloak' }).settings?.()).resolves.toMatchObject({
      engine: 'cloak',
    });
  });
});
