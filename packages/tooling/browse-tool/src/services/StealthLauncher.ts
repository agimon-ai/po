/**
 * StealthLauncher
 *
 * DESIGN PATTERNS:
 * - Service pattern for stealth browser launching
 * - No Playwright/CDP - uses native Chrome process spawning
 * - Fully undetectable by bot detection systems
 *
 * CODING STANDARDS:
 * - Use child_process.spawn for Chrome launch
 * - Async/await for all operations
 * - Proper cleanup on process termination
 *
 * AVOID:
 * - Playwright APIs (defeats stealth purpose)
 * - CDP connections
 * - Automation flags
 */

import type { Path } from 'effect';

import type { BrowseOptions } from '../types/index.js';
import { killProcessTree } from '../utils/processTree.js';
import {
  buildProxyArgs,
  createProxyAuthExtension,
  type ProxyAuthExtensionHost,
  type ProxyConfig,
  removeProxyAuthExtension,
} from '../utils/proxyAuthExtension.js';
import { writeTempDirOwner } from '../utils/tempDirCleanup.js';
import type { IBrowserLockManager } from './BrowserLockManager.js';
import { BrowserProcessAdmission, type processCapacity, type SpawnedProcess } from './BrowserProcessAdmission.js';
import type { IPageRegistry } from './PageRegistry.js';
import type { IProfileService } from './ProfileService.js';

/** Prefix of every generated stealth user-data directory. */
export const STEALTH_USER_DATA_PREFIX = 'stealth-chrome-';

export interface StealthLaunchOptions {
  /** Path to Chrome extension directory */
  extensionPath?: string;
  /** Initial URL to navigate to */
  url?: string;
  /** Profile name for persistent user data */
  profileName?: string;
  /** Additional Chrome arguments */
  extraArgs?: string[];
  /** Window size */
  windowSize?: { width: number; height: number };
  /** Proxy configuration for routing traffic through a proxy server */
  proxy?: ProxyConfig;
}

export interface StealthChildProcess extends SpawnedProcess {
  once(event: 'exit', listener: () => void): unknown;
  once(event: 'spawn', listener: () => void): unknown;
  once(event: 'error', listener: (err: Error) => void): unknown;
}

export interface StealthLauncherLogger {
  error(message: string, context?: Record<string, unknown>): void;
}

export interface StealthLauncherHost extends ProxyAuthExtensionHost {
  access(path: string): Promise<void>;
  mkdir(path: string, options: { recursive: boolean; mode: number }): Promise<string | undefined>;
  platform(): string;
  homedir(): string;
  pid(): number;
  env(): Readonly<Record<string, string | undefined>>;
  kill(pid: number, signal?: string | number): void;
  fileURLToPath(url: string): string;
  spawn(
    command: string,
    args: readonly string[],
    options: {
      detached: boolean;
      stdio: ['ignore', 'ignore', 'ignore'];
      env: Readonly<Record<string, string | undefined>>;
    },
  ): StealthChildProcess;
}

export interface StealthBrowserInstance {
  /** Unique browser ID */
  id: string;
  /** Chrome process handle */
  process: StealthChildProcess;
  /** Process ID */
  pid: number;
  /** Registry id of the page this browser was registered with */
  pageId: string;
  /** User data directory path */
  userDataDir: string;
  /** Extension path used */
  extensionPath: string;
  /** Temp directory holding generated proxy credentials, removed on close */
  proxyAuthExtensionDir?: string;
  /** Profile name if specified */
  profileName?: string;
  /** Creation timestamp */
  createdAt: Date;
  /** Timestamp of the last agent activity against this browser, used for idle cleanup */
  lastAccessedAt: Date;
  /** Whether browser is still running */
  isRunning: boolean;
}

export interface IStealthLauncher {
  launch(options?: StealthLaunchOptions): Promise<StealthBrowserInstance>;
  close(browserId: string): Promise<void>;
  closeAll(): Promise<void>;
  getBrowser(id: string): StealthBrowserInstance | undefined;
  listBrowsers(): StealthBrowserInstance[];
  /** Refreshes lastAccessedAt. Returns false when the browser is unknown. */
  touch(browserId: string): boolean;
  findChromePath(): Promise<string | null>;
}

export class StealthLauncher implements IStealthLauncher {
  private browsers: Map<string, StealthBrowserInstance> = new Map();
  private readonly launches = new Set<Promise<StealthBrowserInstance>>();
  private readonly closingBrowsers = new Map<string, Promise<void>>();
  private closingAll?: Promise<void>;
  private disposed = false;
  private browserIdCounter = 0;
  constructor(
    private profileService: IProfileService,
    private pageRegistry: IPageRegistry,
    private lockManager: IBrowserLockManager,
    private readonly options: Pick<BrowseOptions, 'extensionPath'> = {},
    capacity: ReturnType<typeof processCapacity> | undefined,
    private readonly paths: Pick<Path.Path, 'basename' | 'dirname' | 'join' | 'resolve'>,
    private readonly host: StealthLauncherHost,
    private readonly logger?: StealthLauncherLogger,
  ) {
    if (capacity) this.admission = new BrowserProcessAdmission(capacity);
  }
  private readonly admission?: BrowserProcessAdmission;

  /**
   * Find Chrome executable path based on OS
   */
  async findChromePath(): Promise<string | null> {
    const platform = this.host.platform();

    const paths: Record<string, string[]> = {
      darwin: [
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
        `${this.host.homedir()}/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`,
      ],
      win32: [
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        `${this.host.env().LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe`,
      ],
      linux: [
        '/usr/bin/google-chrome',
        '/usr/bin/google-chrome-stable',
        '/usr/bin/chromium',
        '/usr/bin/chromium-browser',
        '/snap/bin/chromium',
      ],
    };

    const candidates = paths[platform] ?? paths.linux;

    for (const chromePath of candidates) {
      if (
        await this.host.access(chromePath).then(
          () => true,
          () => false,
        )
      ) {
        return chromePath;
      }
    }

    return null;
  }

  /**
   * Resolve extension path with multiple fallback strategies
   */
  private async resolveExtensionPath(providedPath?: string): Promise<string> {
    // Explicit or configured path first, then dist/extension of this package,
    // resolved from this module so it never depends on the caller's directory.
    const currentDir = this.paths.dirname(this.host.fileURLToPath(import.meta.url));
    const candidates = [
      providedPath,
      this.options.extensionPath,
      this.paths.resolve(currentDir, '../dist/extension'),
      this.paths.resolve(currentDir, '../../dist/extension'),
    ].filter((candidate): candidate is string => Boolean(candidate));

    for (const candidate of candidates) {
      if (
        await this.host.access(this.paths.join(candidate, 'manifest.json')).then(
          () => true,
          () => false,
        )
      ) {
        return candidate;
      }
    }

    throw new Error('Chrome extension not found. Build the extension first: pnpm build:extension');
  }

  /**
   * Create a user data directory for Chrome
   */
  private async createUserDataDir(profileName?: string): Promise<string> {
    if (profileName) {
      const profileDir = this.paths.join(this.profileService.getProfilesDir(), profileName, 'stealth-user-data');
      await this.host.mkdir(profileDir, { recursive: true, mode: 0o700 });
      return profileDir;
    }

    // mkdtemp rather than a timestamp: two launches in the same millisecond
    // would otherwise share a directory and the second Chrome would refuse to
    // start on the profile's singleton lock.
    const dir = await this.host.mkdtemp(this.paths.join(this.host.tmpdir(), STEALTH_USER_DATA_PREFIX));
    await writeTempDirOwner(dir, this.paths, this.host);
    return dir;
  }

  /**
   * Launch Chrome in stealth mode - no Playwright, no CDP, no automation flags
   */
  /** Prevent new launches after runtime disposal. */
  public markDisposed(): void {
    this.disposed = true;
    this.admission?.stop();
  }

  async launch(options: StealthLaunchOptions = {}): Promise<StealthBrowserInstance> {
    if (this.disposed || this.closingAll) {
      throw new Error('Browsers are shutting down.');
    }
    const launch = this.launchInternal(options);
    this.launches.add(launch);
    try {
      return await launch;
    } finally {
      this.launches.delete(launch);
    }
  }

  private async cleanupTempDirs(
    userDataDir: string | undefined,
    proxyAuthExtensionDir: string | undefined,
    profileName: string | undefined,
  ): Promise<void> {
    await removeProxyAuthExtension(proxyAuthExtensionDir, this.paths, this.host);
    if (!profileName && userDataDir && this.paths.basename(userDataDir).startsWith(STEALTH_USER_DATA_PREFIX)) {
      try {
        await this.host.rm(userDataDir, { recursive: true, force: true });
      } catch (error) {
        this.logger?.error('Failed to remove temporary browser profile after launch failure', { error });
        // Best effort: leftovers with dead owner markers are swept on next startup.
      }
    }
  }

  private async launchInternal(options: StealthLaunchOptions = {}): Promise<StealthBrowserInstance> {
    const chromePath = await this.findChromePath();
    if (!chromePath) {
      throw new Error(
        'Chrome not found. Please install Google Chrome.\n' +
          'macOS: brew install --cask google-chrome\n' +
          'Linux: sudo apt install google-chrome-stable',
      );
    }

    const extensionPath = await this.resolveExtensionPath(options.extensionPath);
    const userDataDir = await this.createUserDataDir(options.profileName);
    let proxyAuthExtensionDir: string | undefined;
    let registered = false;

    try {
      // Check for existing browser session locks before launching
      await this.lockManager.ensureAvailable(userDataDir);

      const browserId = `stealth-browser-${++this.browserIdCounter}`;

      // If proxy auth is needed, generate a temp extension to handle credentials
      const extensionPaths = [extensionPath];
      if (options.proxy?.username && options.proxy?.password) {
        proxyAuthExtensionDir = await createProxyAuthExtension(
          options.proxy.username,
          options.proxy.password,
          this.paths,
          this.host,
        );
        extensionPaths.push(proxyAuthExtensionDir);
      }

      const loadExtensions = extensionPaths.join(',');

      // Build Chrome arguments for maximum stealth
      const args: string[] = [
        // User data directory (required for extension persistence)
        `--user-data-dir=${userDataDir}`,

        // Extension loading
        `--load-extension=${loadExtensions}`,
        `--disable-extensions-except=${loadExtensions}`,

        // Stealth flags - remove all automation indicators
        '--disable-infobars',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-timer-throttling',
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding',
        '--disable-component-update',

        // Remove automation specific flags
        '--disable-features=TranslateUI',
        '--disable-ipc-flooding-protection',
        '--password-store=basic',
        '--use-mock-keychain',

        // Performance and stability
        '--disable-dev-shm-usage',
        '--disable-gpu-sandbox',
        '--silent-debugger-extension-api',

        // Window settings
        ...(options.windowSize
          ? [`--window-size=${options.windowSize.width},${options.windowSize.height}`]
          : ['--window-size=1280,720']),

        // Proxy configuration
        ...(options.proxy ? buildProxyArgs(options.proxy) : []),

        // Start with a specific URL or blank page
        options.url ?? 'about:blank',

        // Additional user-specified args
        ...(options.extraArgs ?? []),
      ];

      // Spawn Chrome process — stdout/stderr set to 'ignore' to prevent
      // buffer backpressure from blocking the Node process
      const hostEnv = this.host.env();
      const startProcess = () =>
        this.host.spawn(chromePath, args, {
          detached: false,
          stdio: ['ignore', 'ignore', 'ignore'],
          env: {
            ...hostEnv,
            DISPLAY: hostEnv.DISPLAY,
          },
        });
      const chromeProcess: StealthChildProcess = this.admission
        ? ((await this.admission.reserveSpawn())(startProcess) as StealthChildProcess)
        : startProcess();

      // Install lifecycle listeners before checking child.pid so early spawn
      // errors are never emitted as unhandled 'error' events.
      let exitedBeforeRegister = false;
      chromeProcess.once('exit', () => {
        if (!registered) {
          exitedBeforeRegister = true;
          return;
        }
        this.handleProcessExit(browserId);
      });
      chromeProcess.once('error', (err) => {
        this.logger?.error(`Chrome process ${browserId} error`, { browserId, error: err });
        if (!registered) {
          exitedBeforeRegister = true;
          return;
        }
        this.handleProcessExit(browserId);
      });

      if (!chromeProcess.pid) {
        throw new Error('Failed to start Chrome process');
      }

      // Register a virtual page entry for this browser (extension mode - no Playwright objects)
      const pageId = this.pageRegistry.registerExtensionPage(browserId);

      const instance: StealthBrowserInstance = {
        id: browserId,
        process: chromeProcess,
        pid: chromeProcess.pid,
        pageId,
        userDataDir,
        extensionPath,
        proxyAuthExtensionDir,
        profileName: options.profileName,
        createdAt: new Date(),
        lastAccessedAt: new Date(),
        isRunning: !exitedBeforeRegister,
      };

      this.browsers.set(browserId, instance);
      registered = true;

      if (exitedBeforeRegister) {
        this.handleProcessExit(browserId);
      }

      return instance;
    } catch (error) {
      if (!registered) {
        await this.cleanupTempDirs(userDataDir, proxyAuthExtensionDir, options.profileName);
      }
      throw error;
    }
  }

  /** Forget an instance whose Chrome process is gone, releasing its artifacts. */
  private handleProcessExit(browserId: string): void {
    const instance = this.browsers.get(browserId);
    if (!instance) {
      return;
    }

    instance.isRunning = false;
    this.browsers.delete(browserId);
    void this.cleanupInstanceArtifacts(instance).catch((error: unknown) => {
      this.logger?.error('Stealth browser artifact cleanup failed', { browserId, error });
    });
  }

  /** Remove the registry entry and temp directories belonging to an instance. */
  private async cleanupInstanceArtifacts(instance: StealthBrowserInstance): Promise<void> {
    this.pageRegistry.remove(instance.pageId);
    await removeProxyAuthExtension(instance.proxyAuthExtensionDir, this.paths, this.host);

    // Named profiles live outside tmp and must survive; only generated
    // directories are removed.
    const isGeneratedUserDataDir =
      !instance.profileName && this.paths.basename(instance.userDataDir).startsWith(STEALTH_USER_DATA_PREFIX);
    if (!isGeneratedUserDataDir) {
      return;
    }

    try {
      await this.host.rm(instance.userDataDir, { recursive: true, force: true });
    } catch (error) {
      this.logger?.error('Failed to remove temporary browser profile after close', { error });
      // Best effort: leftovers are swept by age on the next daemon start.
    }
  }

  /**
   * Close a specific browser instance
   */
  async close(browserId: string): Promise<void> {
    const existing = this.closingBrowsers.get(browserId);
    if (existing) {
      return existing;
    }
    const closing = this.closeInternal(browserId).finally(() => {
      if (this.closingBrowsers.get(browserId) === closing) {
        this.closingBrowsers.delete(browserId);
      }
    });
    this.closingBrowsers.set(browserId, closing);
    return closing;
  }

  private async closeInternal(browserId: string): Promise<void> {
    const instance = this.browsers.get(browserId);
    if (!instance) {
      return;
    }

    if (instance.isRunning && instance.pid) {
      // Kill entire process tree to ensure Chrome helper processes
      // (GPU, renderer) are also terminated. Without tree kill,
      // child processes survive and the Chrome icon lingers in the macOS dock.
      await killProcessTree(instance.pid, undefined, undefined, (p, s) => this.host.kill(p, s));
    }

    instance.isRunning = false;
    this.browsers.delete(browserId);
    await this.cleanupInstanceArtifacts(instance);
  }

  /**
   * Close all browser instances
   */
  async closeAll(): Promise<void> {
    if (this.closingAll) {
      return this.closingAll;
    }
    this.admission?.stop();
    const closing = (async () => {
      await Promise.allSettled(this.launches);
      const closePromises = Array.from(this.browsers.keys()).map((id) => this.close(id));
      await Promise.all(closePromises);
    })();
    this.closingAll = closing;
    try {
      await closing;
    } finally {
      this.closingAll = undefined;
      if (!this.disposed) this.admission?.reopen();
    }
  }

  /**
   * Get a browser instance by ID
   */
  getBrowser(id: string): StealthBrowserInstance | undefined {
    return this.browsers.get(id);
  }

  /**
   * List all active browser instances
   */
  listBrowsers(): StealthBrowserInstance[] {
    return Array.from(this.browsers.values()).filter((b) => b.isRunning);
  }

  /**
   * Refreshes the idle timestamp for a stealth browser.
   */
  touch(browserId: string): boolean {
    const instance = this.browsers.get(browserId);
    if (!instance) {
      return false;
    }

    instance.lastAccessedAt = new Date();
    return true;
  }
}
