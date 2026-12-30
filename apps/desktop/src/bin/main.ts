import { execFile, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, watch, type FSWatcher } from 'node:fs';
import fs from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { globalPoConfigDirectory, readPoConfig } from '@agimon-ai/po-config';
import { initializeGlobalPoConfigAsync } from '@agimon-ai/po-config/init';
import { encodePoClientMetadata } from '@agimon-ai/po-core/clientMetadata';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { acquireBrokerLock, createNodePlatform, releaseBrokerLock } from '@agimon-ai/po-host-node';
import {
  getValidatedRuntimeEnvironment,
  initializeRuntimeEnvironment,
  NAMED_ENVIRONMENT_PORTS,
  packagedTestEnvironment,
} from '@agimon-ai/po-host-node/runtimeEnvironment';
import { CLOUD_ISSUER_ENV, createCloudAccount, resolveCloudIssuer } from '@agimon-ai/po-identity/desktopAccount';
import { Effect } from 'effect';
import {
  app,
  BrowserWindow,
  dialog,
  globalShortcut,
  ipcMain,
  type IpcMainInvokeEvent,
  Menu,
  MenuItem,
  powerMonitor,
  type Rectangle,
  safeStorage,
  session,
  shell,
} from 'electron';

import { secretFileAccountStore } from '../adapters/cloudAccount';
import { createCrashRecord } from '../adapters/crashRecord';
import { createDiagnosticsLog, type DiagnosticsLog } from '../adapters/diagnosticsLog';
import { attachElectronBridge } from '../adapters/electronBridge';
import { freePort, portIsFree, startHub, nodeRuntimeExecutable } from '../adapters/hubProcess';
import { createMacOsComputerUseBackend } from '../adapters/macos/computerUseBackend';
import { desktopPermissionStates, requestDesktopPermission } from '../adapters/macos/permissions';
import {
  cockpitWindows,
  createMainWindow,
  markQuitting,
  openCockpitAt,
  reconnectPage,
  restoreCockpit,
  restoreOnActivation,
  showCockpit,
  showStartupScreen,
  type StartupAssets,
} from '../adapters/mainWindow';
import { capturePage } from '../adapters/pageCapture';
import { destroyQuickChat, quickChatWindow, toggleQuickChat } from '../adapters/quickChat';
import { createTray } from '../adapters/tray';
import { DesktopLifecycleFailure } from '../dataTypes/desktopErrors';
import { createDesktopClientIdentity } from '../services/clientIdentity';
import { ComputerUseHost } from '../services/computerUseHost';
import {
  DEFAULT_HEADLESS_PORT,
  desktopEnvironment,
  DEFAULT_PORT,
  headlessEntry,
  hubEntry,
  hubEnvironment,
  LOOPBACK_HOST,
  packagedLaunchEnvironment,
  PROXY_PROBE_URLS,
  proxyUrlFromResolution,
  SHELL_ENVIRONMENT_MARKER,
  shellEnvironmentFromOutput,
  type SystemProxy,
  systemProxyEnvironment,
} from '../services/hubLaunch';
import { assertCockpitTopFrame, cloudHandlers } from '../services/ipcGuard';
import { createStartupRecovery, type StartupRecovery } from '../services/startupRecovery';
import { createStartupStamps } from '../services/startupStamps';
import type { RunningHub } from '../types/hub';

const homeDirectory = os.homedir();
if (app.isPackaged) {
  // sync: packaged metadata selects storage before Electron creates its userData paths.
  const metadata = JSON.parse(readFileSync(path.join(app.getAppPath(), 'package.json'), 'utf8')) as {
    poEnvironment?: unknown;
  };
  if (
    process.argv
      .slice(2)
      .some(
        (argument) => argument === '--test' || argument === '--environment' || argument.startsWith('--environment='),
      )
  ) {
    throw new Error('Packaged Desktop selects its environment from signed metadata, not launcher flags.');
  }
  const packagedEnvironment = packagedLaunchEnvironment(
    packagedTestEnvironment,
    process.env,
    metadata.poEnvironment,
    homeDirectory,
  );
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('PO_') || name === 'PI_CODING_AGENT_DIR') delete process.env[name];
  }
  Object.assign(process.env, packagedEnvironment);
}
const runtimeEnvironment = app.isPackaged
  ? getValidatedRuntimeEnvironment(process.env)
  : initializeRuntimeEnvironment(pathToFileURL(__filename).href, { env: process.env });
const checkoutRoot = runtimeEnvironment?.checkoutRoot;
const publicCheckoutRoot = !app.isPackaged ? process.env.PO_PUBLIC_SOURCE_ROOT?.trim() || checkoutRoot : checkoutRoot;
const admittedEnvironment = { ...process.env };
if (runtimeEnvironment) {
  const userData = path.join(runtimeEnvironment.home, 'desktop');
  // sync: Electron requires existing userData/sessionData paths to be configured before ready.
  mkdirSync(userData, { recursive: true, mode: 0o700 });
  // sync: Validate the storage path before the synchronous pre-ready app.setPath calls.
  if (realpathSync(userData) !== userData) throw new Error('Desktop environment storage must not use a symlink.');
  app.setPath('userData', userData);
  app.setPath('sessionData', userData);
}

const EMERGENCY_STOP_ACCELERATOR = 'Command+Shift+Escape';

let hub: RunningHub | undefined;
let startupComputerUseHost: ComputerUseHost | undefined;
/** The latest hub's computer-use host, which the application menu stops. */
let menuComputerUseHost: ComputerUseHost | undefined;
let recovery: StartupRecovery | undefined;
let diagnostics: DiagnosticsLog | undefined;
const startupController = new AbortController();
let startup: Promise<void> | undefined;
let stoppingDesktop = false;
/** The loopback cockpit origin; until the hub is up no renderer may call the bridge. */
let cockpitOrigin: string | undefined;

function notice(message: string): void {
  if (message === '') return;
  process.stderr.write(`[po-desktop] ${message}\n`);
  diagnostics?.write(message);
}

async function openLog(): Promise<void> {
  if (diagnostics === undefined) return;
  // Without an app for .log files, show where the file is instead.
  if ((await shell.openPath(diagnostics.file)) !== '') shell.showItemInFolder(diagnostics.file);
}

const stampStartup = createStartupStamps(performance, notice);

function startupIconPath(): string {
  return path.join(__dirname, '..', 'assets', 'startup-icon.png');
}

/** Allows local E2E runs to replace the staged presentation without weakening packaged startup. */
function launchHubEntry(): string {
  const developmentEntry = admittedEnvironment.PO_DESKTOP_E2E_HUB_ENTRY;
  if (!app.isPackaged && developmentEntry !== undefined && developmentEntry !== '') return developmentEntry;
  if (publicCheckoutRoot) return path.join(publicCheckoutRoot, 'packages/clients/po-web/dist/bin/serve.mjs');
  return hubEntry(path, {
    resourcesPath: process.resourcesPath,
    packaged: app.isPackaged,
    projectRoot: app.getAppPath(),
  });
}

/** Allows local E2E runs to replace the staged headless process without weakening packaged startup. */
function launchHeadlessEntry(): string {
  const developmentEntry = admittedEnvironment.PO_DESKTOP_E2E_HEADLESS_ENTRY;
  if (!app.isPackaged && developmentEntry !== undefined && developmentEntry !== '') return developmentEntry;
  if (publicCheckoutRoot) return path.join(publicCheckoutRoot, 'packages/cli/po-cli/dist/bin/serve.mjs');
  return headlessEntry(path, {
    resourcesPath: process.resourcesPath,
    packaged: app.isPackaged,
    projectRoot: app.getAppPath(),
  });
}

async function headlessCredential(): Promise<{ token: string; tokenFile: string; cleanup: () => Promise<void> }> {
  const token = randomUUID();
  const tokenFile = path.join(app.getPath('userData'), 'headless-token');
  await fs.writeFile(tokenFile, token, { mode: 0o600 });
  await fs.chmod(tokenFile, 0o600);
  return {
    token,
    tokenFile,
    cleanup: () => fs.rm(tokenFile, { force: true }),
  };
}

/** The system proxy for each scheme, as Chromium resolves it; a failure means direct. */
async function resolveSystemProxy(): Promise<SystemProxy> {
  try {
    const [https, http] = await Promise.all([
      session.defaultSession.resolveProxy(PROXY_PROBE_URLS.https),
      session.defaultSession.resolveProxy(PROXY_PROBE_URLS.http),
    ]);
    return { https: proxyUrlFromResolution(https), http: proxyUrlFromResolution(http) };
  } catch (error) {
    notice(`System proxy lookup failed; children connect directly: ${String(error)}`);
    return {};
  }
}

/**
 * Your login shell's environment. Finder starts the app with launchd's minimal environment, so
 * everything a shell profile sets (nvm's node, Homebrew, JAVA_HOME, API keys) would be missing
 * from every agent. Captured once at launch, as Codex snapshots its login shell.
 */
async function resolveLoginShellEnvironment(): Promise<Record<string, string> | undefined> {
  if (!app.isPackaged || process.platform !== 'darwin') return undefined;
  try {
    const { stdout } = await promisify(execFile)(
      admittedEnvironment.SHELL || '/bin/zsh',
      ['-ilc', `printf '${SHELL_ENVIRONMENT_MARKER}'; /usr/bin/env -0; printf '${SHELL_ENVIRONMENT_MARKER}'`],
      { encoding: 'utf8', timeout: 10_000 },
    );
    return shellEnvironmentFromOutput(stdout);
  } catch (error) {
    notice(`Login shell environment lookup failed; children keep the inherited environment: ${String(error)}`);
    return undefined;
  }
}

/** Desktop settings come only from the admitted host home, never a checkout's repository layer. */
async function readDesktopConfig() {
  const home = globalPoConfigDirectory(homeDirectory, admittedEnvironment, path);
  return readPoConfig(createNodePlatform({ homeDirectory }).env(home), home, BACKGROUND_CONTEXT, {
    path,
    homeDirectory,
    environment: { ...admittedEnvironment, PO_DISTRIBUTION: 'desktop' },
  });
}

/** The default port when it is usable, so pairing keeps a stable origin. */
async function resolvePort(defaultPort: number): Promise<number> {
  if (await portIsFree(createServer, LOOPBACK_HOST, defaultPort)) return defaultPort;
  return await freePort(createServer, LOOPBACK_HOST);
}

let desktopIdentity: ReturnType<typeof createDesktopClientIdentity> | undefined;

/** Main-process requests read device-only metadata from this owner. */
export function desktopClientIdentity(): ReturnType<typeof createDesktopClientIdentity> {
  return (desktopIdentity ??= createDesktopClientIdentity({
    hostname: os.hostname(),
    randomId: randomUUID,
    now: Date.now,
    async read() {
      try {
        return JSON.parse(
          await fs.readFile(path.join(app.getPath('userData'), 'client-device.json'), 'utf8'),
        ) as unknown;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
      }
    },
    async write(metadata) {
      const filename = path.join(app.getPath('userData'), 'client-device.json');
      const temporary = `${filename}.tmp`;
      await fs.mkdir(app.getPath('userData'), { recursive: true, mode: 0o700 });
      await fs.writeFile(temporary, JSON.stringify(metadata), { mode: 0o600 });
      await fs.rename(temporary, filename);
    },
  }));
}

/** Every bridge channel is registered here, so every call passes the cockpit top-frame guard. */
function handle(channel: string, listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown): void {
  ipcMain.handle(channel, (event, ...args) => {
    assertCockpitTopFrame(event, cockpitOrigin);
    return listener(event, ...args);
  });
}

function registerBridgeHandlers(): void {
  handle('po:version', () => app.getVersion());
  const instances = new Map<number, string>();
  handle('po:identity-read', async (event) => {
    const identity = await desktopClientIdentity();
    if (!instances.has(event.sender.id)) {
      instances.set(event.sender.id, randomUUID());
      event.sender.once('destroyed', () => instances.delete(event.sender.id));
    }
    return {
      metadata: { ...identity.current(), instanceId: instances.get(event.sender.id) },
      persistent: identity.persistent(),
    };
  });
  handle('po:identity-update-name', async (event, name, timestamp) => {
    const identity = await desktopClientIdentity();
    await identity.updateName(name, timestamp as number | undefined);
    for (const window of trustedWindows()) window.webContents.send('po:identity-changed');
    return {
      metadata: { ...identity.current(), instanceId: instances.get(event.sender.id) },
      persistent: identity.persistent(),
    };
  });
}

/** Asks the person at this machine, in a native dialog the renderer cannot draw or answer. */
async function confirmInMain(event: unknown, message: string): Promise<boolean> {
  const options = {
    type: 'question' as const,
    buttons: ['Cancel', 'Allow'],
    defaultId: 0,
    cancelId: 0,
    message,
  };
  const owner = BrowserWindow.fromWebContents((event as IpcMainInvokeEvent).sender);
  const { response } = await (owner ? dialog.showMessageBox(owner, options) : dialog.showMessageBox(options));
  return response === 1;
}

declare const __PO_CLOUD_SIGN_IN__: boolean;

/** The hub and every window re-read the account, whichever window, caller or startup restore changed it. */
let accountRevision = 0;
function cloudAccountChanged(): void {
  accountRevision++;
  hub?.accountChanged?.();
  tellWindowsCloudChanged();
}

/** A window closing mid-sign-in is still listed until 'closed'; sending to it must not replace the sign-in result. */
function tellWindowsCloudChanged(): void {
  for (const window of trustedWindows())
    if (!window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send('po:cloud-changed');
}

/** The renderer's Po Cloud bridge. The session cookie stays in this process and the loopback proxy. */
function registerCloudHandlers(cloudAccount: ReturnType<typeof createCloudAccount>): void {
  let switching = false;
  const confirmCurrent = async (event: unknown, message: string) => {
    const revision = accountRevision;
    return (await confirmInMain(event, message)) && revision === accountRevision;
  };
  for (const [channel, listener] of Object.entries(cloudHandlers(cloudAccount, confirmCurrent))) {
    // A hub started again brings a new account client; its handlers replace the old ones.
    ipcMain.removeHandler(channel);
    handle(channel, async (event, ...args) => {
      const switchTeam = channel === 'po:cloud-switch-team';
      if (switchTeam && switching) throw new Error('An account change is already in progress.');
      if (switchTeam) switching = true;
      try {
        return await listener(event, ...args);
      } finally {
        if (switchTeam) switching = false;
        if (
          channel === 'po:cloud-sign-out' ||
          channel === 'po:cloud-wait-sign-in' ||
          channel === 'po:cloud-team' ||
          channel === 'po:cloud-switch-team' ||
          channel === 'po:cloud-accept-identity-change'
        )
          cloudAccountChanged();
      }
    });
  }
}

/** The renderers Po trusts with its desktop proof and identity updates: the cockpit and the quick chat. */
function trustedWindows(): BrowserWindow[] {
  const quick = quickChatWindow();
  return quick === undefined ? cockpitWindows() : [...cockpitWindows(), quick];
}

function openQuickChat(icon: Rectangle): void {
  // Until the hub answers there is nothing to chat with; show the startup window instead.
  if (hub === undefined) {
    restoreCockpit();
    return;
  }
  toggleQuickChat(icon, {
    hubUrl: hub.url,
    preloadPath: path.join(__dirname, 'preload.cjs'),
    onOpenInPo: (url) => {
      if (!openCockpitAt(url)) restoreCockpit();
    },
    onNotice: notice,
  });
}

function installComputerUseMenu(): void {
  const menu = Menu.getApplicationMenu() ?? new Menu();
  if (menu.getMenuItemById('computer-use')) return;
  menu.append(
    new MenuItem({
      id: 'computer-use',
      label: 'Computer Use',
      submenu: [
        {
          label: 'Stop Computer Use',
          accelerator: EMERGENCY_STOP_ACCELERATOR,
          click: () => void menuComputerUseHost?.stopActive().catch((error: unknown) => notice(String(error))),
        },
      ],
    }),
  );
  Menu.setApplicationMenu(menu);
}

/** Drops a hub that can no longer serve the cockpit, so its replacement can bind the same ports. */
async function stopHub(): Promise<void> {
  const stopping = hub;
  hub = undefined;
  cockpitOrigin = undefined;
  destroyQuickChat();
  await stopping?.stop();
}

/** Sleep can change the network and drop connections: read the system proxy again, then check and reconnect. */
function reconnectAfterWake(): void {
  if (hub === undefined || stoppingDesktop) return;
  hub.recheck();
  const windows = trustedWindows();
  const sessions = new Set([session.defaultSession, ...windows.map((window) => window.webContents.session)]);
  void Promise.allSettled([...sessions].map((current) => current.forceReloadProxyConfig())).then(() => {
    for (const window of windows) reconnectPage(window, notice);
  });
}

/** Opens the window from bundled files only, so everything that can fail afterwards is reported inside it. */
async function start(signal: AbortSignal): Promise<void> {
  createTray({ iconPath: startupIconPath(), onShow: restoreCockpit, onQuickChat: openQuickChat });
  const startupAssets = path.join(__dirname, '..', 'assets');
  const bambooAssets = path.join(startupAssets, 'bamboo');
  const readWebp = async (file: string): Promise<string> =>
    `data:image/webp;base64,${(await fs.readFile(path.join(bambooAssets, file))).toString('base64')}`;
  const [themeText, layoutText, grain, topLeft, bottomLeft, right] = await Promise.all([
    fs.readFile(path.join(startupAssets, 'po-one-light.json'), 'utf8'),
    fs.readFile(path.join(bambooAssets, 'layout.json'), 'utf8'),
    readWebp('day-grain.webp'),
    readWebp('day-top-left.webp'),
    readWebp('day-bottom-left.webp'),
    readWebp('day-right.webp'),
  ]);
  const assets: StartupAssets = {
    iconPath: startupIconPath(),
    backdrop: { grain, topLeft, bottomLeft, right },
    layout: JSON.parse(layoutText) as StartupAssets['layout'],
    colors: (JSON.parse(themeText) as { tokens?: unknown }).tokens,
  };
  const window = createMainWindow({
    preloadPath: path.join(__dirname, 'preload.cjs'),
    onNotice: notice,
    onFirstShown: () => stampStartup('main-window-first-shown'),
    onRecoveryAction: (action) => recovery?.act(action),
  });
  recovery = createStartupRecovery({
    signal,
    launch: (options) => launchHub(window, signal, options),
    stop: stopHub,
    show: (screen) => showStartupScreen(window, assets, screen, notice),
    openLog: () => void openLog().catch((error: unknown) => notice(`Opening the log failed: ${String(error)}`)),
    crashes: createCrashRecord(path.join(app.getPath('userData'), 'startup-crashes.json'), notice),
    onNotice: notice,
  });
  await recovery.start();
}

/** Starts both processes and opens the cockpit in the window. A failure stops whatever it had started. */
async function launchHub(
  window: BrowserWindow,
  signal: AbortSignal,
  { safeMode, onServerReady }: { safeMode: boolean; onServerReady: () => void },
): Promise<void> {
  if (safeMode) notice('Starting in Safe Mode for this launch; optional packages are off.');
  await initializeGlobalPoConfigAsync(
    createNodePlatform({ homeDirectory }).env(homeDirectory),
    BACKGROUND_CONTEXT,
    homeDirectory,
    undefined,
    path,
  );
  let config = await readDesktopConfig();
  const computerUseHost =
    app.isPackaged && process.platform === 'darwin'
      ? new ComputerUseHost({
          backend: createMacOsComputerUseBackend(),
          permissions: { read: desktopPermissionStates, request: requestDesktopPermission },
          hostGeneration: randomUUID(),
          now: Date.now,
          newId: randomUUID,
          onNotice: notice,
          registerEmergencyStop: (stop) =>
            globalShortcut.register(EMERGENCY_STOP_ACCELERATOR, stop)
              ? () => globalShortcut.unregister(EMERGENCY_STOP_ACCELERATOR)
              : undefined,
          policy: () => {
            const live = config.computerUse?.liveDesktop;
            return {
              enabled: config.computerUse?.enabled === true,
              liveDesktop: {
                enabled: live?.enabled === true,
                vision: live?.vision === true,
                control: live?.control === true,
                hybridInput: live?.hybridInput === true,
                defaultRetention: live?.defaultRetention ?? 'ephemeral',
                cursorSpeed: live?.cursorSpeed ?? 'normal',
              },
            };
          },
        })
      : undefined;
  startupComputerUseHost = menuComputerUseHost = computerUseHost;
  if (computerUseHost !== undefined) installComputerUseMenu();

  const credential = await headlessCredential();
  const desktopToken = computerUseHost === undefined ? undefined : randomBytes(32).toString('hex');
  const cloudKey = __PO_CLOUD_SIGN_IN__ ? randomBytes(32).toString('hex') : undefined;
  let configWatcher: FSWatcher | undefined;
  if (computerUseHost) {
    try {
      const directory = globalPoConfigDirectory(homeDirectory, admittedEnvironment, path);
      await fs.mkdir(directory, { recursive: true });
      let reload = Promise.resolve();
      configWatcher = watch(directory, { persistent: false }, (_event, filename) => {
        if (filename === null || filename.toString() === 'config.yaml') {
          reload = reload
            .then(() => readDesktopConfig())
            .then(async (updated) => {
              const providerChanged =
                (config.voice?.live?.provider ?? 'codex-hybrid') !== (updated.voice?.live?.provider ?? 'codex-hybrid');
              config = updated;
              await computerUseHost.refreshAvailability(providerChanged);
            })
            .catch((error: unknown) => {
              notice(`Computer-use configuration refresh failed: ${String(error)}`);
              void computerUseHost.revoke('configuration_unavailable');
            });
        }
      });
      configWatcher.on('error', (error) => {
        notice(`Computer-use configuration watcher failed: ${error.message}`);
        void computerUseHost.revoke('configuration_unavailable');
      });
    } catch (error) {
      notice(`Computer-use configuration watcher unavailable: ${String(error)}`);
      await computerUseHost.revoke('configuration_unavailable');
    }
  }
  let startedHub: RunningHub | undefined;
  try {
    const [systemProxy, shellEnvironment] = await Promise.all([resolveSystemProxy(), resolveLoginShellEnvironment()]);
    const shellVariables = desktopEnvironment(
      { ...admittedEnvironment, ...shellEnvironment },
      config.desktopEnvironment ?? {},
    );
    const environment = app.isPackaged
      ? packagedLaunchEnvironment(packagedTestEnvironment, shellVariables, runtimeEnvironment?.name, homeDirectory)
      : { ...shellVariables, ...runtimeEnvironment?.env };
    const ports = runtimeEnvironment ? NAMED_ENVIRONMENT_PORTS[runtimeEnvironment.name] : undefined;
    const presentationDefault = config.web?.port ?? ports?.port ?? DEFAULT_PORT;
    const headlessDefault = config.web?.headlessPort ?? ports?.headlessPort ?? DEFAULT_HEADLESS_PORT;
    if (runtimeEnvironment && (presentationDefault === 0 || headlessDefault === 0)) {
      throw new Error('Named Desktop environments require stable nonzero ports.');
    }
    if (
      runtimeEnvironment &&
      (presentationDefault === headlessDefault ||
        !(await portIsFree(createServer, LOOPBACK_HOST, presentationDefault)) ||
        !(await portIsFree(createServer, LOOPBACK_HOST, headlessDefault)))
    ) {
      throw new Error(
        `Ports ${presentationDefault}/${headlessDefault} for environment ${runtimeEnvironment.name} must be distinct and available.`,
      );
    }
    const identity = await desktopClientIdentity();
    const clientMetadata = () => encodePoClientMetadata(identity.current());
    const presentationPort = runtimeEnvironment ? presentationDefault : await resolvePort(presentationDefault);
    let cloudAccount: ReturnType<typeof createCloudAccount> | undefined;
    if (cloudKey !== undefined) {
      // Available to the child before it loads private memberships. Attaching the proxy still waits for health.
      const accountStore = secretFileAccountStore(path.join(app.getPath('userData'), 'cloud-account.bin'), safeStorage);
      // Resolve any Keychain prompt before the child starts its library IPC deadline.
      await accountStore.load();
      cloudAccount = createCloudAccount({
        issuer: () => resolveCloudIssuer(admittedEnvironment[CLOUD_ISSUER_ENV], app.isPackaged),
        store: accountStore,
        proxy: {
          url: `http://${LOOPBACK_HOST}:${String(presentationPort)}`,
          cloudKey,
          ready: () => startedHub !== undefined,
        },
        openBrowser: (url) => shell.openExternal(url),
        clientMetadata,
        runEffect: (effect, runOptions) => Effect.runPromise(effect, runOptions),
      });
    }
    const entry = launchHubEntry();
    const executable = await nodeRuntimeExecutable(path, process.execPath, process.platform, (candidate) =>
      fs.access(candidate).then(
        () => true,
        () => false,
      ),
    );
    const base = { ...environment, ...systemProxyEnvironment(environment, systemProxy) };
    const started = (startedHub = await startHub(
      {
        entry,
        executable,
        orgLibraryDir: path.join(globalPoConfigDirectory(base.HOME ?? homeDirectory, base, path), 'org-library'),
        headlessEntry: launchHeadlessEntry(),
        host: LOOPBACK_HOST,
        port: presentationPort,
        headlessPort: runtimeEnvironment ? headlessDefault : await resolvePort(headlessDefault),
        safeMode,
        tokenFile: credential.tokenFile,
        token: credential.token,
        cloudKey,
        environment: hubEnvironment(
          {
            path,
            pathToFileURL,
            platform: process.platform,
            arch: process.arch,
            homeDirectory,
            getValidatedRuntimeEnvironment,
          },
          base,
          entry,
          app.isPackaged && process.platform === 'darwin',
        ),
        cwd: checkoutRoot ?? homeDirectory,
      },
      {
        spawn,
        attachElectronBridge: (child) =>
          attachElectronBridge(child, capturePage, notice, (targetPath) => shell.showItemInFolder(targetPath)),
      },
      notice,
      computerUseHost,
      desktopToken,
      undefined,
      clientMetadata,
      cloudAccount ? () => cloudAccount : undefined,
      signal,
      { acquire: acquireBrokerLock, release: releaseBrokerLock },
      (stage) => {
        stampStartup(stage);
        if (stage === 'headless-health-ready') onServerReady();
      },
      {
        onState: (status) => {
          notice(`child-state ${JSON.stringify(status)}`);
          if (status.state === 'Degraded') recovery?.hubDegraded();
        },
      },
    ));
    // One hook per session: it carries the native proof (when present) and, for Po Cloud requests, the launch key.
    const origin = new URL(started.url).origin;
    cockpitOrigin = origin;
    window.webContents.session.webRequest.onBeforeSendHeaders(
      { urls: [`${origin}/*`, `${origin.replace(/^http/u, 'ws')}/*`] },
      (details, callback) => {
        const headers = { ...details.requestHeaders };
        for (const key of Object.keys(headers)) {
          const name = key.toLowerCase();
          if (name === 'x-po-cloud-key' || (desktopToken !== undefined && name === 'x-po-desktop')) delete headers[key];
        }
        if (trustedWindows().some((trusted) => trusted.webContents.id === details.webContentsId)) {
          if (desktopToken !== undefined) headers['x-po-desktop'] = desktopToken;
          if (cloudKey !== undefined && new URL(details.url).pathname.startsWith('/hosts/cloud/'))
            headers['x-po-cloud-key'] = cloudKey;
        }
        callback({ requestHeaders: headers });
      },
    );
    if (cloudAccount) {
      registerCloudHandlers(cloudAccount);
      void cloudAccount
        .restore()
        .catch((error: unknown) => notice(`Po Cloud restore failed: ${String(error)}`))
        .finally(() => {
          // `hub` may not be assigned yet, so tell this hub directly; a cockpit that read status early reads it again.
          started.accountChanged?.();
          tellWindowsCloudChanged();
        });
    }
    hub = {
      ...started,
      stop: async () => {
        try {
          configWatcher?.close();
          await started.stop();
        } finally {
          await credential.cleanup();
        }
      },
    };
    startupComputerUseHost = undefined;
  } catch (error) {
    const cleanup = await Promise.allSettled([
      Promise.resolve().then(() => configWatcher?.close()),
      Promise.resolve().then(() => startedHub?.stop()),
      Promise.resolve().then(() => computerUseHost?.revoke('desktop_startup_failed')),
    ]);
    cleanup.push(...(await Promise.allSettled([credential.cleanup()])));
    if (cleanup.some((result) => result.status === 'rejected')) notice('Desktop startup cleanup did not complete.');
    startupComputerUseHost = undefined;
    throw error;
  }

  if (!window.isDestroyed() && hub !== undefined) showCockpit(window, hub.url, { onNotice: notice });
}

function runDesktopBoundary<A>(operation: () => Promise<A>) {
  return Effect.runPromise(
    Effect.result(
      Effect.tryPromise({
        try: operation,
        catch: (original) => new DesktopLifecycleFailure({ original }),
      }),
    ),
  );
}

// A second launch is already prevented by the single-instance lock.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  // Only the instance that keeps running may rotate the log.
  diagnostics = createDiagnosticsLog(path.join(app.getPath('userData'), 'logs'));
  app.on('second-instance', restoreCockpit);

  app.whenReady().then(
    async () => {
      stampStartup('app-ready');
      registerBridgeHandlers();
      powerMonitor.on('resume', reconnectAfterWake);
      powerMonitor.on('unlock-screen', reconnectAfterWake);
      const starting = runDesktopBoundary(() => start(startupController.signal));
      startup = starting.then(() => undefined);
      try {
        const outcome = await starting;
        if (outcome._tag === 'Success') return;
        const error = outcome.failure.original;
        const message = error instanceof Error ? error.message : String(error);
        if (error !== startupController.signal.reason) notice(message);
        // Only a broken installation gets here: later failures are shown in the window, with a way to recover.
        if (!startupController.signal.aborted) {
          dialog.showErrorBox('Po could not start', message);
          app.quit();
        }
      } finally {
        startup = undefined;
      }
    },
    (error: unknown) => {
      notice(error instanceof Error ? error.message : String(error));
      app.quit();
    },
  );

  app.on('did-become-active', () => {
    if (!stoppingDesktop && startup === undefined && hub !== undefined) {
      restoreOnActivation(quickChatWindow()?.isVisible() === true);
    }
  });

  app.on('activate', () => {
    if (!stoppingDesktop && !restoreCockpit() && hub !== undefined) {
      createMainWindow({
        hubUrl: hub.url,
        preloadPath: path.join(__dirname, 'preload.cjs'),
        onNotice: notice,
      });
    }
  });

  // Do not quit on window-all-closed. The tray and hub outlive the cockpit window.
  app.on('before-quit', (event) => {
    markQuitting();
    destroyQuickChat();
    if (stoppingDesktop) {
      event.preventDefault();
      return;
    }
    const recovering = recovery?.running();
    if (startup === undefined && recovering === undefined && hub === undefined && startupComputerUseHost === undefined)
      return;
    event.preventDefault();
    stoppingDesktop = true;
    startupController.abort();
    void runDesktopBoundary(async () => {
      // Startup reports its own failures; wait for its child cleanup before allowing Electron to exit.
      await startup?.catch(() => undefined);
      await recovering?.catch(() => undefined);
      const stopping = hub;
      const startingHost = startupComputerUseHost;
      hub = undefined;
      startupComputerUseHost = undefined;
      await (stopping?.stop() ?? startingHost?.revoke('desktop_stopping'));
    })
      .then((outcome) => {
        if (outcome._tag === 'Failure') notice(String(outcome.failure.original));
      })
      .catch((error: unknown) => notice(String(error)))
      .finally(() => {
        stoppingDesktop = false;
        app.quit();
      });
  });
}
