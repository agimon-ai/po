import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { _electron as electron, expect, test as base, type ElectronApplication, type Page } from '@playwright/test';

const packageRoot = fileURLToPath(new URL('../../', import.meta.url));
/** Loads the app with its notices copied to a file: Playwright attaches after the first ones are written. */
const NOTICE_LOG_ENTRY = `const fs = require('node:fs');
const write = process.stderr.write.bind(process.stderr);
process.stderr.write = (chunk, ...rest) => {
  fs.appendFileSync(process.env.DESKTOP_E2E_NOTICE_LOG, chunk);
  return write(chunk, ...rest);
};
require('./main.cjs');
`;
const fakeHubEntry = path.join(packageRoot, 'tests', 'fixtures', 'fakeHub.mjs');
const MARKER_TIMEOUT_MS = 10_000;
const MARKER_POLL_MS = 25;
const HUB_STOP_TIMEOUT_MS = 2_000;
interface HubMarker {
  readonly event: string;
  readonly pid?: number;
  readonly role?: string;
  readonly safeMode?: boolean;
  readonly message?: string;
  readonly poHome?: string;
  readonly testRoot?: string;
  readonly agentDirectory?: string;
}

interface StartupStamp {
  readonly stage: string;
  readonly at: number;
  readonly elapsedMs: number;
}

interface DesktopFixture {
  readonly app: ElectronApplication;
  readonly process: ChildProcess;
  readonly page: Page;
  readonly markerPath: string;
  readonly noticeLogPath: string;
  readonly startupReleaseFile: string;
  readonly brokenPackageFile: string;
  readonly hubOrigin: string;
}

async function fixturePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address() as net.AddressInfo;
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  return address.port;
}

function readMarkers(markerPath: string): HubMarker[] {
  if (!fs.existsSync(markerPath)) return [];
  return fs
    .readFileSync(markerPath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as HubMarker);
}

function readStartupStamps(noticeLogPath: string): StartupStamp[] {
  const prefix = '[po-desktop] startup-stamp ';
  return fs
    .readFileSync(noticeLogPath, 'utf8')
    .split('\n')
    .filter((line) => line.startsWith(prefix))
    .map((line) => JSON.parse(line.slice(prefix.length)) as StartupStamp);
}

async function waitForMarker(markerPath: string, event: string, role?: string): Promise<HubMarker> {
  const deadline = Date.now() + MARKER_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const marker = readMarkers(markerPath).find(
      (entry) => entry.event === event && (role === undefined || entry.role === role),
    );
    if (marker !== undefined) return marker;
    await new Promise<void>((resolve) => setTimeout(resolve, MARKER_POLL_MS));
  }
  throw new Error(`Timed out waiting for fake hub marker ${event} in ${markerPath}`);
}

function isSafePid(pid: number | undefined): pid is number {
  return pid !== undefined && Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid;
}

function signalProcess(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(pid, signal);
    return true;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return false;
    throw new Error(`Could not signal fake hub ${pid} (${signal}).`, { cause: error });
  }
}

async function stopFakeHub(markerPath: string): Promise<void> {
  const started = readMarkers(markerPath).filter((marker) => marker.event === 'started' && isSafePid(marker.pid));
  for (const marker of started) {
    const pid = marker.pid as number;
    if (readMarkers(markerPath).some((entry) => entry.event === 'stopped' && entry.pid === pid)) continue;
    if (!signalProcess(pid, 0)) continue;

    if (!signalProcess(pid, 'SIGTERM')) continue;
    const deadline = Date.now() + HUB_STOP_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const currentMarkers = readMarkers(markerPath);
      if (currentMarkers.some((entry) => entry.event === 'stopped' && entry.pid === pid)) break;
      if (!signalProcess(pid, 0)) break;
      await new Promise<void>((resolve) => setTimeout(resolve, MARKER_POLL_MS));
    }

    if (!signalProcess(pid, 0)) continue;
    signalProcess(pid, 'SIGKILL');
  }
}

const test = base.extend<{ desktop: DesktopFixture; testMode: boolean; holdStartup: boolean }>({
  testMode: [false, { option: true }],
  holdStartup: [false, { option: true }],
  desktop: async ({ browserName: _browserName, testMode, holdStartup }, use, testInfo) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'd-')));
    const home = path.join(root, 'home');
    if (testMode) {
      fs.writeFileSync(path.join(root, 'pnpm-workspace.yaml'), 'packages: []');
      const configHome = path.join(root, '.po/test');
      fs.mkdirSync(configHome, { recursive: true });
      fs.writeFileSync(
        path.join(configHome, 'config.yaml'),
        `web:\n  port: ${await fixturePort()}\n  headlessPort: ${await fixturePort()}\n`,
      );
      for (const [directory, name] of [
        ['packages/cli/po-cli', '@agimon-ai/po-cli'],
        ['packages/clients/po-web', '@agimon-ai/po-web'],
      ]) {
        fs.mkdirSync(path.join(root, directory!), { recursive: true });
        fs.writeFileSync(path.join(root, directory!, 'package.json'), JSON.stringify({ name }));
        const bin = path.join(root, directory!, 'dist/bin');
        fs.mkdirSync(bin, { recursive: true });
        fs.copyFileSync(fakeHubEntry, path.join(bin, 'serve.mjs'));
      }
    }
    const userDataDirectory = path.join(root, 'user-data');
    const markerPath = path.join(root, 'hub.jsonl');
    const noticeLogPath = path.join(root, 'notices.log');
    const startupReleaseFile = path.join(root, 'startup-ready');
    const brokenPackageFile = path.join(root, 'broken-package');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(userDataDirectory, { recursive: true });
    const isolatedDist = path.join(root, 'dist');
    fs.cpSync(path.join(packageRoot, 'dist'), isolatedDist, { recursive: true });
    const isolatedEntry = path.join(isolatedDist, 'bin', 'e2eMain.cjs');
    fs.writeFileSync(isolatedEntry, NOTICE_LOG_ENTRY);
    let app: ElectronApplication | undefined;
    let appProcess: ChildProcess | undefined;
    try {
      app = await electron.launch({
        args: [
          isolatedEntry,
          `--user-data-dir=${userDataDirectory}`,
          // Match the approved browser targets' sRGB, 1x capture settings.
          '--force-color-profile=srgb',
          '--force-device-scale-factor=1',
          ...(testMode ? ['--environment', 'test'] : []),
        ],
        cwd: root,
        env: {
          ...Object.fromEntries(
            Object.entries(process.env).filter(([name, value]) => !name.startsWith('PO_') && value !== undefined),
          ),
          HOME: home,
          USERPROFILE: home,
          PO_HOME: path.join(home, '.po'),
          PI_CODING_AGENT_DIR: path.join(home, '.po/agent'),
          PO_DESKTOP_E2E_HUB_ENTRY: testMode ? '' : fakeHubEntry,
          PO_DESKTOP_E2E_HEADLESS_ENTRY: testMode ? '' : fakeHubEntry,
          DESKTOP_E2E_HUB_MARKER: markerPath,
          DESKTOP_E2E_NOTICE_LOG: noticeLogPath,
          DESKTOP_E2E_STARTUP_RELEASE_FILE: startupReleaseFile,
          DESKTOP_E2E_BROKEN_PACKAGE_FILE: brokenPackageFile,
        },
      });
      appProcess = app.process();
      const page = await app.firstWindow();
      await expect(page).toHaveTitle('Starting Po');
      await expect(page.getByRole('status')).toHaveAttribute('aria-live', 'polite');
      await expect(page.getByRole('heading')).toHaveText('Starting Po');
      await expect(page.getByRole('status')).toContainText('Opening your local cockpit.');
      await expect(page.locator('.mark')).toHaveJSProperty('naturalWidth', 72);
      await expect(page.locator('body')).toHaveCSS('color', 'rgb(36, 30, 25)');
      await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(226, 211, 194)');
      await expect(page.getByTestId('bamboo-backdrop')).toHaveAttribute('aria-hidden', 'true');
      const expectedLayers = [
        ['grain', 'day-grain.webp'],
        ['topLeft', 'day-top-left.webp'],
        ['bottomLeft', 'day-bottom-left.webp'],
        ['right', 'day-right.webp'],
      ] as const;
      for (const [layer, file] of expectedLayers) {
        const decoded = await page.locator(`[data-bamboo-layer="${layer}"]`).evaluate(async (element) => {
          const image = element as HTMLImageElement;
          await image.decode();
          return { source: image.src, width: image.naturalWidth, height: image.naturalHeight };
        });
        expect(decoded.source).toBe(
          `data:image/webp;base64,${fs.readFileSync(path.join(isolatedDist, 'assets/bamboo', file)).toString('base64')}`,
        );
        expect(decoded.width).toBeGreaterThan(0);
        expect(decoded.height).toBeGreaterThan(0);
      }
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await expect(page.locator('.spinner')).toHaveCSS('animation-name', 'none');
      await expect(page.locator('.spinner')).toHaveCSS('border-color', 'rgb(69, 93, 45)');
      for (const viewport of [
        { width: 1440, height: 900 },
        { width: 900, height: 600 },
      ]) {
        await app.evaluate(({ BrowserWindow }, size) => {
          BrowserWindow.getAllWindows()[0]!.setContentSize(size.width, size.height);
        }, viewport);
        await expect.poll(() => page.evaluate(() => ({ width: innerWidth, height: innerHeight }))).toEqual(viewport);
        expect(await page.evaluate(() => devicePixelRatio)).toBe(1);
        const overlay = await page.evaluate(() =>
          ['.mark', 'h1', '.spinner', 'p'].map((selector) => {
            const element = document.querySelector(selector)!;
            const style = getComputedStyle(element);
            const { x, y, width, height } = element.getBoundingClientRect();
            return {
              selector,
              text: element.textContent,
              rect: { x, y, width, height },
              font: style.fontFamily,
              size: style.fontSize,
              color: style.color,
            };
          }),
        );
        fs.writeFileSync(
          testInfo.outputPath(`startup-${viewport.width}x${viewport.height}.json`),
          JSON.stringify(overlay),
        );
        await page.screenshot({
          path: testInfo.outputPath(`startup-${viewport.width}x${viewport.height}.png`),
          scale: 'css',
        });
      }
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      await expect(page.locator('.spinner')).toHaveCSS('animation-name', 'spin');
      await waitForMarker(markerPath, 'started', 'headless');
      if (!holdStartup) {
        fs.writeFileSync(startupReleaseFile, 'ready');
        await expect(page.getByTestId('fake-hub')).toBeVisible();
        await waitForMarker(markerPath, 'started', 'web');
      }
      await use({
        app,
        process: appProcess,
        page,
        markerPath,
        noticeLogPath,
        startupReleaseFile,
        brokenPackageFile,
        hubOrigin: new URL(page.url()).origin,
      });
    } finally {
      try {
        if (
          app !== undefined &&
          appProcess !== undefined &&
          appProcess.exitCode === null &&
          appProcess.signalCode === null
        ) {
          await app.close();
        }
      } finally {
        try {
          await stopFakeHub(markerPath);
        } finally {
          fs.rmSync(root, { recursive: true, force: true });
        }
      }
    }
  },
});

test('only tolerates missing processes when signalling the fake hub', () => {
  const kill = process.kill;
  try {
    for (const signal of [0, 'SIGTERM', 'SIGKILL'] as const) {
      process.kill = () => true;
      expect(signalProcess(2, signal)).toBe(true);
      process.kill = () => {
        throw Object.assign(new Error('Process exited'), { code: 'ESRCH' });
      };
      expect(signalProcess(2, signal)).toBe(false);
      process.kill = () => {
        throw Object.assign(new Error('Permission denied'), { code: 'EPERM' });
      };
      expect(() => signalProcess(2, signal)).toThrow(`Could not signal fake hub 2 (${signal}).`);
    }
  } finally {
    process.kill = kill;
  }
});

test('starts the desktop outside the workspace without installed dependencies', async ({ desktop }) => {
  await expect(desktop.page).toHaveTitle('Po desktop fake hub');
  await expect(desktop.page.getByTestId('hub-status')).toHaveText('ready');
  expect(desktop.hubOrigin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u);
  expect(readMarkers(desktop.markerPath).map((marker) => marker.role)).toEqual(['headless', 'web']);
});

test('stamps each startup stage once per launch, in order', async ({ desktop }, testInfo) => {
  const cockpit = await desktop.app.browserWindow(desktop.page);
  await cockpit.evaluate((window) => window.close());
  await desktop.app.evaluate(({ app }) => app.emit('activate'));
  await expect.poll(() => cockpit.evaluate((window) => window.isVisible())).toBe(true);

  const stamps = readStartupStamps(desktop.noticeLogPath);
  await testInfo.attach('startup-stamps.json', { body: JSON.stringify(stamps), contentType: 'application/json' });
  // The fixture holds headless health until the startup window has rendered.
  expect(stamps.map((stamp) => stamp.stage)).toEqual([
    'app-ready',
    'main-window-first-shown',
    'headless-health-ready',
    'presentation-health-ready',
  ]);
  const times = stamps.map((stamp) => stamp.elapsedMs);
  expect(times).toEqual([...times].sort((left, right) => left - right));
  expect(times[0]).toBeGreaterThan(0);
});

test('keeps the preload sandboxed while exposing the desktop bridge', async ({ desktop }) => {
  const bridge = await desktop.page.evaluate(async () => {
    const globals = globalThis as typeof globalThis & {
      poDesktop?: { platform: string; version: () => Promise<string> };
      process?: unknown;
      require?: unknown;
    };
    return {
      platform: globals.poDesktop?.platform,
      version: await globals.poDesktop?.version(),
      processType: typeof globals.process,
      requireType: typeof globals.require,
    };
  });

  const electronVersion = await desktop.app.evaluate(({ app: electronApp }) => electronApp.getVersion());
  expect(bridge).toMatchObject({
    platform: 'desktop',
    processType: 'undefined',
    requireType: 'undefined',
  });
  expect(bridge.version).toBe(electronVersion);
});

test('keeps headers clear of the macOS window controls and lets them move the window', async ({ desktop }) => {
  await desktop.page.evaluate(() => {
    document.body.insertAdjacentHTML(
      'beforeend',
      `<header data-testid="template-header" data-po-window-drag style="padding-left: var(--po-window-inset-left, 0px)">
        <button data-testid="template-action">Po</button>
      </header>
      <main data-testid="cloud-page"><header data-testid="cloud-page-header">Po Cloud</header></main>`,
    );
  });
  const header = desktop.page.getByTestId('template-header');
  await expect(header).toHaveCSS('padding-left', process.platform === 'darwin' ? '80px' : '0px');
  if (process.platform === 'darwin') {
    await expect(header).toHaveCSS('-webkit-app-region', 'drag');
    await expect(desktop.page.getByTestId('template-action')).toHaveCSS('-webkit-app-region', 'no-drag');
  }
  // 88px: the 66px window buttons keep a 22px gap before Back.
  await expect(desktop.page.getByTestId('cloud-page-header')).toHaveCSS(
    'padding-left',
    process.platform === 'darwin' ? '88px' : '0px',
  );
});

test('confines navigation to the web proxy origin', async ({ desktop }) => {
  const homeUrl = desktop.page.url();
  await desktop.page.getByTestId('same-origin-link').click();
  await expect(desktop.page.getByTestId('same-origin-page')).toBeVisible();
  expect(new URL(desktop.page.url()).origin).toBe(desktop.hubOrigin);

  await desktop.page.goto(homeUrl);
  await desktop.page.evaluate(() => {
    window.location.href = 'http://outside.invalid/blocked';
  });
  await desktop.page.waitForTimeout(150);
  expect(desktop.page.url()).toBe(homeUrl);

  const opened = await desktop.page.evaluate(() => window.open('http://outside.invalid/window'));
  expect(opened).toBeNull();
  expect(desktop.app.windows()).toHaveLength(1);
});

test('keeps both processes running when closed or minimized and stops them on Quit', async ({ desktop }) => {
  const started = readMarkers(desktop.markerPath).filter((marker) => marker.event === 'started');
  expect(started).toHaveLength(2);
  const cockpit = await desktop.app.browserWindow(desktop.page);
  await expect.poll(() => cockpit.evaluate((window) => window.isVisible())).toBe(true);
  await cockpit.evaluate((window) => window.minimize());
  await expect.poll(() => cockpit.evaluate((window) => window.isMinimized())).toBe(true);
  for (const { pid } of started) {
    expect(isSafePid(pid) && signalProcess(pid, 0)).toBe(true);
  }
  await desktop.app.evaluate(({ app }) => app.emit('second-instance'));
  await expect.poll(() => cockpit.evaluate((window) => window.isMinimized())).toBe(false);
  await cockpit.evaluate((window) => window.close());
  expect(await cockpit.evaluate((window) => window.isVisible())).toBe(false);
  for (const { pid } of started) {
    expect(isSafePid(pid) && signalProcess(pid, 0)).toBe(true);
  }

  await desktop.app.evaluate(({ app }) => app.emit('activate'));
  await expect.poll(() => cockpit.evaluate((window) => window.isVisible())).toBe(true);
  expect(desktop.app.windows()).toEqual([desktop.page]);
  await cockpit.evaluate((window) => window.close());

  await desktop.app.close();
  for (const marker of started) await waitForMarker(desktop.markerPath, 'stopped', marker.role);

  const events = readMarkers(desktop.markerPath).map((marker) => marker.event);
  expect(events.filter((event) => event === 'started')).toHaveLength(2);
  expect(events.filter((event) => event === 'stopping')).toHaveLength(2);
  expect(events.filter((event) => event === 'stopped')).toHaveLength(2);
  expect(desktop.process.exitCode).toBe(0);
});

/** The cockpit window as the main process sees it. A Playwright page stays unusable after its renderer dies. */
async function cockpitState(app: ElectronApplication): Promise<{ url: string; heading: string }> {
  return await app.evaluate(async ({ BrowserWindow }) => {
    const { webContents } = BrowserWindow.getAllWindows()[0]!;
    // Rejects while the renderer is being replaced.
    const heading = (await webContents
      .executeJavaScript("document.querySelector('h1')?.textContent ?? ''")
      .catch(() => '')) as string;
    return { url: webContents.getURL(), heading };
  });
}

/** Answers native dialogs and records opened files, so a test never leaves Po. */
async function stubNative(app: ElectronApplication, dialogResponse = 0): Promise<void> {
  await app.evaluate(({ dialog, shell }, response) => {
    const calls = ((globalThis as { nativeCalls?: string[] }).nativeCalls = []) as string[];
    dialog.showMessageBox = (async (...args: unknown[]) => {
      calls.push((args.at(-1) as { message: string }).message);
      return { response, checkboxChecked: false };
    }) as typeof dialog.showMessageBox;
    shell.openPath = async (file) => {
      calls.push(file);
      return '';
    };
  }, dialogResponse);
}

const nativeCalls = (app: ElectronApplication) =>
  app.evaluate(() => (globalThis as { nativeCalls?: string[] }).nativeCalls ?? []);

const startedHubs = (markerPath: string) =>
  readMarkers(markerPath)
    .filter((marker) => marker.event === 'started')
    .map((marker) => [marker.role, marker.safeMode]);

test('restores the route in a new renderer without restarting either process', async ({ desktop }) => {
  await desktop.page.getByTestId('same-origin-link').click();
  await expect(desktop.page.getByTestId('same-origin-page')).toBeVisible();
  const route = desktop.page.url();
  const rendererPid = () =>
    desktop.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.getOSProcessId());
  const before = await rendererPid();
  expect(isSafePid(before) && signalProcess(before, 'SIGKILL')).toBe(true);

  await expect.poll(rendererPid).not.toBe(before);
  await expect
    .poll(() => cockpitState(desktop.app))
    .toEqual({ url: route, heading: 'Same-origin navigation succeeded' });
  expect(startedHubs(desktop.markerPath)).toEqual([
    ['headless', false],
    ['web', false],
  ]);
  expect(readMarkers(desktop.markerPath).some((marker) => marker.event === 'stopping')).toBe(false);
});

test('replaces a hung renderer only after the person chooses to reload', async ({ desktop }) => {
  const route = desktop.page.url();
  const notices = () => fs.readFileSync(desktop.noticeLogPath, 'utf8');
  const emitUnresponsive = () =>
    desktop.app.evaluate(({ BrowserWindow }) => void BrowserWindow.getAllWindows()[0]!.emit('unresponsive'));
  await stubNative(desktop.app, 0);
  await emitUnresponsive();
  await expect.poll(() => nativeCalls(desktop.app)).toEqual(['Po is not responding']);
  expect(notices()).not.toContain('Cockpit renderer exited');

  await stubNative(desktop.app, 1);
  await emitUnresponsive();
  await expect.poll(notices).toContain('Cockpit renderer exited');
  await expect.poll(() => cockpitState(desktop.app)).toEqual({ url: route, heading: 'Po desktop fake hub' });
});

test('reconnects the open page when the computer wakes', async ({ desktop }) => {
  await desktop.page.evaluate(() => {
    window.addEventListener('online', () => document.body.setAttribute('data-online', 'true'));
  });
  await desktop.app.evaluate(({ powerMonitor }) => void powerMonitor.emit('resume'));
  await expect(desktop.page.locator('body')).toHaveAttribute('data-online', 'true');
});

test('offers Safe Mode when a running server keeps crashing', async ({ desktop }) => {
  // The restart policy waits 35 seconds in total before it gives up.
  test.setTimeout(120_000);
  fs.writeFileSync(desktop.brokenPackageFile, '');
  const headless = readMarkers(desktop.markerPath).find((marker) => marker.role === 'headless')!;
  expect(isSafePid(headless.pid) && signalProcess(headless.pid, 'SIGKILL')).toBe(true);
  await expect(desktop.page.getByRole('heading')).toHaveText('Start Po in Safe Mode?', { timeout: 80_000 });
  await desktop.page.getByRole('button', { name: 'Start in Safe Mode' }).click();
  await expect(desktop.page.getByTestId('fake-hub')).toBeVisible();
  expect(startedHubs(desktop.markerPath).slice(-2)).toEqual([
    ['headless', true],
    ['web', false],
  ]);
});

test.describe('with a broken optional package', () => {
  test.use({ holdStartup: true });

  test('recovers from a failed start into the cockpit through Safe Mode', async ({ desktop }, testInfo) => {
    const { page } = desktop;
    const heading = page.getByRole('heading');
    const button = (name: string) => page.getByRole('button', { name });
    const capture = async (name: string) => {
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.evaluate(() => Promise.all([...document.images].map((image) => image.decode())));
      await page.screenshot({ path: testInfo.outputPath(name + '.png'), scale: 'css' });
    };
    await stubNative(desktop.app);
    fs.writeFileSync(desktop.brokenPackageFile, '');
    fs.writeFileSync(desktop.startupReleaseFile, 'ready');

    await expect(heading).toHaveText('Po could not start');
    await expect(page.getByRole('alert')).toBeVisible();
    await capture('degraded');
    // The main process cancels the navigation, which a click would otherwise wait for.
    await button('Open log').click({ noWaitAfter: true });
    await expect.poll(() => nativeCalls(desktop.app)).toEqual([expect.stringMatching(/logs[/\\]desktop\.log$/u)]);
    const [logFile] = await nativeCalls(desktop.app);
    expect(fs.readFileSync(logFile!, 'utf8')).toContain('Startup failed: The headless server process exited');

    // Hold the retry open to see its busy state.
    fs.rmSync(desktop.startupReleaseFile);
    // Back from Open log to Try again. Locators still wait for the cancelled navigation, the keyboard does not.
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Enter');
    await expect(button('Trying again')).toBeDisabled();
    await expect(button('Start in Safe Mode')).toBeDisabled();
    await capture('retrying');
    fs.writeFileSync(desktop.startupReleaseFile, 'ready');
    await expect(button('Try again')).toBeEnabled();
    await button('Try again').click();
    await expect(heading).toHaveText('Start Po in Safe Mode?');
    await capture('safe-mode-offer');

    fs.rmSync(desktop.startupReleaseFile);
    await button('Start in Safe Mode').click();
    await expect(heading).toHaveText('Starting Po in Safe Mode');
    await capture('safe-mode-starting');
    fs.writeFileSync(desktop.startupReleaseFile, 'ready');
    await expect(page.getByTestId('fake-hub')).toBeVisible();
    expect(await page.evaluate(() => (window as { poDesktop?: { platform: string } }).poDesktop?.platform)).toBe(
      'desktop',
    );
    expect(startedHubs(desktop.markerPath)).toEqual([
      ['headless', false],
      ['headless', false],
      ['headless', false],
      ['headless', true],
      ['web', false],
    ]);
    await desktop.app.close();
    expect(desktop.process.exitCode).toBe(0);
  });

  test('quits from the failure screen', async ({ desktop }) => {
    fs.writeFileSync(desktop.brokenPackageFile, '');
    fs.writeFileSync(desktop.startupReleaseFile, 'ready');
    await expect(desktop.page.getByRole('heading')).toHaveText('Po could not start');
    await desktop.app.close();
    expect(desktop.process.exitCode).toBe(0);
  });
});

test.describe('before the hub is ready', () => {
  test.use({ holdStartup: true });

  test('stops the starting server before Quit completes', async ({ desktop }) => {
    await expect(desktop.page).toHaveTitle('Starting Po');
    await desktop.app.close();
    expect(readMarkers(desktop.markerPath).map(({ role, event }) => [role, event])).toEqual([
      ['headless', 'started'],
      ['headless', 'stopping'],
      ['headless', 'stopped'],
    ]);
    expect(desktop.process.exitCode).toBe(0);
  });
});
test.describe('checkout test mode', () => {
  test.use({ testMode: true });

  test('isolates Electron storage and both child processes', async ({ desktop }) => {
    const state = await desktop.app.evaluate(({ app: electronApp }) => ({
      userData: electronApp.getPath('userData'),
      sessionData: electronApp.getPath('sessionData'),
      poHome: process.env.PO_HOME,
      testRoot: process.env.PO_CHECKOUT_ROOT,
      agentDirectory: process.env.PI_CODING_AGENT_DIR,
    }));
    expect(state.poHome).toBe(path.join(state.testRoot!, '.po/test'));
    expect(state.userData).toBe(path.join(state.poHome!, 'desktop'));
    expect(state.sessionData).toBe(state.userData);
    expect(state.agentDirectory).toBe(path.join(state.poHome!, 'agent'));
    const children = readMarkers(desktop.markerPath).filter((marker) => marker.event === 'started');
    expect(children).toHaveLength(2);
    for (const child of children) {
      expect(child).toMatchObject({
        poHome: state.poHome,
        testRoot: state.testRoot,
        agentDirectory: state.agentDirectory,
      });
    }
  });
});
