/**
 * BrowserService
 *
 * DESIGN PATTERNS:
 * - Service pattern for business logic encapsulation
 * - Constructor injection; createBrowseRuntime wires the instances
 * - Single responsibility principle
 *
 * CODING STANDARDS:
 * - Use async/await for asynchronous operations
 * - Throw descriptive errors for error cases
 * - Keep methods focused and well-named
 *
 * AVOID:
 * - Mixing concerns (keep focused on browser lifecycle)
 * - Direct tool implementation (services should be tool-agnostic)
 */

import { Cause, Deferred, Effect, Exit, Path, Result } from 'effect';
import { Base64, Hex } from 'effect/encoding';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
import type { Browser, BrowserContext, Page } from 'playwright';

import chromeForTestingConfig from '../config/chrome-for-testing.json';
import cloakBrowserConfig from '../config/cloakbrowser.json';
import { DEFAULT_TOOL_TIMEOUT_MS } from '../constants/timeouts.js';
import {
  BrowserLaunchBusyError,
  RecordingAdmissionError,
  RecordingStorageError,
} from '../dataTypes/browserServiceErrors.js';
import { BrowserSessionConflictError } from '../dataTypes/BrowserSessionConflictError.js';
import { RecordingSinkError } from '../dataTypes/RecordingSinkError.js';
import type { BrowseOptions, BrowseVmDockerOptions } from '../types/index.js';
import { closePageWithinDeadline } from '../utils/closePage.js';
import {
  type DockerChromeForTestingHost,
  ensureCloakBrowserImageAvailable,
  ensureManagedDockerChromeForTestingImageAvailable,
} from '../utils/dockerChromeForTesting.js';
import { environmentPartitionSegment } from '../utils/environmentPartition.js';
import { installFilePickerGuard } from '../utils/filePickerGuard.js';
import { currentEnvironmentId } from '../utils/ownerContext.js';
import { browserOutputDirectory, getCurrentOwnerId, runWithOwner } from '../utils/ownerContext.js';
import { killProcessTree } from '../utils/processTree.js';
import {
  buildProxyArgs,
  createProxyAuthExtension,
  type ProxyAuthExtensionHost,
  type ProxyConfig,
  removeProxyAuthExtension,
} from '../utils/proxyAuthExtension.js';
import { CLOAK_USER_DATA_PREFIX, type TempDirOwnerFs, writeTempDirOwner } from '../utils/tempDirCleanup.js';
import { type BrowserLifecycleService, type GenerationHandle, makeBrowserLifecycle } from './BrowserLifecycle.js';
import type { IBrowserLockManager } from './BrowserLockManager.js';
import { BrowserProcessAdmission, type processCapacity, type SpawnedProcess } from './BrowserProcessAdmission.js';
import type { BrowserProcessRegistry } from './BrowserProcessRegistry.js';
import type { IChromeForTestingService } from './ChromeForTestingService.js';
import { shouldCleanupRecorderPageAfterStop } from './ChromeForTestingService.js';
import type { IExtensionSessionRegistry } from './ExtensionSessionRegistry.js';
import type { ExtensionTaskQueue, ExtensionTaskResult } from './ExtensionTaskQueue.js';
import type { IPageMonitorService } from './PageMonitorService.js';
import type { IPageRegistry } from './PageRegistry.js';
import { ProfileService, type BrowserProfile, type IProfileService } from './ProfileService.js';
import {
  DEFAULT_MAX_OUTPUT_BYTES,
  makeRecordingSink,
  type RecordingSinkHandle,
  type RecordingSinkStorage,
} from './RecordingSink.js';
import type { ITelemetryService } from './TelemetryService.js';
import type { WebSocketHub } from './WebSocketHub.js';

/** How long a pool process whose close failed waits before the next attempt. */
const SHARED_BROWSER_CLOSE_RETRY_MS = 60_000;
/** How long a process Po started may take to disappear after it was closed or killed. */
const PROCESS_EXIT_TIMEOUT_MS = 5_000;
const PROCESS_EXIT_POLL_MS = 50;
/** How long one owner page may take to close on release before it is dropped instead. */
const OWNER_PAGE_CLOSE_TIMEOUT_MS = 5_000;
const ANONYMOUS_EXTENSION_DIR_PREFIX = 'extension-chrome-';

interface SharedBrowser {
  pending: Promise<Browser>;
  leases: number;
  timer?: ReturnType<typeof setTimeout>;
  closing?: Promise<void>;
  generation?: GenerationHandle<Browser>;
}

const DEFAULT_VM_DOCKER_IMAGE = chromeForTestingConfig.dockerImage;
const DEFAULT_VM_DOCKER_BROWSER_BINARY = chromeForTestingConfig.dockerBrowserBinary;
const CLOAKBROWSER_DOCKER_IMAGE = cloakBrowserConfig.dockerImage;
const CLOAKBROWSER_DOCKER_BROWSER_BINARY = cloakBrowserConfig.dockerBrowserBinary;
const DEFAULT_VM_DOCKER_EXTENSION_PATH = '/vm/extensions/playwright';
const DEFAULT_VM_DOCKER_USER_DATA_DIR = '/vm/user-data';
const DEFAULT_VM_DOCKER_SHM_SIZE = '2g';
const DEFAULT_VM_DOCKER_RUNTIME_DIR = '/tmp/runtime-browse';
const DEFAULT_VM_BROWSER_WINDOW_SIZE = '1920,1080';
const DEFAULT_VM_XVFB_SCREEN_SIZE = '1920x1080x24';
const EXTENSION_STARTUP_TIMEOUT_MS = 5000;
const EXTENSION_STARTUP_GRACE_TIMEOUT_MS = 5000;
const DOCKER_EXTENSION_STARTUP_TIMEOUT_MS = 12000;
const DOCKER_EXTENSION_STARTUP_GRACE_TIMEOUT_MS = 8000;
const EXTENSION_READY_STABILITY_MS = 1500;
const EXTENSION_STARTUP_POLL_INTERVAL_MS = 100;
const PROCESS_OUTPUT_CAPTURE_LIMIT = 32 * 1024;
const EXTENSION_LAUNCH_MAX_ATTEMPTS = 3;
const EXTENSION_LAUNCH_RETRY_DELAY_MS = 250;
const DOCKER_RETRY_CLEANUP_DELAY_MS = 250;
const EXTENSION_RECORDING_FINALIZE_TIMEOUT_MS = 1500;
const EXTENSION_RECORDING_ARTIFACT_WAIT_MS = 4000;
const EXTENSION_RECORDING_ARTIFACT_POLL_MS = 100;
const SESSION_RESTORE_ARTIFACT_NAMES = ['Current Session', 'Current Tabs', 'Last Session', 'Last Tabs', 'Sessions'];
const SESSION_RESTORE_PROFILE_DIRS = ['Default', 'Guest Profile', 'System Profile'] as const;

/** Headed windows need a display; only Linux can lack one (macOS and Windows always have it). */
export function hasDisplay(platform: string, env: Readonly<Record<string, string | undefined>>): boolean {
  return platform !== 'linux' || Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', textEncoder.encode(value));
  return Hex.encode(new Uint8Array(digest));
}

/** Hashed so the identity of a credentialed proxy never shows up in diagnostics. */
async function launchIdentityOf(
  browserType: string,
  proxy: ProxyConfig | undefined,
  identity?: LaunchIdentity,
): Promise<string> {
  return sha256Hex(
    JSON.stringify([
      browserType,
      proxy ? [proxy.server, proxy.username, proxy.password, proxy.bypass] : null,
      // Unset fields drop out, so an identity of only undefined fields matches none.
      identity ?? {},
    ]),
  );
}

/** CloakBrowser flags for a launch identity's fingerprint; later flags override the defaults. */
function fingerprintArgs(identity: LaunchIdentity | undefined): string[] {
  const fingerprint = identity?.fingerprint;
  return [
    ...(fingerprint?.platform ? [`--fingerprint-platform=${fingerprint.platform}`] : []),
    ...(fingerprint?.seed !== undefined ? [`--fingerprint=${fingerprint.seed}`] : []),
  ];
}

/**
 * Result of launching a browser in extension mode (no Playwright/CDP)
 * Extension mode spawns Chrome directly for bot-detection-free automation
 */
export interface BrowserChildProcessStream {
  on(event: 'data', listener: (chunk: unknown) => void): unknown;
}

export interface BrowserChildProcess extends SpawnedProcess {
  readonly pid?: number | undefined;
  readonly stdout?: BrowserChildProcessStream | null | undefined;
  readonly stderr?: BrowserChildProcessStream | null | undefined;
  on(event: 'exit', listener: (code: number | null, signal: string | null) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  once(event: 'exit', listener: (code: number | null, signal: string | null) => void): unknown;
  once(event: 'spawn', listener: () => void): unknown;
  once(event: 'error', listener: (error: Error) => void): unknown;
}

export interface BrowserServiceHost extends ProxyAuthExtensionHost, TempDirOwnerFs {
  access(path: string): Promise<void>;
  appendFile(path: string, data: Uint8Array): Promise<void>;
  chmod(path: string, mode: number): Promise<void>;
  mkdir(path: string, options?: { readonly recursive?: boolean; readonly mode?: number }): Promise<string | undefined>;
  mkdtemp(prefix: string): Promise<string>;
  readdir(
    path: string,
    options: { readonly withFileTypes: true },
  ): Promise<readonly { readonly name: string; isDirectory(): boolean }[]>;
  readFile(path: string, encoding: 'utf8'): Promise<string>;
  readFile(path: string): Promise<Uint8Array>;
  rename(oldPath: string, newPath: string): Promise<void>;
  rm(path: string, options?: { readonly recursive?: boolean; readonly force?: boolean }): Promise<void>;
  stat(path: string): Promise<{ readonly size: number; isFile(): boolean }>;
  writeFile(path: string, data: string | Uint8Array, options?: 'utf8' | { readonly mode?: number }): Promise<void>;
  tmpdir(): string;
  homedir(): string;
  platform(): string;
  pid(): number;
  env(): Readonly<Record<string, string | undefined>>;
  getuid?(): number;
  kill(pid: number, signal?: string | number): void;
  fileURLToPath(url: string | URL): string;
  sha256Hex(value: string): string;
  spawn(
    command: string,
    args: readonly string[],
    options: {
      readonly detached: boolean;
      readonly stdio: ['ignore', 'pipe', 'pipe'];
      readonly env: Readonly<Record<string, string | undefined>>;
    },
  ): BrowserChildProcess;
  getParentPid(pid: number): Promise<number | null>;
}

export interface ExtensionBrowserLaunchResult {
  /** Browser instance */
  browserInstance: BrowserInstance;
  /** Virtual page ID for tracking */
  pageId: string;
  /** Chrome process handle */
  process: BrowserChildProcess;
}

/**
 * Execution mode for browser automation
 * - 'playwright': Uses Playwright APIs for browser control
 * - 'extension': Delegates to Chrome extension for bot-detection-free automation
 * - 'vm': Launches Chrome in an isolated runtime (for example via Docker)
 */
export type BrowserMode = 'playwright' | 'extension' | 'vm';

export interface VideoRecordingOptions {
  /** Directory to save video files */
  dir: string;
  /** Video dimensions (defaults to viewport size) */
  size?: { width: number; height: number };
}

function createFsRecordingSinkStorage(
  paths: Pick<Path.Path, 'dirname'>,
  host: Pick<BrowserServiceHost, 'mkdir' | 'appendFile' | 'rename' | 'rm'>,
): RecordingSinkStorage<RecordingStorageError> {
  return {
    append: (tempPath, chunk) =>
      Effect.tryPromise({
        try: async () => {
          await host.mkdir(paths.dirname(tempPath), { recursive: true });
          await host.appendFile(tempPath, chunk);
        },
        catch: (cause) => new RecordingStorageError({ cause }),
      }),
    commit: (tempPath, outputPath) =>
      Effect.tryPromise({
        try: async () => {
          await host.mkdir(paths.dirname(outputPath), { recursive: true });
          await host.rename(tempPath, outputPath);
        },
        catch: (cause) => new RecordingStorageError({ cause }),
      }),
    remove: (tempPath) =>
      Effect.tryPromise({
        try: async () => {
          await host.rm(tempPath, { force: true });
        },
        catch: (cause) => new RecordingStorageError({ cause }),
      }),
  };
}

interface ExtensionRecordingSession {
  pageId: string;
  outputPath: string;
  chunkPath: string;
  active: boolean;
  chunkCount: number;
  chunkBytes: number;
  sink: RecordingSinkHandle;
  finalized: boolean;
  startPromise?: Promise<void>;
  finalizePromise?: Promise<void>;
  stopPromise?: Promise<{ outputPath: string; fileSizeBytes: number; videoBase64?: string }>;
  chunkWrites?: Promise<void>;
}

/** Per-launch browser identity. Each set field overrides the stored profile for this launch. */
export interface LaunchIdentity {
  /** IANA timezone, e.g. "America/Chicago" */
  timezone?: string;
  /** BCP 47 locale, e.g. "en-US" */
  locale?: string;
  /** Cloak engine: derive timezone and locale from the proxy exit IP; explicit values win */
  geoip?: boolean;
  /** Cloak engine: enable human-like mouse, keyboard and scroll behavior */
  humanize?: boolean;
  /** Cloak engine: human behavior preset when humanize is enabled */
  humanPreset?: 'default' | 'careful';
  fingerprint?: {
    /** Operating system the cloak fingerprint reports */
    platform?: 'windows' | 'macos';
    /** Fixed cloak fingerprint seed; otherwise the profile keeps the seed it was first given */
    seed?: number;
    /** Require the cloak engine: never fall back to a browser without fingerprint protection */
    required?: boolean;
  };
}

export interface LaunchOptions {
  /** Profile name from the profile catalog */
  profileName?: string;
  /** Optional explicit browser ID */
  browserId?: string;
  /** Browser type to launch */
  browserType?: 'chromium' | 'firefox' | 'webkit';
  /** Run browser in headless mode */
  headless?: boolean;
  /** Callback when page is closed */
  onPageClose?: (pageId: string) => void;
  /** Base URL for relative navigation (e.g., page.goto('/')) */
  baseURL?: string;
  /** Video recording options. If provided, video will be recorded for all pages */
  recordVideo?: VideoRecordingOptions;
  /** Proxy configuration for routing traffic through a proxy server */
  proxy?: ProxyConfig;
  /** Browser identity for this launch, overriding the stored profile's settings */
  identity?: LaunchIdentity;
}

export interface BrowserInstance {
  /** Unique browser instance ID */
  id: string;
  /** Execution mode for this browser instance */
  mode: BrowserMode;
  /** Playwright Browser instance (undefined for extension mode) */
  browser?: Browser;
  /** Browser context (undefined for extension mode) */
  context?: BrowserContext;
  /** Profile name used */
  profileName?: string;
  /** Stable environment ID bound when this browser launched. */
  environmentId?: string;
  /** All page IDs in this browser */
  pageIds: Set<string>;
  /** Current page ID (default for operations) */
  currentPageId: string | null;
  /** Chrome process PID, observed for liveness even when another server owns it. */
  pid?: number;
  /** Attached process, never ours to terminate or clean up. */
  externalProcess?: boolean;
  /** Extension user data directory for managed Chrome processes */
  userDataDir?: string;
  /** Temp directory holding generated proxy credentials, removed on close */
  proxyAuthExtensionDir?: string;
  /** Creation timestamp */
  createdAt: Date;
  /** Last activity timestamp (updated on tool execution) */
  lastAccessedAt: Date;
  /** Whether this browser was created by a spec run (uses shorter idle timeout) */
  specOrigin?: boolean;
  /** Active extension-mode recording session bound to the initial page */
  extensionRecording?: ExtensionRecordingSession;
  /** Set for CloakBrowser persistent contexts; they have no Browser object and keep state in user-data. */
  engine?: 'cloak';
  /** Resolved headless flag for Playwright launches. */
  headless?: boolean;
  /** Hash of the browser type and proxy a Playwright launch used; reuse requires the same one. */
  launchIdentity?: string;
  strictChromeForTesting?: boolean;
  /** Owners that registered a page in this browser, read when it goes away unexpectedly. */
  ownerIds?: Set<string>;
}

/** A browser that went away without browse-tool closing it. */
export interface BrowserCrashRecord {
  browserId: string;
  profileName?: string;
  headless?: boolean;
  ownerIds: string[];
  /** Epoch ms when the browser went away. */
  at: number;
}

export interface BrowserLaunchResult {
  /** Browser instance */
  browserInstance: BrowserInstance;
  /** Initial page ID */
  pageId: string;
  /** Initial Playwright Page */
  page: Page;
  /** Set when the launch did not get the engine it asked for, so the caller can say so. */
  warning?: string;
}

export type VmDockerBrowserType = 'cloakbrowser' | 'chrome-for-testing';

export interface LaunchWithExtensionOptions {
  strictChromeForTesting?: boolean;
  /** Optional command override to launch browser process */
  command?: string;
  /** Docker browser runtime for vm mode: 'cloakbrowser' (default) or 'chrome-for-testing' */
  vmDockerBrowser?: VmDockerBrowserType;
  /** Optional command arguments when using command override */
  commandArgs?: string[];
  /** Path to the extension directory */
  extensionPath?: string;
  /** Run browser in headless mode (note: extensions require headed mode) */
  headless?: boolean;
  /** Optional URL to navigate to after launch */
  url?: string;
  /** Builds the launch URL from the final browser id, called only when a Chrome is actually spawned. */
  bootstrapUrl?: (browserId: string) => string;
  /** Opened in a new tab when the launch reuses a running browser. */
  navigateUrl?: string;
  /** Join this runtime's one shared anonymous extension Chrome instead of spawning a fresh one. */
  shared?: boolean;
  /** Base URL for relative navigation */
  baseURL?: string;
  /** Profile name to use for browser settings and persistent storage */
  profileName?: string;
  /** Video recording options. If provided, video will be recorded for all pages */
  recordVideo?: VideoRecordingOptions;
  /**
   * Use Playwright's bundled Chromium instead of system Chrome.
   * Chromium supports --load-extension flag, but may be more detectable.
   * Default: false (uses system Chrome which requires pre-installed extension)
   */
  useChromium?: boolean;
  /** Optional explicit browser ID */
  browserId?: string;
  /** Optional delay before returning after launch (ms) */
  startupDelayMs?: number;
  /** Browser mode for this launch path */
  mode?: BrowserMode;
  /** Proxy configuration for routing traffic through a proxy server */
  proxy?: ProxyConfig;
  /** Extra Docker run arguments for vm Docker runtime (e.g., ['-p','5901:5900']) */
  dockerRunArgs?: string[];
  /** Extra Docker environment variables for vm Docker runtime */
  dockerEnv?: Record<string, string>;
  /** Enable built-in VNC/noVNC services for Docker vm runtime */
  dockerEnableVnc?: boolean;
}

interface DockerLaunchConfig {
  image: string;
  browserBinary: string;
  platform?: string;
  extensionPathInContainer: string;
  userDataDirInContainer: string;
}

type ResolvedVmRuntime =
  | {
      kind: 'host';
      command: string;
      extensionPath: string;
      userDataDir: string;
    }
  | {
      kind: 'docker';
      command: 'docker';
      extensionPath: string;
      userDataDir: string;
      docker: DockerLaunchConfig;
    };

/** What happened when a browser's last page closed. */
export interface LastPageCloseOutcome {
  /** Whether profile storage state was captured before the page went away. */
  profileStateSaved: boolean;
  /** Whether the browser itself was closed, as opposed to kept for reuse. */
  browserClosed: boolean;
}

export interface IBrowserService {
  /** Return an unclaimed tab to the host when post-launch navigation fails. */
  abandonLaunch?: (browser: BrowserInstance, pageId: string) => Promise<void>;
  launch(options?: LaunchOptions): Promise<BrowserLaunchResult>;
  launchWithExtension(options?: LaunchWithExtensionOptions): Promise<ExtensionBrowserLaunchResult>;
  newPage(browserId: string, onClose?: (pageId: string) => void): Promise<{ pageId: string; page: Page }>;
  getBrowser(id: string): BrowserInstance | undefined;
  /** Get browser instance by profile name (optionally scoped to an environment ID). */
  getBrowserByProfile(profileName: string, environmentId?: string): BrowserInstance | undefined;
  getDefaultBrowser(): BrowserInstance | undefined;
  getOrCreateDefaultBrowser(options?: LaunchOptions): Promise<BrowserInstance>;
  setCurrentPage(browserId: string, pageId: string): void;
  closeBrowser(id: string): Promise<void>;
  /**
   * Apply the last-page-closed policy for a browser: save profile state and keep
   * a profile browser open for reuse, otherwise close it. Safe to call more than
   * once — concurrent callers share one run.
   */
  handleLastPageClosed(browserId: string): Promise<LastPageCloseOutcome>;
  /** Open a tab in an extension or vm browser; a failed open on an empty browser applies the last-page policy. */
  openExtensionPage(
    browserId: string,
    url?: string,
    setAsCurrent?: boolean,
  ): Promise<{ pageId: string; url: string; title: string }>;
  /** Close an extension or vm tab once the extension acknowledges it; the last tab closes the browser. */
  closeExtensionPage(pageId: string, timeoutMs?: number): Promise<LastPageCloseOutcome>;
  closeAll(): Promise<void>;
  listBrowsers(): BrowserInstance[];
  /** Browsers that went away without browse-tool closing them in the last 10 minutes. */
  listRecentCrashes(): BrowserCrashRecord[];
  /** Update lastAccessedAt timestamp for a browser */
  touchBrowser(id: string): void;
  /** Update lastAccessedAt for a browser and optional page */
  recordBrowserActivity(browserId: string, pageId?: string): boolean;
  /** Register an externally-launched Playwright browser so it participates in lifecycle management */
  registerExternalBrowser(browser: Browser): string;
  /** Register a virtual browser for extension mode */
  registerExtensionBrowser(): string;
  /** Register an extension browser with a specific ID (for WebSocket connections) */
  registerExtensionBrowserWithId(browserId: string): void;
  /** Start an initialized extension-mode recording when the target page becomes active for tool execution */
  ensureExtensionRecordingActive(browserId: string, pageId: string): Promise<void>;
  /** Initialize and start an extension-mode recording for a page, optionally writing to a specific path */
  startPageRecording(browserId: string, pageId: string, outputPath?: string): Promise<{ outputPath: string }>;
  /** Finalize an active extension-mode recording for a browser or specific page */
  finalizeExtensionRecording(browserId: string, pageId?: string): Promise<void>;
  /** Stop an extension-mode recording and return the persisted artifact path */
  stopPageRecording(
    browserId: string,
    pageId?: string,
    options?: { includeBase64?: boolean },
  ): Promise<{ outputPath: string; fileSizeBytes: number; videoBase64?: string }>;
  /** Persist an uploaded extension recording artifact for a browser */
  persistExtensionRecordingArtifact(browserId: string, videoBase64?: string): Promise<boolean>;
  /** Persist a streamed extension recording chunk for a browser */
  persistExtensionRecordingChunk(
    browserId: string,
    chunkBase64: string,
  ): Promise<{ chunkBytes: number; totalBytes: number; chunkCount: number } | null>;
}

export class BrowserService implements IBrowserService {
  private readonly dockerVmAliases = new Set([
    'docker',
    'docker-vm',
    'docker-chromium',
    'docker-chrome-testing',
    'docker-cloakbrowser',
  ]);

  private static readonly MAX_ACTIVE_BROWSERS = 15;
  private static readonly MAX_PAGES_PER_BROWSER = 15;
  private static readonly MAX_ACTIVE_RECORDINGS = 2;
  private static readonly CRASH_RECORD_TTL_MS = 10 * 60_000;
  private static chromeForTestingLaunchQueue: Promise<void> = Promise.resolve();

  // The wrapper shares one signed binary cache across profiles. Join only an in-flight
  // refresh, never cache a failure or pin a version for the lifetime of this host.
  private static cloakRefresh?: Effect.Effect<void, Cause.UnknownError>;
  private static refreshCloak(ensureBinary: () => Promise<string>) {
    return Effect.suspend(() => {
      BrowserService.cloakRefresh ??= Effect.runSync(
        Effect.cached(
          Effect.tryPromise({ try: () => ensureBinary(), catch: (cause) => new Cause.UnknownError(cause) }).pipe(
            Effect.asVoid,
            Effect.ensuring(
              Effect.sync(() => {
                BrowserService.cloakRefresh = undefined;
              }),
            ),
          ),
        ),
      );
      return BrowserService.cloakRefresh;
    });
  }
  private browsers: Map<string, BrowserInstance> = new Map();
  private readonly sharedBrowsers = new Map<string, SharedBrowser>();
  private readonly sharedBrowserReleases = new Map<string, () => Promise<void>>();
  /** Effect generation lifecycle state machine backing launch coalescing, fencing, and shutdown. */
  private readonly lifecycle: BrowserLifecycleService = Effect.runSync(makeBrowserLifecycle());
  /** Generation handle bound to each BrowserInstance (kept outside the public BrowserInstance shape). */
  private readonly instanceGenerations = new WeakMap<BrowserInstance, GenerationHandle>();
  private readonly launches = new Set<Promise<unknown>>();
  private readonly reservedBrowserIds = new Set<string>();
  private closingAll?: Promise<void>;
  private disposed = false;
  private readonly failedLaunches = new Set<string>();
  private closingExtensionRecordings: Map<string, ExtensionRecordingSession> = new Map();
  /** Maps (environmentId, profileName) keys to browser IDs for smart browser reuse */
  private profileToBrowserId: Map<string, string> = new Map();
  /** Cached environment-partitioned ProfileService instances when base profileService is unpartitioned. */
  private readonly partitionedProfiles = new Map<string, ProfileService>();
  /** Full closes currently in flight, so duplicate full closes join the same promise. */
  private closingBrowsers: Map<string, Promise<void>> = new Map();
  /** Owner-scoped page releases currently in flight, isolated from full closes and other owners. */
  private readonly ownerReleasingBrowsers: Map<string, Promise<void>> = new Map();
  private crashRecords: BrowserCrashRecord[] = [];
  /** A mounted host owns final release, including while a launch has not returned its tab yet. */
  hostHolds?: (id: string) => boolean;
  abandonLaunch?: IBrowserService['abandonLaunch'];
  private lastPageCloseHandling: Map<string, Promise<LastPageCloseOutcome>> = new Map();
  private readonly profileStateSaves = new WeakMap<BrowserInstance, Promise<boolean>>();
  private browserIdCounter = 0;
  /** Per-profile launch serialization tails — prevents concurrent launches from racing on the same profile. */
  private profileLaunchTails: Map<string, Promise<void>> = new Map();
  private static readonly DEFAULT_PROFILE_LAUNCH_TIMEOUT_MS = 120_000;

  constructor(
    private profileService: IProfileService,
    private pageRegistry: IPageRegistry,
    private lockManager: IBrowserLockManager,
    private chromeForTesting: IChromeForTestingService,
    private readonly pageMonitor: IPageMonitorService | undefined,
    private readonly webSocketHub: WebSocketHub | undefined,
    private readonly extensionSessionRegistry: IExtensionSessionRegistry | undefined,
    private readonly extensionTaskQueue: ExtensionTaskQueue | undefined,
    private readonly browserProcessRegistry: BrowserProcessRegistry | undefined,
    private readonly options: BrowseOptions,
    capacity: ReturnType<typeof processCapacity> | undefined,
    private readonly paths: Pick<
      Path.Path,
      'basename' | 'dirname' | 'isAbsolute' | 'join' | 'relative' | 'resolve' | 'sep'
    >,
    private readonly dockerHost: DockerChromeForTestingHost | undefined,
    private readonly host: BrowserServiceHost,
    private readonly logger?: Pick<ITelemetryService, 'log'>,
  ) {
    if (capacity) this.admission = new BrowserProcessAdmission(capacity);
  }
  private readonly admission?: BrowserProcessAdmission;

  /**
   * Gets a browser instance by profile name.
   * Enables smart browser reuse - same profile returns same browser.
   * Validates that the browser is still connected before returning.
   */
  private effectiveEnvironmentId(environmentId?: string): string | undefined {
    return this.profileService.environmentId ?? environmentId ?? currentEnvironmentId();
  }

  private profileBrowserKey(profileName: string, environmentId?: string): string {
    const effective = this.effectiveEnvironmentId(environmentId);
    return effective === undefined ? profileName : `${environmentPartitionSegment(effective)}\0${profileName}`;
  }

  private activeProfileService(environmentId?: string): IProfileService {
    if (this.profileService.environmentId !== undefined) return this.profileService;
    const effective = environmentId ?? currentEnvironmentId();
    if (effective === undefined) return this.profileService;
    const segment = environmentPartitionSegment(effective);
    const cacheKey = `${this.profileService.getProfilesDir()}\0${segment}`;
    let cached = this.partitionedProfiles.get(cacheKey);
    if (!cached) {
      cached = new ProfileService(
        {
          profilesDirectory: this.profileService.getProfilesDir(),
          strictStorage: this.profileService.strictStorage,
          environmentId: effective,
        },
        this.paths,
      );
      this.partitionedProfiles.set(cacheKey, cached);
    }
    return cached;
  }

  getBrowserByProfile(profileName: string, environmentId?: string): BrowserInstance | undefined {
    const effective = this.effectiveEnvironmentId(environmentId);
    const key = this.profileBrowserKey(profileName, effective);
    const browserId = this.profileToBrowserId.get(key);
    if (browserId) {
      const browser = this.browsers.get(browserId);
      // Verify browser is still valid and connected
      if (browser) {
        // Check if browser/context is still alive
        const isAlive = this.isBrowserAlive(browser);
        if (isAlive) {
          return browser;
        }
        // Browser is dead - clean up stale references
        this.cleanupStaleBrowser(browserId, profileName, browser.environmentId ?? effective);
      } else {
        // Clean up stale mapping
        this.profileToBrowserId.delete(key);
      }
    }
    return undefined;
  }

  /**
   * Launches a new browser instance with optional profile.
   * If a browser with the same profile already exists, creates a new page in it instead.
   */
  /** Prevent new launches after runtime disposal. */
  public markDisposed(): void {
    this.disposed = true;
    this.lifecycle.markDisposedSync();
    this.admission?.stop();
  }

  async launch(options: LaunchOptions = {}): Promise<BrowserLaunchResult> {
    if (this.disposed || this.closingAll) throw new Error('Browsers are shutting down.');
    const launch = options.profileName
      ? this.withProfileLaunchLock(options.profileName, () => this.launchInternal(options))
      : this.launchInternal(options);
    this.launches.add(launch);
    try {
      return await launch;
    } finally {
      this.launches.delete(launch);
    }
  }

  private async launchInternal(options: LaunchOptions = {}): Promise<BrowserLaunchResult> {
    const {
      profileName,
      browserType = 'chromium',
      onPageClose,
      proxy,
      identity,
      browserId: requestedBrowserId,
    } = options;
    const fingerprintRequired = identity?.fingerprint?.required === true;
    if (fingerprintRequired && browserType !== 'chromium') {
      throw new Error('A required fingerprint needs the chromium browser type.');
    }

    // Smart browser reuse: check if browser already exists for this profile
    const launchIdentity = await launchIdentityOf(browserType, proxy, identity);
    if (profileName) {
      const failedId = this.profileToBrowserId.get(this.profileBrowserKey(profileName));
      if (failedId && this.failedLaunches.has(failedId)) await this.closeBrowser(failedId);
      const existingBrowser = this.getBrowserByProfile(profileName);
      if (existingBrowser) {
        // A different engine, proxy or launch identity would silently run this launch under another identity.
        if (existingBrowser.mode !== 'playwright' || existingBrowser.launchIdentity !== launchIdentity) {
          throw new Error(
            `Browser for profile "${profileName}" is already running with a different mode, browser type, proxy or identity. Close it before launching with these settings.`,
          );
        }
        // Reuse existing browser - create new page instead of new browser
        const { pageId, page } = await this.newPage(existingBrowser.id, onPageClose);
        return { browserInstance: existingBrowser, pageId, page };
      }
    }

    // Enforce browser limit before launching
    await this.enforceMaxBrowserLimit();

    // Use profile name as browser ID if available for easier identification
    const browserId = requestedBrowserId
      ? requestedBrowserId
      : profileName
        ? this.effectiveEnvironmentId() !== undefined
          ? `browser-${environmentPartitionSegment(this.effectiveEnvironmentId()!)}-${profileName}`
          : `browser-${profileName}`
        : `browser-${++this.browserIdCounter}`;
    if (this.browsers.has(browserId) || this.reservedBrowserIds.has(browserId)) {
      throw new Error(`Browser ID "${browserId}" is already in use`);
    }
    const lifecycleKey = `instance\0${this.effectiveEnvironmentId() !== undefined ? environmentPartitionSegment(this.effectiveEnvironmentId()!) : ''}\0${browserId}`;
    const generation = this.lifecycle.reserveSync({ key: lifecycleKey, browserId });
    generation.beginLaunch();
    this.reservedBrowserIds.add(browserId);
    try {
      return await this.launchInternalReserved(options, browserId, launchIdentity, fingerprintRequired, generation);
    } catch (error) {
      if (generation.state() !== 'Quarantined') {
        generation.markFailed(error);
      }
      throw error;
    } finally {
      this.reservedBrowserIds.delete(browserId);
    }
  }

  private async launchInternalReserved(
    options: LaunchOptions,
    browserId: string,
    launchIdentity: string,
    fingerprintRequired: boolean,
    generation?: GenerationHandle,
  ): Promise<BrowserLaunchResult> {
    const { profileName, browserType = 'chromium', onPageClose, baseURL, recordVideo, proxy, identity } = options;
    // Auto-create profile if it doesn't exist
    const launchEnvId = this.effectiveEnvironmentId();
    const activeProfiles = this.activeProfileService(launchEnvId);
    let profile = profileName ? await activeProfiles.get(profileName) : null;
    if (profileName && !profile) {
      profile = await activeProfiles.create({
        name: profileName,
        browserType,
      });
    }

    const settings = (await this.options.settings?.()) ?? { fallback: false };
    const isChromium = browserType === 'chromium';
    let useCloak = isChromium && (settings.engine === 'cloak' || fingerprintRequired);
    const headless =
      options.headless ?? profile?.headless ?? (useCloak ? !hasDisplay(this.host.platform(), this.host.env()) : true);

    let browser: Browser | undefined;
    let releaseShared: (() => Promise<void>) | undefined;
    let context: BrowserContext | undefined;
    let cloakTempDir: string | undefined;
    let cloakFirstRun = false;
    let warning: string | undefined;

    if (useCloak) {
      try {
        ({
          context,
          tempDir: cloakTempDir,
          firstRun: cloakFirstRun,
        } = await this.launchCloakContext({
          profileName,
          profile,
          headless,
          proxy,
          identity,
          baseURL,
          recordVideo,
        }));
      } catch (error) {
        // A profile already open elsewhere is not a CloakBrowser failure; a second
        // copy of the same identity in another engine would be worse.
        if (error instanceof BrowserSessionConflictError) throw error;
        const licenseFailure = error instanceof Error && error.name === 'CloakBrowserLicenseError';
        if (!licenseFailure && (!settings.fallback || fingerprintRequired)) throw error;
        // Engine messages may contain proxy credentials. Only the capability loss is public.
        warning =
          "CloakBrowser could not start. Using Chrome for Testing instead, without CloakBrowser's fingerprint protection.";
        this.logger?.log('warn', `[BrowserService] ${warning}`);
        useCloak = false;
      }
    }
    if (!useCloak) {
      const executablePath =
        isChromium && (warning || settings.engine === 'chrome-for-testing')
          ? await this.chromeForTesting.getExecutablePath()
          : undefined;
      if (!profileName && !warning) {
        ({ browser, release: releaseShared } = await this.acquireSharedBrowser(
          browserType,
          headless,
          proxy,
          executablePath,
        ));
      } else {
        browser = await this.launchPlaywrightBrowser(browserType, headless, proxy, executablePath);
      }
    }
    const removeCloakTempDir = async () => {
      if (cloakTempDir) await this.host.rm(cloakTempDir, { recursive: true, force: true });
    };

    // Track the process before initialization can fail, so a failed close remains retryable.
    const now = new Date();
    const browserInstance: BrowserInstance = {
      id: browserId,
      mode: 'playwright',
      browser,
      context,
      profileName,
      pageIds: new Set(),
      currentPageId: null,
      createdAt: now,
      lastAccessedAt: now,
      ...(useCloak ? { engine: 'cloak' as const, userDataDir: cloakTempDir } : {}),
      headless,
      launchIdentity,
      ownerIds: new Set(),
    };
    this.browsers.set(browserId, browserInstance);
    if (generation) this.instanceGenerations.set(browserInstance, generation);
    if (releaseShared) this.sharedBrowserReleases.set(browserId, releaseShared);
    browserInstance.environmentId = launchEnvId;
    if (profileName) this.profileToBrowserId.set(this.profileBrowserKey(profileName, launchEnvId), browserId);
    try {
      if (browser) {
        const contextOptions = this.buildContextOptions(profile, baseURL, recordVideo);
        if (identity?.locale) contextOptions.locale = identity.locale;
        if (identity?.timezone) contextOptions.timezoneId = identity.timezone;

        if (profile && profileName) {
          const storageState = await activeProfiles.loadStorageState(profileName);
          if (storageState) {
            // The extension saves localStorage as a map; Playwright expects name/value entries.
            const origins = Array.isArray(storageState.origins)
              ? storageState.origins.map((origin: unknown) => {
                  if (!origin || typeof origin !== 'object' || !('localStorage' in origin)) return origin;
                  const { localStorage } = origin;
                  if (!localStorage || typeof localStorage !== 'object' || Array.isArray(localStorage)) return origin;
                  return {
                    ...origin,
                    localStorage: Object.entries(localStorage).map(([name, value]) => ({ name, value })),
                  };
                })
              : storageState.origins;
            contextOptions.storageState = { ...storageState, origins } as NonNullable<
              Parameters<Browser['newContext']>[0]
            >['storageState'];
          }
        }

        const createContext = () => browser.newContext(contextOptions);
        context = await (this.admission ? this.admission.open('context', createContext) : createContext());
        browserInstance.context = context;
      }
      if (!context) throw new Error('Browser launch produced no context');
      // Native storage owns persistent cookies after migration. Restore session cookies on every launch.
      if (useCloak && profileName) {
        const state = await activeProfiles.loadStorageState(profileName);
        const saved = Array.isArray(state?.cookies) ? state.cookies : [];
        const cookies = cloakFirstRun ? saved : saved.filter((cookie) => cookie?.expires === -1);
        if (cookies.length > 0) await context.addCookies(cookies as Parameters<BrowserContext['addCookies']>[0]);
      }
      await context.addInitScript(installFilePickerGuard);
      // A persistent context opens with one blank page; use it instead of adding a second.
      const activeContext = context;
      const createPage = async () => (useCloak ? activeContext.pages()[0] : undefined) ?? activeContext.newPage();
      const page = await (this.admission ? this.admission.open('page', createPage) : createPage());

      // Clean up references when browser is manually closed (e.g., user force-quits).
      // A persistent context has no Browser object, so its own close event stands in.
      const onGone = () => {
        if (this.browsers.get(browserId) !== browserInstance || this.closingBrowsers.has(browserId)) return;
        this.recordCrash(browserInstance);
        this.cleanupStaleBrowser(browserId, profileName, launchEnvId);
        if (!this.closingBrowsers.has(browserId)) {
          void removeCloakTempDir().catch(() => {
            this.logger?.log('error', 'Cloak browser temporary directory cleanup failed.');
          });
        }
      };
      if (browser && !releaseShared) browser.on('disconnected', onGone);
      else context.on('close', onGone);

      // A missed timestamp only makes the profile look older; it must not fail the launch.
      if (profileName) {
        await activeProfiles.markUsed?.(profileName)?.catch(() => {
          this.logger?.log('warn', '[BrowserService] Failed to record profile use');
        });
      }

      const pageId = await this.pageRegistry.register({
        page,
        browser,
        context,
        browserId,
        profileName,
        onClose: this.makePageCloseHandler(browserInstance, onPageClose),
      });

      this.pageMonitor?.startMonitoring(pageId, page);
      browserInstance.pageIds.add(pageId);
      browserInstance.currentPageId = pageId;
      this.trackPageOwner(browserInstance);

      if (generation && !generation.markReady(browserInstance)) {
        // Late or cancelled launch: never publish into a replacement generation.
        if (releaseShared) await context?.close().catch(() => undefined);
        else await (browser ?? context)?.close().catch(() => undefined);
        this.cleanupStaleBrowser(browserId, profileName, launchEnvId);
        await releaseShared?.().catch(() => undefined);
        await removeCloakTempDir().catch(() => undefined);
        throw new Error('Browsers are shutting down.');
      }
      return { browserInstance, pageId, page, ...(warning ? { warning } : {}) };
    } catch (error) {
      this.failedLaunches.add(browserId);
      const cleanupDeferred = Deferred.makeUnsafe<void>();
      const resolveCleanup = () => {
        Deferred.doneUnsafe(cleanupDeferred, Exit.void);
      };
      const cleanupPromise = Effect.runPromise(Deferred.await(cleanupDeferred));
      this.closingBrowsers.set(browserId, cleanupPromise);
      let closed = false;
      try {
        if (releaseShared) await context?.close();
        else await (browser ?? context)?.close();
        closed = true;
      } catch {
        // NOTE: an unclosable context is left inside the shared process; giving up
        // this launch's share lets the process close, now or at shutdown, and take it along.
        this.logger?.log('warn', '[BrowserService] Failed launch cleanup could not close its context.');
      } finally {
        if (this.closingBrowsers.get(browserId) === cleanupPromise) {
          this.closingBrowsers.delete(browserId);
        }
        resolveCleanup();
      }
      if (closed || releaseShared) {
        this.cleanupStaleBrowser(browserId, profileName, launchEnvId);
        await releaseShared?.();
        await removeCloakTempDir();
      }
      throw error;
    }
  }

  /** Only unprofiled Playwright launches share a process, never a context or identity. */
  private async acquireSharedBrowser(
    browserType: 'chromium' | 'firefox' | 'webkit',
    headless: boolean,
    proxy?: ProxyConfig,
    executablePath?: string,
  ): Promise<{ browser: Browser; release: () => Promise<void> }> {
    // All process-affecting inputs are scoped to this service. Hash credentials so
    // pool keys cannot accidentally expose proxy passwords in diagnostics.
    const key = await sha256Hex(
      JSON.stringify([
        browserType,
        headless,
        executablePath ?? this.options.chrome?.executablePath,
        this.options.chrome?.disableGpu === true,
        proxy ? [proxy.server, proxy.username, proxy.password, proxy.bypass] : null,
        Object.entries(this.options.env ?? {}).sort(([a], [b]) => a.localeCompare(b)),
      ]),
    );
    let entry = this.sharedBrowsers.get(key);
    if (entry?.closing) {
      await entry.closing;
      entry = this.sharedBrowsers.get(key);
    }
    if (!entry) {
      const lifecycleKey = `shared-browser\0${key}`;
      const existingGen = this.lifecycle.getByKeySync<Browser>(lifecycleKey);
      if (existingGen && existingGen.state() === 'Quarantined') {
        throw new Error('Shared browser is awaiting confirmed termination.');
      }
      const handle = this.lifecycle.reserveSync<Browser>({
        key: lifecycleKey,
        allowDuplicateKey: Boolean(existingGen),
      });
      handle.beginLaunch();
      const rawLaunch = this.launchPlaywrightBrowser(browserType, headless, proxy, executablePath);
      handle.pin(rawLaunch);
      const created: SharedBrowser = {
        pending: rawLaunch,
        leases: 0,
        generation: handle,
      };
      this.sharedBrowsers.set(key, created);
      created.pending = created.pending
        .then(async (browser) => {
          const published = handle.markReady(browser);
          if (!published) {
            if (this.sharedBrowsers.get(key) === created) this.sharedBrowsers.delete(key);
            handle.beginClose();
            await browser.close().catch(() => undefined);
            handle.markClosed();
            throw new Error('Browsers are shutting down.');
          }
          browser.on('disconnected', () => {
            // Fence by generation identity: a late disconnect from an older generation
            // must never delete or cancel a replacement generation.
            if (!created.closing && this.sharedBrowsers.get(key) === created && handle.isCurrent()) {
              clearTimeout(created.timer);
              this.sharedBrowsers.delete(key);
              handle.confirmTerminated();
            }
          });
          return browser;
        })
        .catch((error: unknown) => {
          handle.markFailed(error);
          if (this.sharedBrowsers.get(key) === created) this.sharedBrowsers.delete(key);
          throw error;
        });
      entry = created;
    }
    const generation = entry;
    clearTimeout(generation.timer);
    generation.timer = undefined;
    generation.leases++;
    let released = false;
    const release = (): Promise<void> => {
      if (released) return Promise.resolve();
      released = true;
      generation.leases--;
      // Nobody borrows the process any more: close it now instead of leaving an idle Chromium behind.
      return generation.leases === 0 ? this.closeUnusedSharedBrowser(key, generation) : Promise.resolve();
    };
    try {
      return { browser: await generation.pending, release };
    } catch (error) {
      await release();
      throw error;
    }
  }

  /** Closes a pool process nobody borrows. A failed close keeps the entry and retries; it never rejects. */
  private async closeUnusedSharedBrowser(key: string, entry: SharedBrowser): Promise<void> {
    if (this.closingAll || entry.leases !== 0 || this.sharedBrowsers.get(key) !== entry) return;
    try {
      await this.closeSharedBrowser(key, entry);
    } catch {
      this.logger?.log('warn', '[BrowserService] Shared browser close failed; retrying later.');
      runWithOwner(undefined, () => {
        entry.timer = setTimeout(() => {
          entry.timer = undefined;
          void this.closeUnusedSharedBrowser(key, entry);
        }, SHARED_BROWSER_CLOSE_RETRY_MS);
        entry.timer.unref();
      });
    }
  }

  private closeSharedBrowser(key: string, entry: SharedBrowser): Promise<void> {
    if (entry.closing) return entry.closing;
    clearTimeout(entry.timer);
    entry.timer = undefined;
    entry.generation?.beginClose();
    const closingPromise = entry.pending
      .then(async (browser) => {
        try {
          await browser.close();
          if (this.sharedBrowsers.get(key) === entry) this.sharedBrowsers.delete(key);
          entry.generation?.markClosed();
        } catch (error) {
          if (!browser.isConnected()) {
            if (this.sharedBrowsers.get(key) === entry) this.sharedBrowsers.delete(key);
            entry.generation?.confirmTerminated();
          } else {
            entry.generation?.markQuarantined(error);
          }
          throw error;
        }
      })
      .finally(() => {
        entry.closing = undefined;
      });
    entry.closing = closingPromise;
    entry.generation?.pin(closingPromise);
    return closingPromise;
  }

  private async launchPlaywrightBrowser(
    browserType: 'chromium' | 'firefox' | 'webkit',
    headless: boolean,
    proxy?: ProxyConfig,
    executablePath?: string,
  ): Promise<Browser> {
    const launch = () => this.openPlaywrightBrowser(browserType, headless, proxy, executablePath);
    return this.admission ? this.admission.launch(launch) : launch();
  }

  private async openPlaywrightBrowser(
    browserType: 'chromium' | 'firefox' | 'webkit',
    headless: boolean,
    proxy?: ProxyConfig,
    executablePath?: string,
  ): Promise<Browser> {
    // Extension-only hosts need no Playwright driver. The module loader shares concurrent imports.
    const browserTypeInstance = (await import('playwright'))[browserType];
    const proxyConfig = proxy
      ? { proxy: { server: proxy.server, username: proxy.username, password: proxy.password, bypass: proxy.bypass } }
      : {};
    const requiresSandboxBypass =
      this.host.platform() === 'linux' && typeof this.host.getuid === 'function' && this.host.getuid() === 0;
    const preferredChromiumExecutable =
      browserType === 'chromium' ? executablePath || this.options.chrome?.executablePath : undefined;
    const disableGpu = this.options.chrome?.disableGpu === true;
    const chromiumLaunchArgs =
      browserType === 'chromium'
        ? [
            ...(disableGpu
              ? [
                  '--disable-gpu',
                  '--disable-software-rasterizer',
                  '--disable-dev-shm-usage',
                  '--disable-features=VizDisplayCompositor',
                ]
              : []),
            ...(requiresSandboxBypass ? ['--no-sandbox', '--disable-setuid-sandbox'] : []),
          ]
        : [];
    const chromiumLaunchOptions =
      browserType === 'chromium'
        ? {
            ...(chromiumLaunchArgs.length > 0 ? { args: chromiumLaunchArgs } : {}),
            ...(preferredChromiumExecutable ? { executablePath: preferredChromiumExecutable } : {}),
          }
        : {};

    // For headed chromium, try system Chrome first, then fall back to bundled Chromium.
    // This avoids requiring a separate Playwright browser download in most dev environments.
    if (!headless && browserType === 'chromium') {
      try {
        return await browserTypeInstance.launch({
          headless,
          ...(preferredChromiumExecutable ? {} : { channel: 'chrome' }),
          ...chromiumLaunchOptions,
          ...proxyConfig,
        });
      } catch (error) {
        this.logger?.log(
          'warn',
          '[BrowserService] Retrying headed Chromium launch: ' +
            (error instanceof Error ? error.name : 'unknown failure'),
        );
        return browserTypeInstance.launch({ headless, ...chromiumLaunchOptions, ...proxyConfig });
      }
    }
    return browserTypeInstance.launch({ headless, ...chromiumLaunchOptions, ...proxyConfig });
  }

  /**
   * Launch a CloakBrowser persistent context. The profile's user-data folder
   * holds the fingerprint seed CloakBrowser writes, so the identity survives
   * restarts. Without a profile a temp folder is used and removed on close.
   */
  private async launchCloakContext(input: {
    profileName?: string;
    profile: BrowserProfile | null;
    headless: boolean;
    proxy?: ProxyConfig;
    identity?: LaunchIdentity;
    baseURL?: string;
    recordVideo?: VideoRecordingOptions;
  }): Promise<{ context: BrowserContext; tempDir?: string; firstRun: boolean }> {
    const { profileName, profile, headless, proxy, identity, baseURL, recordVideo } = input;
    const locale = identity?.locale ?? profile?.locale;
    const timezone = identity?.timezone ?? profile?.timezone;
    const geoip = identity?.geoip ?? profile?.geoip;
    const args = fingerprintArgs(identity);
    // The persistent context follows the browser window size in CloakBrowser 0.8.
    if (profile?.viewport) args.push(`--window-size=${profile.viewport.width},${profile.viewport.height}`);
    const userDataDir = profileName
      ? this.paths.join(this.activeProfileService().getProfilesDir(), profileName, 'user-data')
      : await this.host.mkdtemp(this.paths.join(this.host.tmpdir(), CLOAK_USER_DATA_PREFIX));
    const tempDir = profileName ? undefined : userDataDir;
    if (tempDir) {
      await writeTempDirOwner(tempDir, this.paths, this.host);
    }
    const firstRun = !(await this.host.access(userDataDir).then(
      () => true,
      () => false,
    ));
    let context: BrowserContext | undefined;
    try {
      if (!firstRun) await this.lockManager.ensureAvailable(userDataDir);
      await this.host.mkdir(userDataDir, { recursive: true, mode: 0o700 });

      // Lazy: only the cloak engine pays for loading the wrapper.
      const { ensureBinary, launchPersistentContext } = await import('cloakbrowser');
      // Delegate release channel, overrides, signature verification and offline fallback
      // to CloakBrowser. Do not occupy a browser launch permit during a download.
      const refreshed = await Effect.runPromise(Effect.result(BrowserService.refreshCloak(ensureBinary)));
      if (Result.isFailure(refreshed)) throw refreshed.failure.cause;
      // Never pass userAgent, locale or timezone as context options: CloakBrowser
      // keeps the fingerprint coherent and sets locale/timezone via binary flags.
      const launch = () =>
        launchPersistentContext({
          userDataDir,
          headless,
          ...(proxy
            ? {
                proxy: {
                  server: proxy.server,
                  username: proxy.username,
                  password: proxy.password,
                  bypass: proxy.bypass,
                },
              }
            : {}),
          ...(locale ? { locale } : {}),
          ...(timezone ? { timezone } : {}),
          ...(geoip ? { geoip: true } : {}),
          ...(identity?.humanize !== undefined ? { humanize: identity.humanize } : {}),
          ...(identity?.humanPreset !== undefined ? { humanPreset: identity.humanPreset } : {}),
          ...(args.length ? { args } : {}),
          ...(profile?.colorScheme ? { colorScheme: profile.colorScheme } : {}),
          contextOptions: {
            ...(baseURL ? { baseURL } : {}),
            ...(recordVideo ? { recordVideo } : {}),
            ...(profile?.geolocation ? { geolocation: profile.geolocation } : {}),
            ...(profile?.permissions ? { permissions: profile.permissions } : {}),
          },
        });
      const admission = this.admission;
      context = await (admission ? admission.launch(() => admission.open('context', launch)) : launch());

      return { context, tempDir, firstRun };
    } catch (error) {
      await context?.close().catch(() => undefined);
      if (tempDir) await this.host.rm(tempDir, { recursive: true, force: true });
      throw error;
    }
  }

  /**
   * Build the page-close callback shared by every Playwright page.
   *
   * Keeping one implementation matters: the last-page policy lives in
   * {@link handleLastPageClosed}, and a second copy would drift away from it.
   */
  private makePageCloseHandler(
    browserInstance: BrowserInstance,
    onPageClose?: (pageId: string) => void,
  ): (pageId: string) => void {
    return (pageId: string) => {
      browserInstance.pageIds.delete(pageId);
      if (browserInstance.currentPageId === pageId) {
        const remaining = Array.from(browserInstance.pageIds);
        browserInstance.currentPageId = remaining.length > 0 ? remaining[0] : null;
      }
      onPageClose?.(pageId);

      if (browserInstance.pageIds.size === 0) {
        void this.handleLastPageClosed(browserInstance.id).catch(() => {
          // Not fatal: IdleCleanupService reaps zero-page browsers as a backstop.
          this.logger?.log('warn', '[BrowserService] Last-page handling failed.', {
            attributes: { reason: 'browser_close_failed' },
          });
        });
      }
    };
  }

  /**
   * Launches Chrome directly with extension - NO Playwright, NO CDP.
   * Spawns Chrome as a native process for bot-detection-free automation.
   * Only the extension can control the browser via Chrome Extension APIs.
   */
  async launchWithExtension(options: LaunchWithExtensionOptions = {}): Promise<ExtensionBrowserLaunchResult> {
    if (this.disposed || this.closingAll) {
      throw new Error('Browsers are shutting down.');
    }
    if (
      options.strictChromeForTesting &&
      (options.mode !== 'extension' ||
        !options.profileName ||
        options.proxy ||
        options.command ||
        options.commandArgs ||
        options.useChromium ||
        options.vmDockerBrowser ||
        options.headless ||
        options.recordVideo)
    ) {
      throw new Error('Invalid strict Chrome for Testing launch options');
    }
    const launch =
      options.shared && !options.profileName
        ? this.launchSharedExtension(options)
        : !options.profileName
          ? this.launchWithExtensionInternal(options)
          : this.withProfileLaunchLock(options.profileName, () => this.launchWithExtensionInternal(options));
    this.launches.add(launch);
    try {
      return await launch;
    } finally {
      this.launches.delete(launch);
    }
  }

  private sharedExtensionLaunchKey(options: LaunchWithExtensionOptions): string {
    const envId = this.effectiveEnvironmentId();
    const digest = this.host.sha256Hex(
      JSON.stringify([
        envId ?? '',
        options.mode ?? 'extension',
        options.extensionPath ?? this.options.extensionPath ?? '',
        options.command ?? '',
        options.commandArgs ?? [],
        options.useChromium === true,
        options.vmDockerBrowser ?? '',
        options.headless ?? null,
        options.strictChromeForTesting === true,
        options.proxy
          ? [options.proxy.server, options.proxy.username, options.proxy.password, options.proxy.bypass]
          : null,
      ]),
    );
    return `shared-extension\0${digest}`;
  }

  /** Concurrent callers share one spawn via BrowserLifecycle; later callers get a new tab in the live browser. */
  private launchSharedExtension(options: LaunchWithExtensionOptions): Promise<ExtensionBrowserLaunchResult> {
    const key = this.sharedExtensionLaunchKey(options);
    return this.lifecycle.coalesceLaunchPromise<ExtensionBrowserLaunchResult>(
      {
        key,
        isReusable: (launched) => {
          const browser = this.browsers.get(launched.browserInstance.id);
          return Boolean(browser && this.canReuseExtensionBrowser(browser));
        },
        onReuse: async (launched) => {
          const browser = this.browsers.get(launched.browserInstance.id);
          if (!browser || !this.canReuseExtensionBrowser(browser)) {
            throw new Error('Shared extension browser is no longer available.');
          }
          const { pageId } = await this.openExtensionPage(browser.id, options.navigateUrl);
          return { browserInstance: browser, pageId, process: { pid: browser.pid } as BrowserChildProcess };
        },
        onLateResult: async (launched) => {
          await this.closeBrowser(launched.browserInstance.id).catch(() => undefined);
        },
      },
      () => this.launchWithExtensionInternal(options),
    );
  }

  private async launchWithExtensionInternal(
    options: LaunchWithExtensionOptions = {},
  ): Promise<ExtensionBrowserLaunchResult> {
    const { profileName, command, browserId: requestedBrowserId } = options;

    // Smart browser reuse: check if browser already exists for this profile
    if (profileName) {
      const existingBrowser = this.getBrowserByProfile(profileName);
      if (existingBrowser) {
        if (Boolean(existingBrowser.strictChromeForTesting) !== Boolean(options.strictChromeForTesting)) {
          throw new Error('Cannot reuse a browser with a different Chrome for Testing policy');
        }
        if (
          existingBrowser.mode !== (options.mode ?? 'extension') ||
          existingBrowser.launchIdentity !==
            (options.proxy ? await launchIdentityOf('extension', options.proxy) : undefined)
        )
          throw new Error('Cannot reuse a browser with a different mode or proxy');
        if (!this.canReuseExtensionBrowser(existingBrowser)) {
          if (this.hostHolds?.(existingBrowser.id)) throw new Error('Shared browser is in use');
          if (options.strictChromeForTesting) throw new Error('Shared Chrome extension is unavailable');
          await this.closeBrowser(existingBrowser.id).catch(() => {
            this.cleanupStaleBrowser(existingBrowser.id, profileName, existingBrowser.environmentId);
          });
        } else {
          const { pageId } = await this.openExtensionPage(existingBrowser.id, options.navigateUrl);
          const dummyProcess = { pid: existingBrowser.pid } as BrowserChildProcess;
          return { browserInstance: existingBrowser, pageId, process: dummyProcess };
        }
      }
    }

    await this.enforceMaxBrowserLimit();

    const selectedExtension = options.extensionPath ?? this.options.extensionPath;
    const extensionHostPath =
      options.strictChromeForTesting && selectedExtension !== undefined
        ? selectedExtension
        : await this.resolveExtensionPath(options.extensionPath);
    const manifestPath = this.paths.join(extensionHostPath, 'manifest.json');
    if (
      !(await this.host.access(manifestPath).then(
        () => true,
        () => false,
      ))
    ) {
      throw new Error(
        `Extension manifest not found at ${manifestPath}. Please build the extension first: pnpm build:extension`,
      );
    }

    const selectedCommand = options.strictChromeForTesting
      ? await this.chromeForTesting.getExecutablePath(true)
      : command;
    if (options.strictChromeForTesting && (!selectedCommand || !this.paths.isAbsolute(selectedCommand)))
      throw new Error('Chrome for Testing requires an absolute executable path');
    const launchEnvId = this.effectiveEnvironmentId();
    const browserId = requestedBrowserId
      ? requestedBrowserId
      : profileName
        ? launchEnvId !== undefined
          ? `browser-${environmentPartitionSegment(launchEnvId)}-${profileName}`
          : `browser-${profileName}`
        : `browser-${++this.browserIdCounter}`;

    if (this.browsers.has(browserId) || this.reservedBrowserIds.has(browserId)) {
      throw new Error(`Browser ID "${browserId}" is already in use`);
    }
    this.reservedBrowserIds.add(browserId);
    try {
      return await this.launchWithExtensionReserved(options, browserId, extensionHostPath, selectedCommand);
    } finally {
      this.reservedBrowserIds.delete(browserId);
    }
  }

  private async launchWithExtensionReserved(
    options: LaunchWithExtensionOptions,
    browserId: string,
    extensionHostPath: string,
    selectedCommand: string | undefined,
  ): Promise<ExtensionBrowserLaunchResult> {
    const { profileName, commandArgs = [], mode: launchMode = 'extension' } = options;
    const startUrl = options.bootstrapUrl?.(browserId) ?? options.url;

    if (profileName) {
      const launchEnvId = this.effectiveEnvironmentId();
      const activeProfiles = this.activeProfileService(launchEnvId);
      const existingProfile = await activeProfiles.get(profileName);
      if (!existingProfile) {
        await activeProfiles.create({ name: profileName, browserType: 'chromium' });
      }
    }

    const userDataDir = await this.createUserDataDir(profileName);
    let proxyAuthExtensionDir: string | undefined;
    try {
      if (userDataDir) {
        await this.lockManager.ensureAvailable(userDataDir);
      }
      const vmRuntime = await this.resolveVmRuntime({
        command: selectedCommand,
        launchMode,
        vmDockerBrowser: options.vmDockerBrowser,
        extensionHostPath,
        requestedRuntimeExtensionPath: options.extensionPath,
        userDataDir,
      });

      if (vmRuntime.kind === 'docker') {
        try {
          await this.ensureDockerWritableUserDataDir(userDataDir);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          throw new Error(`Failed to prepare Docker user-data directory "${userDataDir}": ${message}`, {
            cause: error,
          });
        }
      }

      // If proxy auth is needed, generate a temp extension to handle credentials
      const extensionPaths = [vmRuntime.extensionPath];
      const dockerVolumeArgs: string[] = [];

      if (vmRuntime.kind === 'docker') {
        dockerVolumeArgs.push(...this.createDockerVolumeArgs(extensionHostPath, vmRuntime.extensionPath, true));
      }

      if (options.proxy?.username && options.proxy?.password) {
        proxyAuthExtensionDir = await createProxyAuthExtension(
          options.proxy.username,
          options.proxy.password,
          this.paths,
          this.host,
        );
        const proxyAuthPath = proxyAuthExtensionDir;

        if (vmRuntime.kind === 'docker') {
          const proxyPathInContainer = `${vmRuntime.docker.extensionPathInContainer}-proxy-auth-${Date.now()}`;
          extensionPaths.push(proxyPathInContainer);
          dockerVolumeArgs.push(...this.createDockerVolumeArgs(proxyAuthPath, proxyPathInContainer, true));
        } else {
          extensionPaths.push(proxyAuthPath);
        }
      }

      const loadExtensions = extensionPaths.join(',');
      const autoSelectTabCaptureSourceTitle = this.options.chrome?.autoSelectTabCaptureSourceTitle?.trim();
      const autoSelectDesktopCaptureSource = this.options.chrome?.autoSelectDesktopCaptureSource?.trim();
      const useFakeUiForMediaStream = this.options.chrome?.useFakeUiForMediaStream === true;

      // Chrome args for stealth mode - NO CDP, NO automation flags
      const requiresSandboxBypass =
        vmRuntime.kind === 'docker' ||
        (this.host.platform() === 'linux' && typeof this.host.getuid === 'function' && this.host.getuid() === 0);

      const defaultArgs: string[] = [
        `--user-data-dir=${vmRuntime.userDataDir}`,
        `--load-extension=${loadExtensions}`,
        `--disable-extensions-except=${loadExtensions}`,
        '--enable-extensions',
        '--auto-accept-this-tab-capture',
        ...(useFakeUiForMediaStream ? ['--use-fake-ui-for-media-stream'] : []),
        ...(autoSelectTabCaptureSourceTitle
          ? [`--auto-select-tab-capture-source-by-title=${autoSelectTabCaptureSourceTitle}`]
          : []),
        ...(autoSelectDesktopCaptureSource
          ? [`--auto-select-desktop-capture-source=${autoSelectDesktopCaptureSource}`]
          : []),
        '--disable-infobars',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-timer-throttling',
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding',
        '--disable-component-update',
        '--disable-features=TranslateUI',
        '--disable-ipc-flooding-protection',
        ...(vmRuntime.kind === 'docker' ? ['--disable-gpu'] : []),
        '--silent-debugger-extension-api',
        '--password-store=basic',
        '--use-mock-keychain',
        '--disable-dev-shm-usage',
        '--webrtc-ip-handling-policy=disable_non_proxied_udp',
        '--enforce-webrtc-ip-permission-check',
        `--lang=${this.host.env().LANG?.split('.')[0]?.replace('_', '-') || 'en-US'}`,
        ...(requiresSandboxBypass ? ['--no-sandbox', '--disable-setuid-sandbox'] : []),
        `--window-size=${DEFAULT_VM_BROWSER_WINDOW_SIZE}`,
        ...(options.proxy ? buildProxyArgs(options.proxy) : []),
        startUrl ?? 'about:blank',
      ];

      const isUrlLike = (value: string): boolean => {
        try {
          const url = new URL(value);
          return url.protocol === 'http:' || url.protocol === 'https:' || url.protocol === 'file:';
        } catch {
          return false;
        }
      };

      const normalizeUrlLikeArg = (value: string): string => {
        if (!isUrlLike(value)) {
          return value;
        }
        try {
          const parsed = new URL(value);
          const normalizedPath =
            parsed.pathname.endsWith('/') && parsed.pathname !== '/' ? parsed.pathname.slice(0, -1) : parsed.pathname;
          return `${parsed.protocol}//${parsed.host}${normalizedPath}${parsed.search}`;
        } catch {
          return value;
        }
      };

      const launchUrl = startUrl ?? 'about:blank';
      const normalizedLaunchUrl = normalizeUrlLikeArg(launchUrl);

      const args =
        launchMode === 'vm' && commandArgs.length > 0
          ? [
              ...defaultArgs,
              ...commandArgs.filter((arg) => {
                if (!isUrlLike(arg)) {
                  return true;
                }
                return normalizeUrlLikeArg(arg) !== normalizedLaunchUrl;
              }),
            ]
          : commandArgs.length > 0
            ? commandArgs
            : defaultArgs;

      const dockerEnvWithDefaults =
        vmRuntime.kind === 'docker'
          ? {
              TZ: Intl.DateTimeFormat().resolvedOptions().timeZone,
              ...options.dockerEnv,
            }
          : options.dockerEnv;

      const spawnArgs =
        vmRuntime.kind === 'docker'
          ? [
              ...this.buildDockerSpawnArgs(
                vmRuntime.docker,
                userDataDir,
                dockerVolumeArgs,
                options.dockerRunArgs,
                dockerEnvWithDefaults,
                options.dockerEnableVnc,
              ),
              ...args,
            ]
          : args;

      let lastError: Error | undefined;
      let dockerRetryCleanupAttempts = 0;
      let lastDockerRetryCleanupStatus: string | undefined;

      for (let attempt = 1; attempt <= EXTENSION_LAUNCH_MAX_ATTEMPTS; attempt += 1) {
        try {
          const launchOperation = () =>
            this.startExtensionBrowser({
              strictChromeForTesting: options.strictChromeForTesting,
              navigateUrl: options.navigateUrl,
              browserId,
              launchMode,
              profileName,
              vmRuntime,
              spawnArgs,
              recordVideo: options.recordVideo,
              startupDelayMs: options.startupDelayMs,
              launchUrl: startUrl,
              proxyAuthExtensionDir,
            });
          const result = this.shouldSerializeChromeForTestingLaunch(vmRuntime)
            ? await this.runSerializedChromeForTestingLaunch(launchOperation)
            : await launchOperation();
          if (options.proxy) result.browserInstance.launchIdentity = await launchIdentityOf('extension', options.proxy);
          return result;
        } catch (error) {
          lastError = error instanceof Error ? error : new Error(String(error));
          const retryable = this.isRetryableExtensionLaunchError(lastError);
          if (!retryable || attempt === EXTENSION_LAUNCH_MAX_ATTEMPTS) {
            if (vmRuntime.kind === 'docker' && (dockerRetryCleanupAttempts > 0 || lastDockerRetryCleanupStatus)) {
              const retryDiagnostics = [
                dockerRetryCleanupAttempts > 0 ? `Docker retry cleanup attempts: ${dockerRetryCleanupAttempts}.` : '',
                lastDockerRetryCleanupStatus ? `Last Docker retry cleanup: ${lastDockerRetryCleanupStatus}.` : '',
              ]
                .filter(Boolean)
                .join(' ');

              lastError.message = `${lastError.message} ${retryDiagnostics}`.trim();
            }

            throw lastError;
          }

          const hasUserData =
            !userDataDir ||
            (await this.host.access(userDataDir).then(
              () => true,
              () => false,
            ));
          const hasProxyAuth =
            !proxyAuthExtensionDir ||
            (await this.host.access(proxyAuthExtensionDir).then(
              () => true,
              () => false,
            ));
          if (!hasUserData || !hasProxyAuth) {
            throw lastError;
          }

          if (vmRuntime.kind === 'docker') {
            dockerRetryCleanupAttempts += 1;
            lastDockerRetryCleanupStatus = await this.prepareDockerRetryUserDataDir(userDataDir);
          }

          await this.delay(EXTENSION_LAUNCH_RETRY_DELAY_MS * attempt);
        }
      }

      throw lastError ?? new Error('Extension browser launch failed');
    } catch (error) {
      if (!this.browsers.has(browserId)) {
        await removeProxyAuthExtension(proxyAuthExtensionDir, this.paths, this.host);
        if (!profileName && userDataDir && this.isAnonymousExtensionUserDataDir(userDataDir)) {
          await this.host.rm(userDataDir, { recursive: true, force: true }).catch(() => undefined);
        }
      }
      throw error;
    }
  }

  /**
   * Resolve launch runtime for extension-style launches.
   * In vm mode this can resolve either a local command runtime or Docker runtime.
   */
  private async resolveVmRuntime(input: {
    command?: string;
    launchMode: BrowserMode;
    vmDockerBrowser?: VmDockerBrowserType;
    extensionHostPath: string;
    requestedRuntimeExtensionPath?: string;
    userDataDir: string;
  }): Promise<ResolvedVmRuntime> {
    const { command, launchMode, vmDockerBrowser, extensionHostPath, requestedRuntimeExtensionPath, userDataDir } =
      input;

    if (launchMode === 'vm' && this.isDockerVmAlias(command)) {
      const extensionPathInContainer = await this.resolveDockerRuntimeExtensionPath(requestedRuntimeExtensionPath);
      const baseContainerDir = this.dockerOptions().userDataDir || DEFAULT_VM_DOCKER_USER_DATA_DIR;
      const effectiveEnvId = this.effectiveEnvironmentId();
      const userDataDirInContainer =
        effectiveEnvId !== undefined
          ? Effect.runSync(Effect.provide(Path.Path, Path.layer)).join(
              baseContainerDir,
              'environments',
              environmentPartitionSegment(effectiveEnvId),
            )
          : baseContainerDir;
      const dockerBrowserType = this.resolveDockerBrowserType(vmDockerBrowser);
      const { image, browserBinary, platform } = this.resolveDockerImageConfig(dockerBrowserType);

      const dockerHost = this.dockerHost;
      if (!dockerHost) {
        throw new Error('Docker host capabilities are required to launch Docker VM browsers');
      }

      if (dockerBrowserType === 'chrome-for-testing') {
        await ensureManagedDockerChromeForTestingImageAvailable(
          {
            image,
            platform,
            version: this.options.chrome?.chromeForTestingVersion,
          },
          this.paths,
          dockerHost,
        );
      } else {
        await ensureCloakBrowserImageAvailable({ image, platform }, this.paths, dockerHost);
      }

      return {
        kind: 'docker',
        command: 'docker',
        extensionPath: extensionPathInContainer,
        userDataDir: userDataDirInContainer,
        docker: {
          image,
          browserBinary,
          platform,
          extensionPathInContainer,
          userDataDirInContainer,
        },
      };
    }

    const launchCommand = await this.resolveLaunchCommand({
      command,
      launchMode,
      vmDockerBrowser,
    });

    return {
      kind: 'host',
      command: launchCommand,
      extensionPath: extensionHostPath,
      userDataDir,
    };
  }

  /**
   * Resolve extension path inside Docker runtime.
   * If provided path looks like a host extension directory (contains manifest),
   * keep runtime path at default/env and only use it for host mounting.
   * Otherwise treat the value as an explicit container runtime path.
   */
  private async resolveDockerRuntimeExtensionPath(requestedRuntimeExtensionPath?: string): Promise<string> {
    if (
      requestedRuntimeExtensionPath &&
      !(await this.host.access(this.paths.join(requestedRuntimeExtensionPath, 'manifest.json')).then(
        () => true,
        () => false,
      ))
    ) {
      return requestedRuntimeExtensionPath;
    }
    return this.dockerOptions().extensionPath || DEFAULT_VM_DOCKER_EXTENSION_PATH;
  }

  private dockerOptions(): BrowseVmDockerOptions {
    return this.options.vm?.docker ?? {};
  }

  private resolveDockerBrowserType(explicit?: VmDockerBrowserType): VmDockerBrowserType {
    const envBrowser = this.dockerOptions().browser?.trim().toLowerCase();
    if (envBrowser === 'chrome-for-testing' || envBrowser === 'cft') return 'chrome-for-testing';
    if (envBrowser === 'cloakbrowser' || envBrowser === 'cloak') return 'cloakbrowser';

    if (explicit) return explicit;
    if (this.dockerOptions().image) return 'chrome-for-testing';

    return 'cloakbrowser';
  }

  private resolveDockerImageConfig(browserType: VmDockerBrowserType): {
    image: string;
    browserBinary: string;
    platform: string;
  } {
    const docker = this.dockerOptions();
    if (browserType === 'chrome-for-testing') {
      return {
        image: docker.image || DEFAULT_VM_DOCKER_IMAGE,
        browserBinary: docker.browserBinary || DEFAULT_VM_DOCKER_BROWSER_BINARY,
        platform: docker.platform || chromeForTestingConfig.dockerPlatform,
      };
    }

    return {
      image: docker.image || CLOAKBROWSER_DOCKER_IMAGE,
      browserBinary: docker.browserBinary || CLOAKBROWSER_DOCKER_BROWSER_BINARY,
      platform: docker.platform || cloakBrowserConfig.dockerPlatform,
    };
  }

  /**
   * Create docker volume arguments for `docker run`.
   */
  private createDockerVolumeArgs(hostPath: string, containerPath: string, readOnly: boolean): string[] {
    const normalizedHostPath = this.paths.resolve(hostPath);
    const volume = `${normalizedHostPath}:${containerPath}${readOnly ? ':ro' : ''}`;
    return ['-v', volume];
  }

  /**
   * Ensure user-data mounts are writable by non-host users inside Docker.
   * This avoids immediate browser exit when container UID differs from host UID.
   */
  private async ensureDockerWritableUserDataDir(userDataDir: string): Promise<void> {
    const rootDirMode = 0o777;
    const fileMode = 0o666;

    await this.host.mkdir(userDataDir, { recursive: true, mode: rootDirMode });

    const stack: string[] = [userDataDir];
    while (stack.length > 0) {
      const currentDir = stack.pop();
      if (!currentDir) {
        continue;
      }

      await this.host.chmod(currentDir, rootDirMode);
      const entries = await this.host.readdir(currentDir, { withFileTypes: true });

      for (const entry of entries) {
        const fullPath = this.paths.join(currentDir, entry.name);
        await this.host.chmod(fullPath, entry.isDirectory() ? rootDirMode : fileMode);

        if (entry.isDirectory()) {
          stack.push(fullPath);
        }
      }
    }
  }

  /**
   * Build docker invocation arguments for browser launch.
   */
  private buildDockerSpawnArgs(
    dockerConfig: DockerLaunchConfig,
    hostUserDataDir: string,
    additionalVolumeArgs: string[],
    additionalRunArgs?: string[],
    dockerEnv?: Record<string, string>,
    enableVnc?: boolean,
  ): string[] {
    const args: string[] = [
      'run',
      '--rm',
      '--init',
      '--shm-size',
      this.dockerOptions().shmSize || DEFAULT_VM_DOCKER_SHM_SIZE,
    ];

    if (dockerConfig.platform) {
      args.push('--platform', dockerConfig.platform);
    }

    const network = this.dockerOptions().network;
    if (network) {
      args.push('--network', network);
    }

    if (this.host.platform() === 'linux') {
      args.push('--add-host', 'host.docker.internal:host-gateway');
    }

    args.push(...additionalVolumeArgs);
    args.push(...this.createDockerVolumeArgs(hostUserDataDir, dockerConfig.userDataDirInContainer, false));
    args.push(...this.createDockerEnvArgs(dockerEnv));
    args.push(...this.parseDockerRunArgs(this.dockerOptions().runArgs));
    args.push(...(additionalRunArgs ?? []));

    if (enableVnc) {
      args.push(
        '--entrypoint',
        '/bin/bash',
        dockerConfig.image,
        '-lc',
        this.buildDockerBrowserLaunchScript(dockerConfig.browserBinary, { enableVnc: true }),
        '_',
      );
      return args;
    }

    args.push(
      '--entrypoint',
      '/bin/bash',
      dockerConfig.image,
      '-lc',
      this.buildDockerBrowserLaunchScript(dockerConfig.browserBinary, { enableVnc: false }),
      '_',
    );

    return args;
  }

  /**
   * Build shell script for Docker runtime that starts the services required for headed browser automation.
   */
  private buildDockerBrowserLaunchScript(
    browserBinary: string,
    options: {
      enableVnc: boolean;
    },
  ): string {
    const quotedBrowserBinary = JSON.stringify(browserBinary);
    const lines = [
      'set -euo pipefail',
      `export XDG_RUNTIME_DIR="${DEFAULT_VM_DOCKER_RUNTIME_DIR}"`,
      'mkdir -p "$XDG_RUNTIME_DIR" "$XDG_RUNTIME_DIR/pulse"',
      'chmod 700 "$XDG_RUNTIME_DIR" || true',
      'command -v dbus-daemon >/dev/null 2>&1 && export DBUS_SESSION_BUS_ADDRESS="$(dbus-daemon --session --fork --print-address --nopidfile)" || true',
      'if command -v pulseaudio >/dev/null 2>&1; then pulseaudio --check >/dev/null 2>&1 || pulseaudio --daemonize=yes --exit-idle-time=-1 --disable-shm=true --log-target=stderr >/tmp/pulseaudio.log 2>&1; export PULSE_SERVER="unix:$XDG_RUNTIME_DIR/pulse/native"; fi',
      `Xvfb :99 -screen 0 ${DEFAULT_VM_XVFB_SCREEN_SIZE} -nolisten tcp >/tmp/xvfb.log 2>&1 &`,
      'if command -v xdpyinfo >/dev/null 2>&1; then for i in $(seq 1 30); do xdpyinfo -display :99 >/dev/null 2>&1 && break; sleep 0.2; done; else sleep 1; fi',
      'export DISPLAY=:99',
      `BROWSER_BIN=${quotedBrowserBinary}`,
      'exec "$BROWSER_BIN" "$@"',
    ];

    if (options.enableVnc) {
      // These `${...}` are shell parameter expansions evaluated by `bash -lc`
      // inside the container, not JavaScript interpolation.
      lines.splice(
        lines.length - 2,
        0,
        'if [ -n "${SE_VNC_PASSWORD:-}" ]; then',
        '  x11vnc -storepasswd "${SE_VNC_PASSWORD}" /tmp/vnc-passwd >/dev/null 2>&1',
        '  X11VNC_AUTH="-rfbauth /tmp/vnc-passwd"',
        'else',
        '  X11VNC_AUTH=""',
        'fi',
        'x11vnc -forever -shared -rfbport "${SE_VNC_PORT:-5900}" -display :99 $X11VNC_AUTH >/tmp/x11vnc.log 2>&1 &',
        'if command -v websockify >/dev/null 2>&1; then',
        '  websockify --web /opt/bin/noVNC "${SE_NO_VNC_PORT:-7900}" "localhost:${SE_VNC_PORT:-5900}" >/tmp/novnc.log 2>&1 &',
        'fi',
      );
    }

    return lines.join('\n');
  }

  /**
   * Convert environment map to Docker `-e KEY=VALUE` arguments.
   */
  private createDockerEnvArgs(dockerEnv?: Record<string, string>): string[] {
    if (!dockerEnv) {
      return [];
    }

    const args: string[] = [];
    for (const [key, value] of Object.entries(dockerEnv)) {
      if (!key) {
        continue;
      }
      args.push('-e', `${key}=${value}`);
    }
    return args;
  }

  /**
   * Parse additional docker run args from environment variable.
   */
  private parseDockerRunArgs(rawArgs?: string): string[] {
    if (!rawArgs) {
      return [];
    }
    return rawArgs
      .split(/\s+/)
      .map((token) => token.trim())
      .filter((token) => token.length > 0);
  }

  /**
   * Check whether the provided vm command should route to Docker runtime.
   */
  private isDockerVmAlias(command?: string): boolean {
    if (!command) {
      return false;
    }

    const trimmed = command.trim().toLowerCase();
    return this.dockerVmAliases.has(trimmed);
  }

  /**
   * Resolve the browser command for extension/vm launches.
   */
  private async resolveLaunchCommand(input: {
    command?: string;
    launchMode: BrowserMode;
    vmDockerBrowser?: VmDockerBrowserType;
  }): Promise<string> {
    const { command, launchMode, vmDockerBrowser } = input;

    if (launchMode === 'vm' && vmDockerBrowser === 'chrome-for-testing') {
      if (!command) {
        return this.findChromeExecutable();
      }

      if (this.isChromeTestingAlias(command) || this.isGenericChromeAlias(command)) {
        return this.chromeForTesting.getExecutablePath();
      }
    }

    return command || this.findChromeExecutable();
  }

  /**
   * Check whether a command is a Chrome Testing alias.
   */
  private isChromeTestingAlias(command: string): boolean {
    const trimmed = command.trim().toLowerCase();
    return (
      trimmed === 'chrome-testing' ||
      trimmed === 'chrome-for-testing' ||
      trimmed === 'google-chrome-for-testing' ||
      trimmed.endsWith('google chrome for testing') ||
      trimmed.endsWith('google-chrome-for-testing') ||
      trimmed.endsWith('chrome-for-testing.exe')
    );
  }

  /**
   * Check whether a command looks like a generic Chrome alias.
   */
  private isGenericChromeAlias(command: string): boolean {
    const trimmed = command.trim().toLowerCase();
    const binaryName = this.paths.basename(trimmed);

    return binaryName === 'chrome' || binaryName === 'google-chrome' || binaryName === 'googlechrome';
  }

  /**
   * Resolve extension path with fallback strategies.
   * Prefers local dist/extension directory, falls back to dependency resolution.
   */
  private async resolveExtensionPath(providedPath?: string): Promise<string> {
    // Strategy 1: Use an explicitly provided or configured path
    for (const candidate of [providedPath, this.options.extensionPath]) {
      if (
        candidate &&
        (await this.host.access(this.paths.join(candidate, 'manifest.json')).then(
          () => true,
          () => false,
        ))
      ) {
        return candidate;
      }
    }

    const currentDir = this.paths.dirname(this.host.fileURLToPath(import.meta.url));
    const packageRoot = await this.findPackageRoot(currentDir);

    const localCandidatePaths = [
      packageRoot ? this.paths.resolve(packageRoot, 'dist/extension') : '',
      this.paths.resolve(currentDir, '../dist/extension'),
      this.paths.resolve(currentDir, '../../dist/extension'),
    ].filter(Boolean);

    for (const localExtPath of localCandidatePaths) {
      if (
        await this.host.access(this.paths.join(localExtPath, 'manifest.json')).then(
          () => true,
          () => false,
        )
      ) {
        return localExtPath;
      }
    }

    throw new Error('Chrome extension not found. Build the extension first: pnpm build:extension');
  }

  /**
   * Resolve the package root for this module by walking up directories
   * and matching package.json name.
   */
  private async findPackageRoot(startDir: string, packageName = '@agimon-ai/po-browse-tool'): Promise<string | null> {
    let currentDir = startDir;

    for (let i = 0; i < 8; i++) {
      const packageJsonPath = this.paths.join(currentDir, 'package.json');

      try {
        const packageJson = JSON.parse(await this.host.readFile(packageJsonPath, 'utf8')) as { name?: string };
        if (packageJson?.name === packageName) {
          return currentDir;
        }
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
          this.logger?.log(
            'warn',
            '[BrowserService] Cannot read package metadata: ' +
              (error instanceof Error ? error.name : 'unknown failure'),
          );
        }
      }

      const parentDir = this.paths.dirname(currentDir);
      if (parentDir === currentDir) {
        break;
      }
      currentDir = parentDir;
    }

    return null;
  }

  /**
   * Create user data directory for Chrome
   */
  private getExtensionUserDataDir(profileName: string, environmentId?: string): string {
    return this.paths.join(
      this.activeProfileService(environmentId).getProfilesDir(),
      profileName,
      'extension-user-data',
    );
  }

  /** Only the throwaway dirs createUserDataDir makes; never a profile's extension-user-data. */
  private isAnonymousExtensionUserDataDir(dir: string): boolean {
    return (
      this.paths.dirname(dir) === this.host.tmpdir() &&
      this.paths.basename(dir).startsWith(ANONYMOUS_EXTENSION_DIR_PREFIX)
    );
  }

  private async createUserDataDir(profileName?: string, environmentId?: string): Promise<string> {
    if (profileName) {
      const profileDir = this.getExtensionUserDataDir(profileName, environmentId);
      await this.host.mkdir(profileDir, { recursive: true, mode: 0o700 });
      await this.cleanupExtensionSessionRestoreArtifacts(profileDir);
      return profileDir;
    }
    const dir = await this.host.mkdtemp(this.paths.join(this.host.tmpdir(), ANONYMOUS_EXTENSION_DIR_PREFIX));
    await writeTempDirOwner(dir, this.paths, this.host);
    return dir;
  }

  private async cleanupExtensionSessionRestoreArtifacts(userDataDir: string): Promise<void> {
    for (const profileDir of await this.getSessionRestoreProfileDirs(userDataDir)) {
      for (const artifactName of SESSION_RESTORE_ARTIFACT_NAMES) {
        try {
          await this.host.rm(this.paths.join(profileDir, artifactName), { recursive: true, force: true });
        } catch {
          this.logger?.log('warn', '[BrowserService] Session-restore artifact cleanup failed.');
        }
      }
    }
  }

  private async getSessionRestoreProfileDirs(userDataDir: string): Promise<string[]> {
    const profileDirs = [userDataDir];

    const directoryEntries = await (async () => {
      try {
        return await this.host.readdir(userDataDir, { withFileTypes: true });
      } catch {
        return null;
      }
    })();
    if (!directoryEntries) {
      return profileDirs;
    }

    for (const entry of directoryEntries) {
      if (!entry.isDirectory()) {
        continue;
      }
      if (SESSION_RESTORE_PROFILE_DIRS.some((dir) => dir === entry.name) || entry.name.startsWith('Profile ')) {
        profileDirs.push(this.paths.join(userDataDir, entry.name));
      }
    }

    return profileDirs;
  }

  /**
   * Find Chrome executable path.
   * Uses Chrome for Testing first (supports --load-extension), falls back to system Chrome.
   */
  private async findChromeExecutable(): Promise<string> {
    // Chrome for Testing supports --load-extension unlike regular Chrome
    try {
      return await this.chromeForTesting.getExecutablePath();
    } catch (error) {
      if (this.options.chrome?.chromeForTestingPath?.trim()) {
        throw error;
      }
      // Fall through to system Chrome paths
    }

    const currentPlatform = this.host.platform();
    const hostEnv = this.host.env();
    const CHROME_PATHS: Record<string, string[]> = {
      darwin: [
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
        `${this.host.homedir()}/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`,
      ],
      linux: [
        '/usr/bin/google-chrome',
        '/usr/bin/google-chrome-stable',
        '/usr/bin/chromium',
        '/usr/bin/chromium-browser',
        '/snap/bin/chromium',
      ],
      win32: [
        `${hostEnv.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe`,
        `${hostEnv.PROGRAMFILES}\\Google\\Chrome\\Application\\chrome.exe`,
        `${hostEnv['PROGRAMFILES(X86)']}\\Google\\Chrome\\Application\\chrome.exe`,
      ],
    };
    for (const chromePath of CHROME_PATHS[currentPlatform] ?? []) {
      if (
        await this.host.access(chromePath).then(
          () => true,
          () => false,
        )
      )
        return chromePath;
    }
    throw new Error('Chrome not found. Install Google Chrome or run with Chrome for Testing.');
  }

  /**
   * Creates a new page in an existing browser instance.
   * Only available for playwright mode browsers.
   */
  async newPage(browserId: string, onClose?: (pageId: string) => void): Promise<{ pageId: string; page: Page }> {
    const browserInstance = this.browsers.get(browserId);
    if (!browserInstance) {
      throw new Error(`Browser "${browserId}" not found`);
    }

    if (browserInstance.mode === 'extension' || browserInstance.mode === 'vm') {
      throw new Error('Cannot create new page in extension mode browser. Use extension APIs directly.');
    }

    if (!browserInstance.context || (!browserInstance.browser && browserInstance.engine !== 'cloak')) {
      throw new Error(`Browser "${browserId}" has no Playwright context`);
    }

    await this.enforceMaxPageLimit(browserInstance);

    const context = browserInstance.context;
    const page = await (this.admission ? this.admission.open('page', () => context.newPage()) : context.newPage());
    const pageId = await this.pageRegistry.register({
      page,
      browser: browserInstance.browser,
      context: browserInstance.context,
      browserId,
      profileName: browserInstance.profileName,
      onClose: this.makePageCloseHandler(browserInstance, onClose),
    });

    this.pageMonitor?.startMonitoring(pageId, page);
    browserInstance.pageIds.add(pageId);
    this.trackPageOwner(browserInstance);

    return { pageId, page };
  }

  /**
   * Gets a browser instance by ID.
   */
  getBrowser(id: string): BrowserInstance | undefined {
    return this.browsers.get(id);
  }

  /**
   * Gets the default (first available) browser instance.
   * Skips dead browsers and cleans up stale references.
   */
  getDefaultBrowser(): BrowserInstance | undefined {
    const browsers = this.listBrowsers();
    for (const browser of browsers) {
      if (this.isBrowserAlive(browser)) {
        return browser;
      }
      // Clean up dead browser
      this.cleanupStaleBrowser(browser.id, browser.profileName, browser.environmentId);
    }
    return undefined;
  }

  /**
   * Gets the default browser or creates one if none exists.
   */
  async getOrCreateDefaultBrowser(options?: LaunchOptions): Promise<BrowserInstance> {
    const existing = this.getDefaultBrowser();
    if (existing) {
      return existing;
    }
    const result = await this.launch(options);
    return result.browserInstance;
  }

  /**
   * Sets the current page for a browser instance.
   */
  setCurrentPage(browserId: string, pageId: string): void {
    const browserInstance = this.browsers.get(browserId);
    if (!browserInstance) {
      throw new Error(`Browser "${browserId}" not found`);
    }
    if (!browserInstance.pageIds.has(pageId)) {
      throw new Error(`Page "${pageId}" does not belong to browser "${browserId}"`);
    }
    if (browserInstance.extensionRecording?.active && browserInstance.extensionRecording.pageId !== pageId) {
      this.logger?.log(
        'warn',
        `[BrowserService] Extension recording for browser "${browserId}" remains pinned to initial page "${browserInstance.extensionRecording.pageId}"`,
      );
    }
    browserInstance.currentPageId = pageId;
  }

  /**
   * Closes a specific browser instance.
   */
  /**
   * Closes only the pages owned by `ownerId` in a shared browser, leaving the
   * browser (and other owners' pages) intact. Used when one session disconnects
   * while a concurrent agent is still using the same profile's browser.
   */
  private async releaseOwnerPages(browserId: string, ownerId: string): Promise<void> {
    const ownerPages = this.pageRegistry.findByOwner(ownerId).filter((entry) => entry.browserId === browserId);
    const failures: unknown[] = [];
    for (const entry of ownerPages) {
      try {
        if (entry.page) {
          await closePageWithinDeadline(entry, this.pageRegistry, OWNER_PAGE_CLOSE_TIMEOUT_MS);
        } else {
          await this.closeExtensionPage(entry.id);
        }
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) throw new AggregateError(failures, 'Owner-page close failed during release.');
  }

  async closeBrowser(id: string): Promise<void> {
    const existingFullClose = this.closingBrowsers.get(id);
    if (existingFullClose) {
      return existingFullClose;
    }

    const ownerId = getCurrentOwnerId();
    if (ownerId && this.browsers.get(id)) {
      const otherOwnersHavePages = this.pageRegistry.findByBrowser(id).some((entry) => entry.ownerId !== ownerId);
      if (otherOwnersHavePages) {
        const key = `${id}\0${ownerId}`;
        const existingOwnerRelease = this.ownerReleasingBrowsers.get(key);
        if (existingOwnerRelease) {
          return existingOwnerRelease;
        }
        const releasing = this.releaseOwnerPages(id, ownerId).finally(() => {
          if (this.ownerReleasingBrowsers.get(key) === releasing) {
            this.ownerReleasingBrowsers.delete(key);
          }
        });
        this.ownerReleasingBrowsers.set(key, releasing);
        return releasing;
      }
    }

    const closing = this.closeBrowserInternal(id).finally(() => {
      if (this.closingBrowsers.get(id) === closing) {
        this.closingBrowsers.delete(id);
      }
    });
    this.closingBrowsers.set(id, closing);
    return closing;
  }

  /** The host releases an exact generation, never a replacement with the same profile id. */
  async releaseBrowser(instance: BrowserInstance, held: () => boolean): Promise<boolean> {
    const release = async () => {
      if (this.browsers.get(instance.id) !== instance || held()) return false;
      // An external browser is detached by closeBrowserInternal, never terminated.
      await this.closeBrowser(instance.id);
      if (this.browsers.get(instance.id) === instance) throw new Error('Browser release is still pending.');
      return true;
    };
    return instance.profileName ? this.withProfileLaunchLock(instance.profileName, release) : release();
  }

  /**
   * Closes a profile's Playwright browser, open tabs included, unless `held` says someone still uses it.
   * Runs under the profile's launch lock, so a launch racing this either lands its tab first, for `held`
   * to see, or starts a fresh browser.
   */
  async closeProfileBrowser(profileName: string, held: (browser: BrowserInstance) => boolean): Promise<boolean> {
    return this.withProfileLaunchLock(profileName, async () => {
      const browser = this.getBrowserByProfile(profileName);
      if (!browser || browser.mode !== 'playwright' || held(browser)) return false;
      await this.closeBrowser(browser.id);
      return !this.browsers.has(browser.id);
    });
  }

  /**
   * Drop everything keyed to a browser that no longer exists.
   *
   * Every teardown path funnels through here and {@link cleanupStaleBrowser}, so
   * this is the one place that has to remember page entries and extension task
   * state. Leaving either behind misroutes later calls to a dead browser.
   */
  private releaseBrowserResources(browserId: string): void {
    this.failedLaunches.delete(browserId);
    const pageIds = this.pageRegistry.findByBrowser(browserId).map((entry) => entry.id);
    for (const pageId of pageIds) {
      this.pageRegistry.remove(pageId);
    }

    this.extensionTaskQueue?.purgeTargets([browserId, ...pageIds], `Browser "${browserId}" closed`);
  }

  /**
   * Decide what happens once a browser's last page closes.
   *
   * This is the single owner of that policy: the Playwright close event fires
   * before `page.close()` resolves, so a tool doing its own save-then-close
   * would race this handler. Callers await the same outcome instead.
   */
  async handleLastPageClosed(browserId: string): Promise<LastPageCloseOutcome> {
    const inFlight = this.lastPageCloseHandling.get(browserId);
    if (inFlight) {
      return inFlight;
    }

    const browserInstance = this.browsers.get(browserId);
    if (
      !browserInstance ||
      this.hostHolds?.(browserId) ||
      browserInstance.pageIds.size > 0 ||
      this.closingBrowsers.has(browserId)
    ) {
      return { profileStateSaved: false, browserClosed: false };
    }

    const handling = this.runLastPageCloseHandling(browserInstance);
    this.lastPageCloseHandling.set(browserId, handling);

    try {
      return await handling;
    } finally {
      this.lastPageCloseHandling.delete(browserId);
    }
  }

  /** Private, inline-only Live transport. No ordinary tools, output paths, baselines or recording startup. */
  async liveViewport(owner: string, pageId: string, liveRetention: 'ephemeral' | 'record', read: boolean) {
    const entry = this.pageRegistry.get(pageId);
    const browser = entry && this.browsers.get(entry.browserId);
    const tabId = entry?.extensionTabId;
    const pid = browser?.pid;
    if (
      !owner ||
      !pageId ||
      !entry ||
      !browser ||
      !tabId ||
      !pid ||
      !this.extensionTaskQueue ||
      !['record', 'ephemeral'].includes(liveRetention)
    )
      return;
    const current = () =>
      entry.ownerId === owner &&
      this.pageRegistry.get(pageId) === entry &&
      entry.extensionTabId === tabId &&
      this.browsers.get(entry.browserId) === browser &&
      browser.pid === pid &&
      browser.mode === 'extension' &&
      browser.headless === false &&
      !browser.externalProcess &&
      !browser.engine &&
      browser.pageIds.has(pageId) &&
      !this.closingBrowsers.has(browser.id);
    if (!current() || (read && liveRetention === 'ephemeral' && browser.extensionRecording)) return;
    const result = await this.extensionTaskQueue.queueTask(
      'browser_live_viewport',
      { pageId, tabId, liveRetention, read },
      2000,
      browser.id,
    );
    const content = result.result?.content[0];
    if (!current() || !result.success || result.result?.isError || content?.type !== 'text' || !content.text) return;
    const value = JSON.parse(content.text);
    if (value?.tabId !== tabId || typeof value.recording !== 'boolean') return;
    const { left, top, width, height, chromeWindowId } = value;
    if (
      ![left, top, width, height, chromeWindowId, pid, tabId].every(Number.isSafeInteger) ||
      width <= 0 ||
      height <= 0 ||
      chromeWindowId <= 0 ||
      pid <= 0 ||
      tabId <= 0
    )
      return;
    const recording = Boolean(browser.extensionRecording || value.recording);
    if (read && recording && liveRetention === 'ephemeral') return;
    const controls: {
      tagName: string;
      role: string;
      field: { topRect: { x: number; y: number; width: number; height: number } };
    }[] = [];
    if (read) {
      if (!Array.isArray(value.controls) || value.controls.length > 100) return;
      for (const item of value.controls) {
        const tagName = item?.tagName;
        if (!['button', 'summary', 'a'].includes(tagName)) return;
        const { x, y, width: w, height: h } = item.field.topRect;
        if (
          ![x, y, w, h].every(Number.isFinite) ||
          x < 0 ||
          y < 0 ||
          w <= 0 ||
          h <= 0 ||
          x + w > width ||
          y + h > height
        )
          return;
        controls.push({
          tagName,
          role: tagName === 'a' ? 'link' : 'button',
          field: { topRect: { x, y, width: w, height: h } },
        });
      }
    }
    return {
      bounds: {
        left: Number(left),
        top: Number(top),
        width: Number(width),
        height: Number(height),
        chromeWindowId: Number(chromeWindowId),
        pid,
        tabId,
      },
      recording,
      controls,
    };
  }

  async openExtensionPage(
    browserId: string,
    url?: string,
    setAsCurrent = true,
  ): Promise<{ pageId: string; url: string; title: string }> {
    const browserInstance = this.browsers.get(browserId);
    if (!browserInstance) {
      throw new Error(`Browser "${browserId}" not found`);
    }
    if (!this.extensionTaskQueue) {
      throw new Error(`Extension task queue is unavailable for browser "${browserId}"`);
    }

    const pageId = this.pageRegistry.registerExtensionPage(browserId, undefined, url, false);
    // Reserve the tab before awaiting, so a concurrent last-page close never sees an empty browser.
    browserInstance.pageIds.add(pageId);
    let payload: { pageId?: string; url?: string; title?: string; tabId?: number } = {};
    try {
      const result = await this.extensionTaskQueue.queueTask(
        'browser_new_page',
        { browserId, url, setAsCurrent, pageId },
        DEFAULT_TOOL_TIMEOUT_MS,
        browserId,
      );
      if (!result.success || result.result?.isError) {
        throw new Error(this.getExtensionTaskError(result) ?? `Could not open a tab in browser "${browserId}"`);
      }
      const text = result.result?.content[0]?.type === 'text' ? result.result.content[0].text : undefined;
      try {
        payload = text ? (JSON.parse(text) ?? {}) : {};
      } catch {
        payload = {};
      }
      if (
        browserInstance.strictChromeForTesting &&
        (payload.pageId !== pageId ||
          !Number.isInteger(payload.tabId) ||
          !(payload.tabId && payload.tabId > 0) ||
          this.pageRegistry
            .findByBrowser(browserId)
            .some((page) => page.id !== pageId && page.extensionTabId === payload.tabId))
      ) {
        throw new Error('Chrome extension did not acknowledge the requested page');
      }
    } catch (error) {
      this.pageRegistry.remove(pageId);
      browserInstance.pageIds.delete(pageId);
      if (browserInstance.pageIds.size === 0) {
        await this.handleLastPageClosed(browserId).catch(() => {
          this.logger?.log('warn', '[BrowserService] Empty browser cleanup failed after a tab failed to open.');
        });
      }
      throw error;
    }

    if (setAsCurrent || !browserInstance.currentPageId) {
      browserInstance.currentPageId = pageId;
    }
    const pageEntry = this.pageRegistry.get(pageId);
    if (pageEntry) {
      pageEntry.url = payload.url ?? pageEntry.url;
      pageEntry.title = payload.title ?? pageEntry.title;
      pageEntry.extensionTabId = payload.tabId ?? pageEntry.extensionTabId;
    }
    this.recordBrowserActivity(browserId, pageId);
    return { pageId, url: pageEntry?.url ?? url ?? 'about:blank', title: pageEntry?.title ?? '' };
  }

  async closeExtensionPage(pageId: string, timeoutMs = DEFAULT_TOOL_TIMEOUT_MS): Promise<LastPageCloseOutcome> {
    const entry = this.pageRegistry.get(pageId);
    if (!entry) {
      throw new Error(`Page "${pageId}" not found`);
    }
    if (!this.extensionTaskQueue) {
      throw new Error(`Extension task queue is unavailable for browser "${entry.browserId}"`);
    }
    const { browserId } = entry;
    const result = await this.extensionTaskQueue.queueTask('browser_close_page', { pageId }, timeoutMs, browserId);
    if (!result.success || !result.result || result.result.isError) {
      throw new Error(this.getExtensionTaskError(result) ?? `Could not close tab "${pageId}".`);
    }

    await this.finalizeExtensionRecording(browserId, pageId);
    this.pageRegistry.remove(pageId);
    const browserInstance = this.browsers.get(browserId);
    if (!browserInstance) {
      return { profileStateSaved: false, browserClosed: true };
    }
    browserInstance.pageIds.delete(pageId);
    if (browserInstance.currentPageId === pageId) {
      browserInstance.currentPageId = Array.from(browserInstance.pageIds)[0] ?? null;
    }
    // Extension tabs emit no Playwright close event, so the last-page policy runs here.
    return browserInstance.pageIds.size === 0
      ? this.handleLastPageClosed(browserId)
      : { profileStateSaved: false, browserClosed: false };
  }

  private async runLastPageCloseHandling(browserInstance: BrowserInstance): Promise<LastPageCloseOutcome> {
    const browserId = browserInstance.id;

    // Extension and VM browsers keep their state in a persistent user-data
    // directory, so there is nothing to snapshot and nothing to keep open for.
    if (browserInstance.mode !== 'playwright' || !browserInstance.profileName || !browserInstance.context) {
      await this.closeBrowser(browserId);
      return { profileStateSaved: false, browserClosed: true };
    }

    const profileStateSaved = await this.saveProfileState(browserInstance);

    // A profile browser stays open so the next task can reuse its warm session.
    // It is not orphaned: IdleCleanupService reaps page-less browsers on the
    // shorter page timeout.
    return { profileStateSaved, browserClosed: false };
  }

  /** Snapshots login state, including session cookies native Chrome storage drops on exit. */
  private async saveProfileState(browserInstance: BrowserInstance): Promise<boolean> {
    if (browserInstance.mode !== 'playwright') return false;
    const { profileName, context } = browserInstance;
    if (!profileName || !context) return false;
    const previous = this.profileStateSaves.get(browserInstance);
    const save = (async () => {
      // Capture and write together: the final close cannot be overwritten by an older last-page save.
      await previous;
      try {
        const storageState = await context.storageState();
        await this.activeProfileService(browserInstance.environmentId).saveStorageState(profileName, storageState);
        return true;
      } catch {
        this.logger?.log('warn', '[BrowserService] Failed to save profile state.', {
          attributes: {
            reason: 'browser_state_save_failed',
          },
        });
        return false;
      }
    })();
    this.profileStateSaves.set(browserInstance, save);
    return save;
  }

  /** True once the process is gone, however long that takes up to the deadline. */
  private async waitForExit(pid: number): Promise<boolean> {
    const deadline = Date.now() + PROCESS_EXIT_TIMEOUT_MS;
    while (this.isProcessRunning(pid)) {
      if (Date.now() >= deadline) return false;
      await Effect.runPromise(Effect.sleep(PROCESS_EXIT_POLL_MS));
    }
    return true;
  }

  private async closeBrowserInternal(id: string): Promise<void> {
    const ownerId = getCurrentOwnerId();
    if (ownerId && this.browsers.get(id)) {
      const otherOwnersHavePages = this.pageRegistry.findByBrowser(id).some((entry) => entry.ownerId !== ownerId);
      if (otherOwnersHavePages) {
        // Another concurrent agent still has pages in this shared profile browser.
        // Release only this owner's pages and keep the browser alive for the others.
        await this.releaseOwnerPages(id, ownerId);
        return;
      }
    }

    const browserInstance = this.browsers.get(id);
    if (browserInstance) {
      const generation = this.instanceGenerations.get(browserInstance);
      if (browserInstance.externalProcess) {
        this.cleanupStaleBrowser(id, browserInstance.profileName, browserInstance.environmentId);
        generation?.confirmTerminated();
        return;
      }
      generation?.beginClose();
      // Every full close keeps the login, not only the last tab closing: idle, count and shutdown closes too.
      const stateSaveFailed =
        !this.failedLaunches.has(id) &&
        this.isBrowserAlive(browserInstance) &&
        browserInstance.mode === 'playwright' &&
        browserInstance.profileName !== undefined &&
        !(await this.saveProfileState(browserInstance));
      let recordingError: Error | undefined;
      let terminationError: unknown;
      const recording = browserInstance.extensionRecording;
      const recordingOutputPath = recording?.outputPath;
      const hadActiveRecording = recording?.active === true;
      let finalizeAfterClose = false;

      if (recording) {
        this.closingExtensionRecordings.set(id, recording);
      }

      if (hadActiveRecording) {
        try {
          const finalizationResult = await this.attemptExtensionRecordingFinalization(id);
          recordingError = finalizationResult.error;

          if (recordingError && recording && this.shouldCloseRecordedExtensionPageFirst(browserInstance)) {
            await this.closeRecordedExtensionPage(browserInstance, recording);
            if (recordingOutputPath) {
              const artifactArrived = await this.waitForExtensionRecordingArtifact(recordingOutputPath);
              if (!artifactArrived) {
                throw new Error(
                  `Extension recording for browser "${id}" was not persisted after the recorded tab closed`,
                );
              }
              recording.active = false;
              recordingError = undefined;
            }
          }
        } catch (error) {
          recordingError = error instanceof Error ? error : new Error(String(error));
        }
      } else {
        try {
          await this.finalizeExtensionRecording(id);
        } catch (error) {
          recordingError = error instanceof Error ? error : new Error(String(error));
        }
      }

      // Extension mode uses context, regular mode uses browser
      if (this.sharedBrowserReleases.has(id)) {
        try {
          await browserInstance.context?.close();
        } catch (error) {
          // A context whose shared process already exited is closed with it.
          if (browserInstance.browser?.isConnected() !== false) throw error;
        }
        const release = this.sharedBrowserReleases.get(id);
        this.sharedBrowserReleases.delete(id);
        await release?.();
      } else if (browserInstance.browser) {
        await browserInstance.browser.close();
      } else if (browserInstance.context) {
        // For extension-style flows, context may still exist in some paths.
        if (browserInstance.pid) {
          try {
            await killProcessTree(browserInstance.pid, undefined, undefined, (p, s) => this.host.kill(p, s));
          } catch {
            // Fallback to context close if tree kill fails
            try {
              const pages = browserInstance.context.pages();
              await Promise.all(
                pages.map((p) =>
                  p.close().catch(() => {
                    this.logger?.log('warn', '[BrowserService] Fallback page close failed during browser shutdown.');
                  }),
                ),
              );
              await browserInstance.context.close();
            } catch {
              this.logger?.log('warn', '[BrowserService] Fallback context close failed during browser shutdown.');
            }
          }
        } else {
          // Fallback to context.close() if no PID available
          const pages = browserInstance.context.pages();
          await Promise.all(
            pages.map((p) =>
              p.close().catch(() => {
                this.logger?.log('warn', '[BrowserService] Page close failed during browser shutdown.');
              }),
            ),
          );
          await browserInstance.context.close();
        }
      } else if (browserInstance.pid) {
        try {
          await killProcessTree(browserInstance.pid, undefined, undefined, (p, s) => this.host.kill(p, s));
        } catch (error) {
          // The process may have exited between lookup and termination. Verify before failing close.
          terminationError = error;
        }
      }

      // A process Po started counts as closed only once it is gone. Otherwise the browser stays
      // tracked, so the next close or idle sweep retries instead of forgetting a live Chrome.
      if (browserInstance.pid && !(await this.waitForExit(browserInstance.pid))) {
        const pid = browserInstance.pid;
        const ownChild = (await this.host.getParentPid(pid)) === this.host.pid();
        if (ownChild) await killProcessTree(pid, undefined, undefined, (p, s) => this.host.kill(p, s));
        if (!ownChild || !(await this.waitForExit(pid))) {
          const timeoutError = Object.assign(
            new Error('Browser process is still running after close', { cause: terminationError }),
            {
              reason: 'browser_close_timeout',
            },
          );
          generation?.markQuarantined(timeoutError);
          throw timeoutError;
        }
      }
      if (!this.reservedBrowserIds.has(id)) {
        await removeProxyAuthExtension(browserInstance.proxyAuthExtensionDir, this.paths, this.host);
      }
      if (browserInstance.engine === 'cloak' && !browserInstance.profileName && browserInstance.userDataDir) {
        await this.host.rm(browserInstance.userDataDir, { recursive: true, force: true });
      } else if (
        !this.reservedBrowserIds.has(id) &&
        !browserInstance.profileName &&
        browserInstance.userDataDir &&
        this.isAnonymousExtensionUserDataDir(browserInstance.userDataDir) &&
        !(browserInstance.pid && this.isProcessRunning(browserInstance.pid))
      ) {
        await this.host.rm(browserInstance.userDataDir, { recursive: true, force: true });
      }

      if (
        recordingOutputPath &&
        recording &&
        !(await this.host.access(recordingOutputPath).then(
          () => true,
          () => false,
        ))
      ) {
        const streamedArtifactState = await this.waitForExtensionRecordingArtifactOrChunks(recording);
        let artifactArrived = streamedArtifactState.artifactReady;

        if (!artifactArrived && streamedArtifactState.chunkReady) {
          const finalizedFromChunks = await this.persistExtensionRecordingArtifact(id);
          artifactArrived =
            finalizedFromChunks ||
            (await this.host.access(recordingOutputPath).then(
              () => true,
              () => false,
            ));
        }

        if (artifactArrived) {
          recordingError = undefined;
        } else if (recording) {
          finalizeAfterClose = true;
        }
      }

      // Clean up profile-to-browser mapping
      if (browserInstance.profileName) {
        this.profileToBrowserId.delete(
          this.profileBrowserKey(browserInstance.profileName, browserInstance.environmentId),
        );
      }
      this.browsers.delete(id);
      generation?.markClosed();
      this.releaseBrowserResources(id);
      await this.browserProcessRegistry?.releaseBrowserProcess(id).catch(() => {
        this.logger?.log('warn', '[BrowserService] Closed browser registry cleanup failed.');
      });

      if (finalizeAfterClose) {
        void this.finalizeClosingExtensionRecording(id);
      } else {
        this.closingExtensionRecordings.delete(id);
      }

      if (recordingError) {
        throw recordingError;
      }
      if (stateSaveFailed)
        throw Object.assign(new Error('Browser profile state could not be saved'), {
          reason: 'browser_state_save_failed',
        });
    }
  }

  /**
   * Closes all browser instances.
   */
  async closeAll(): Promise<void> {
    if (this.closingAll) return this.closingAll;
    this.lifecycle.beginShutdownSync();
    this.admission?.stop();
    const close = async () => {
      // Include launches already admitted before shutdown, even while Chrome starts.
      await Promise.allSettled(this.launches);
      await this.lifecycle.awaitPinned();
      const ids = Array.from(this.browsers.keys());
      const browserResults = await Promise.allSettled(ids.map((id) => this.closeBrowser(id)));
      const results = await Promise.allSettled(
        [...this.sharedBrowsers].map(([key, entry]) => this.closeSharedBrowser(key, entry)),
      );
      // Failed closes stay in the maps for the next shutdown or idle sweep, not forgotten alive.
      const failures = [...browserResults, ...results].flatMap((result) =>
        result.status === 'rejected' ? [result.reason] : [],
      );
      if (failures.length > 0) throw new AggregateError(failures, 'Failed to close browsers');
    };
    this.closingAll = runWithOwner(undefined, close);
    try {
      await this.closingAll;
    } finally {
      this.closingAll = undefined;
      if (!this.disposed) {
        this.lifecycle.endShutdownSync();
        this.admission?.reopen();
      }
    }
  }

  /**
   * Lists all browser instances.
   */
  listBrowsers(): BrowserInstance[] {
    return Array.from(this.browsers.values());
  }

  listRecentCrashes(): BrowserCrashRecord[] {
    this.pruneCrashRecords();
    return this.crashRecords.map((record) => ({ ...record, ownerIds: [...record.ownerIds] }));
  }

  /** Remember the ambient owner, the same one PageRegistry stamps on the page. */
  private trackPageOwner(browserInstance: BrowserInstance): void {
    const ownerId = getCurrentOwnerId();
    if (ownerId) {
      browserInstance.ownerIds?.add(ownerId);
    }
  }

  /** Called before cleanup, which drops the page entries the owners could be read from. */
  private recordCrash(browserInstance: BrowserInstance): void {
    this.pruneCrashRecords();
    this.crashRecords.push({
      browserId: browserInstance.id,
      profileName: browserInstance.profileName,
      headless: browserInstance.headless,
      ownerIds: [...(browserInstance.ownerIds ?? [])],
      at: Date.now(),
    });
  }

  private pruneCrashRecords(): void {
    const cutoff = Date.now() - BrowserService.CRASH_RECORD_TTL_MS;
    this.crashRecords = this.crashRecords.filter((record) => record.at >= cutoff);
  }

  /**
   * Updates lastAccessedAt timestamp for a browser to track idle state.
   */
  touchBrowser(id: string): void {
    const browserInstance = this.browsers.get(id);
    if (browserInstance) {
      browserInstance.lastAccessedAt = new Date();
    }
  }

  recordBrowserActivity(browserId: string, pageId?: string): boolean {
    const browserInstance = this.browsers.get(browserId);
    if (!browserInstance) {
      return false;
    }

    browserInstance.lastAccessedAt = new Date();

    if (pageId) {
      this.pageRegistry.touchPage(pageId);
    }

    return true;
  }

  /**
   * Registers a virtual browser for extension mode.
   * Creates a browser entry without Playwright instances.
   */
  registerExternalBrowser(browser: Browser): string {
    const browserId = `browser-${++this.browserIdCounter}`;
    const now = new Date();

    const browserInstance: BrowserInstance = {
      id: browserId,
      mode: 'playwright',
      browser,
      context: undefined,
      pageIds: new Set(),
      currentPageId: null,
      createdAt: now,
      lastAccessedAt: now,
      specOrigin: true,
    };

    this.browsers.set(browserId, browserInstance);

    browser.on('disconnected', () => {
      this.cleanupStaleBrowser(browserId);
    });

    return browserId;
  }

  registerExtensionBrowser(): string {
    const browserId = `browser-${++this.browserIdCounter}`;
    const now = new Date();

    const browserInstance: BrowserInstance = {
      id: browserId,
      mode: 'extension',
      externalProcess: true,
      browser: undefined,
      context: undefined,
      pageIds: new Set(),
      currentPageId: null,
      createdAt: now,
      lastAccessedAt: now,
    };

    this.browsers.set(browserId, browserInstance);
    return browserId;
  }

  /**
   * Registers an extension browser with a specific ID.
   * Used when an external Chrome connects via WebSocket.
   */
  registerExtensionBrowserWithId(browserId: string): void {
    if (this.browsers.has(browserId)) {
      return;
    }

    const now = new Date();
    const browserInstance: BrowserInstance = {
      id: browserId,
      mode: 'extension',
      externalProcess: true,
      browser: undefined,
      context: undefined,
      pageIds: new Set(),
      currentPageId: null,
      createdAt: now,
      lastAccessedAt: now,
    };

    this.browsers.set(browserId, browserInstance);
    void this.hydrateExtensionBrowserFromRegistry(browserId);
  }

  private async hydrateExtensionBrowserFromRegistry(browserId: string): Promise<void> {
    if (!this.browserProcessRegistry) {
      return;
    }

    const record = await this.browserProcessRegistry.findBrowserProcess(browserId).catch(() => undefined);
    if (!record) {
      return;
    }

    const metadata = record.metadata;
    const browserInstance = this.browsers.get(browserId);
    if (!metadata || !browserInstance) {
      return;
    }

    // Observing liveness does not grant authority to terminate or clean another server's browser.
    browserInstance.pid = record.pid;
    browserInstance.externalProcess = metadata.serverPid !== this.host.pid();
    browserInstance.profileName = metadata.profileName;
    browserInstance.userDataDir = metadata.userDataDir;
    if (metadata.mode) {
      browserInstance.mode = metadata.mode;
    }
    if (metadata.profileName) {
      this.profileToBrowserId.set(
        this.profileBrowserKey(metadata.profileName, browserInstance.environmentId),
        browserId,
      );
    }
  }

  async ensureExtensionRecordingActive(browserId: string, pageId: string): Promise<void> {
    const browserInstance = this.browsers.get(browserId);
    const recording = browserInstance?.extensionRecording;

    if (!browserInstance || !recording || recording.pageId !== pageId || recording.active) {
      return;
    }

    if (!recording.startPromise) {
      recording.startPromise = this.startExtensionRecording(browserInstance, recording).finally(() => {
        if (browserInstance.extensionRecording === recording) {
          browserInstance.extensionRecording.startPromise = undefined;
        }
      });
    }

    await recording.startPromise;
  }

  async startPageRecording(browserId: string, pageId: string, outputPath?: string): Promise<{ outputPath: string }> {
    const browserInstance = this.browsers.get(browserId);
    if (!browserInstance) {
      throw new Error(`Browser "${browserId}" not found`);
    }

    if (browserInstance.mode !== 'extension' && browserInstance.mode !== 'vm') {
      throw new Error(`Browser "${browserId}" does not support extension recording in "${browserInstance.mode}" mode`);
    }

    let recording = browserInstance.extensionRecording;
    if (recording && recording.pageId !== pageId) {
      if (recording.active) {
        throw new Error(
          `Browser "${browserId}" is already recording page "${recording.pageId}". Stop the current recording before starting another one.`,
        );
      }

      await this.clearExtensionRecordingChunkState(recording);
      browserInstance.extensionRecording = undefined;
      recording = undefined;
    }

    if (!recording?.active) {
      this.ensureRecordingAdmissionSlot(browserId, recording);
    }

    const resolvedOutputPath = outputPath
      ? this.paths.resolve(outputPath)
      : (recording?.outputPath ??
        this.paths.join(
          await browserOutputDirectory(this.paths),
          'browse-tool-recordings',
          `recording-${this.toSafeRecordingId(browserId)}-${Date.now()}.webm`,
        ));

    if (!recording) {
      this.initializeExtensionRecordingAtPath(browserInstance, pageId, resolvedOutputPath);
      recording = browserInstance.extensionRecording;
    } else if (recording.outputPath !== resolvedOutputPath || recording.finalized) {
      if (recording.active) {
        throw new Error(
          `Browser "${browserId}" is already recording to "${recording.outputPath}". Stop the current recording before changing output path.`,
        );
      }

      recording.outputPath = resolvedOutputPath;
      recording.chunkPath = `${resolvedOutputPath}.part`;
      await this.clearExtensionRecordingChunkState(recording);
      recording.sink = this.createExtensionRecordingSink(recording.chunkPath, recording.outputPath);
      recording.finalized = false;
    }

    if (!recording) {
      throw new Error(`Failed to initialize recording for browser "${browserId}"`);
    }

    await this.ensureExtensionRecordingActive(browserId, pageId);
    return { outputPath: recording.outputPath };
  }

  async finalizeExtensionRecording(browserId: string, pageId?: string): Promise<void> {
    const browserInstance = this.browsers.get(browserId);
    const recording = browserInstance?.extensionRecording;

    if (!browserInstance || !recording) {
      return;
    }

    if (pageId && recording.pageId !== pageId) {
      return;
    }

    if (recording.finalizePromise) {
      return recording.finalizePromise;
    }

    if (!recording.active) {
      return;
    }

    if (!this.extensionTaskQueue) {
      throw new Error(`Extension recording task queue is unavailable for browser "${browserId}"`);
    }

    const taskQueue = this.extensionTaskQueue;
    const run = (async () => {
      const cleanupRecorderPage = shouldCleanupRecorderPageAfterStop(this.options.chrome?.chromeForTestingVersion);

      if (this.isExtensionRecordingDebugEnabled()) {
        this.logger?.log(
          'debug',
          `[ExtensionRecordingDebug] queue stop browser=${browserId} page=${recording.pageId} active=${recording.active} cleanupUi=${cleanupRecorderPage}`,
        );
      }

      let stopResult: ExtensionTaskResult;
      try {
        stopResult = await taskQueue.queueTask(
          'browser_stop_recording',
          { pageId: recording.pageId, cleanupUi: cleanupRecorderPage },
          DEFAULT_TOOL_TIMEOUT_MS,
          browserId,
        );
      } finally {
        recording.active = false;
      }

      if (this.isExtensionRecordingDebugEnabled()) {
        this.logger?.log(
          'debug',
          `[ExtensionRecordingDebug] stop result browser=${browserId} success=${stopResult?.success === true} isError=${stopResult?.result?.isError === true}`,
        );
      }

      let payload: { videoBase64?: string };
      try {
        payload = this.parseExtensionRecordingPayload(stopResult);
      } catch (error) {
        const persistedFromChunks = await this.persistExtensionRecordingArtifact(browserId);
        if (persistedFromChunks) {
          return;
        }
        throw error;
      }

      if (payload.videoBase64) {
        await this.writeExtensionRecordingArtifactAtomically(recording, payload.videoBase64, browserId);
        this.closingExtensionRecordings.delete(browserId);
        return;
      }

      const persistedFromChunks = await this.persistExtensionRecordingArtifact(browserId);
      if (!persistedFromChunks) {
        throw new Error(`Extension recording for browser "${browserId}" stopped without video data`);
      }
    })().finally(() => {
      if (recording.finalizePromise === run) {
        recording.finalizePromise = undefined;
      }
    });

    recording.finalizePromise = run;
    return run;
  }

  async stopPageRecording(
    browserId: string,
    pageId?: string,
    options: { includeBase64?: boolean } = {},
  ): Promise<{ outputPath: string; fileSizeBytes: number; videoBase64?: string }> {
    const browserInstance = this.browsers.get(browserId);
    const recording = browserInstance?.extensionRecording ?? this.closingExtensionRecordings.get(browserId);
    if (!recording) {
      throw new Error(`Browser "${browserId}" has no recording session`);
    }

    if (pageId && recording.pageId !== pageId) {
      throw new Error(`Page "${pageId}" does not match the active recording for browser "${browserId}"`);
    }

    if (recording.stopPromise) {
      const existing = await recording.stopPromise;
      if (options.includeBase64 && existing.videoBase64 === undefined) {
        const fileBuffer = await this.host.readFile(existing.outputPath);
        return {
          outputPath: existing.outputPath,
          fileSizeBytes: fileBuffer.byteLength,
          videoBase64: Base64.encode(fileBuffer),
        };
      }
      return existing;
    }

    const run = (async () => {
      this.closingExtensionRecordings.set(browserId, recording);

      let recordingError: Error | undefined;
      try {
        const finalizationResult = await this.attemptExtensionRecordingFinalization(browserId);
        recordingError = finalizationResult.error;
      } catch (error) {
        recordingError = error instanceof Error ? error : new Error(String(error));
      }

      if (
        !(await this.host.access(recording.outputPath).then(
          () => true,
          () => false,
        ))
      ) {
        const streamedArtifactState = await this.waitForExtensionRecordingArtifactOrChunks(recording);
        let artifactArrived = streamedArtifactState.artifactReady;

        if (!artifactArrived && streamedArtifactState.chunkReady) {
          const finalizedFromChunks = await this.persistExtensionRecordingArtifact(browserId);
          artifactArrived =
            finalizedFromChunks ||
            (await this.host.access(recording.outputPath).then(
              () => true,
              () => false,
            ));
        }

        if (!artifactArrived && recordingError) {
          throw recordingError;
        }
      }

      if (
        !(await this.host.access(recording.outputPath).then(
          () => true,
          () => false,
        ))
      ) {
        throw new Error(`Recording artifact for browser "${browserId}" was not written to "${recording.outputPath}"`);
      }

      recording.active = false;
      recording.finalized = true;
      await Effect.runPromise(recording.sink.abort('stop-complete'));
      this.closingExtensionRecordings.delete(browserId);

      if (options.includeBase64) {
        const fileBuffer = await this.host.readFile(recording.outputPath);
        return {
          outputPath: recording.outputPath,
          fileSizeBytes: fileBuffer.byteLength,
          videoBase64: Base64.encode(fileBuffer),
        };
      }

      const stats = await this.host.stat(recording.outputPath);
      return {
        outputPath: recording.outputPath,
        fileSizeBytes: stats.size,
      };
    })().finally(() => {
      if (recording.stopPromise === run) {
        recording.stopPromise = undefined;
      }
    });

    recording.stopPromise = run;
    return run;
  }

  async persistExtensionRecordingArtifact(browserId: string, videoBase64?: string): Promise<boolean> {
    const recording = this.getExtensionRecordingSession(browserId);
    if (!recording) {
      return false;
    }

    if (!videoBase64 && (await this.hasPersistedExtensionRecordingArtifact(recording))) {
      await Effect.runPromise(recording.sink.abort('artifact-already-persisted'));
      recording.chunkCount = 0;
      recording.chunkBytes = 0;
      recording.active = false;
      recording.finalized = true;
      this.closingExtensionRecordings.delete(browserId);
      return true;
    }

    if (videoBase64) {
      await this.writeExtensionRecordingArtifactAtomically(recording, videoBase64, browserId);
    } else if (!(await this.persistExtensionRecordingChunksToArtifact(recording, browserId))) {
      return false;
    }

    recording.active = false;
    recording.finalized = true;
    this.closingExtensionRecordings.delete(browserId);
    return true;
  }

  async persistExtensionRecordingChunk(
    browserId: string,
    chunkBase64: string,
  ): Promise<{ chunkBytes: number; totalBytes: number; chunkCount: number } | null> {
    const recording = this.getExtensionRecordingSession(browserId);
    if (!recording || !chunkBase64) {
      return null;
    }

    const chunkBuffer = Result.getOrThrow(Base64.decodeLenient(chunkBase64));
    if (chunkBuffer.length === 0) {
      return null;
    }

    if (recording.finalized) {
      throw new RecordingAdmissionError({
        statusCode: 409,
        code: 'closed',
        message: `Recording for browser "${browserId}" is already finalized; late chunk rejected.`,
      });
    }

    const exit = await Effect.runPromiseExit(recording.sink.write(chunkBuffer));
    if (Exit.isSuccess(exit)) {
      recording.chunkCount = exit.value.chunkCount;
      recording.chunkBytes = exit.value.totalBytes;
      return exit.value;
    }

    throw this.recordingSinkFailureToError(Cause.squash(exit.cause), browserId);
  }

  /**
   * Enforces the maximum page limit per browser by closing the oldest page if limit is reached.
   */
  private async enforceMaxPageLimit(browserInstance: BrowserInstance): Promise<void> {
    if (browserInstance.pageIds.size < BrowserService.MAX_PAGES_PER_BROWSER) {
      return;
    }

    if (this.hostHolds?.(browserInstance.id)) throw new Error('Browser page limit reached.');
    const pages = this.pageRegistry.findByBrowser(browserInstance.id);
    pages.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());

    const oldest = pages[0];
    if (!oldest) {
      return;
    }

    if (oldest.page) {
      await oldest.page.close();
    } else {
      this.pageRegistry.remove(oldest.id);
      browserInstance.pageIds.delete(oldest.id);
    }
  }

  /**
   * Enforces the maximum browser limit by closing the oldest browser if limit is reached.
   * Keeps only the 15 most recent browsers active.
   */
  private async enforceMaxBrowserLimit(): Promise<void> {
    const uninsertedReserved = Array.from(this.reservedBrowserIds).filter((id) => !this.browsers.has(id)).length;
    if (this.browsers.size + uninsertedReserved >= BrowserService.MAX_ACTIVE_BROWSERS) {
      // Find the oldest browser by creation timestamp
      const browsersArray = Array.from(this.browsers.values());
      browsersArray.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());

      const oldestBrowser = browsersArray.find((candidate) => !this.hostHolds?.(candidate.id));
      if (!oldestBrowser) throw new Error('All browsers are in use.');
      await this.closeBrowser(oldestBrowser.id);
    }
  }

  /**
   * Check if a browser instance is still alive and connected.
   * Handles both playwright mode and extension mode browsers.
   */
  private isBrowserAlive(browserInstance: BrowserInstance): boolean {
    try {
      if (browserInstance.mode === 'playwright') {
        // A cloak context is removed from the map by its close handler, so presence means alive.
        if (browserInstance.engine === 'cloak') return browserInstance.context !== undefined;
        return browserInstance.browser?.isConnected() ?? false;
      }
      if (browserInstance.mode === 'extension' || browserInstance.mode === 'vm') {
        // For extension/vm mode, check PID first (most reliable for killed processes)
        if (!browserInstance.pid) {
          return false;
        }
        if (!this.isProcessRunning(browserInstance.pid)) {
          return false;
        }

        // Context may not exist for extension/vm launches; skip context check when missing
        if (!browserInstance.context) {
          return true;
        }
        try {
          // Try to access pages - will throw if context is closed
          browserInstance.context.pages();
          return true;
        } catch {
          return false;
        }
      }
      return false;
    } catch {
      return false;
    }
  }

  /**
   * Check if a process is running by PID
   */
  private isExtensionRecordingDebugEnabled(): boolean {
    return (
      (this.options.env?.BROWSE_TOOL_DEBUG_EXTENSION_RECORDING ??
        this.host.env().BROWSE_TOOL_DEBUG_EXTENSION_RECORDING) === '1'
    );
  }

  private isProcessRunning(pid: number): boolean {
    try {
      this.host.kill(pid, 0);
      return true;
    } catch (error) {
      const err = error as { readonly code?: string };
      return err.code === 'EPERM';
    }
  }

  private captureProcessOutput(): {
    attach(process: BrowserChildProcess): void;
    snapshot(): string;
  } {
    const chunks: string[] = [];
    let totalBytes = 0;

    const push = (source: 'stdout' | 'stderr', chunk: unknown): void => {
      if (typeof chunk !== 'string' && !(chunk instanceof Uint8Array)) {
        return;
      }

      const text = typeof chunk === 'string' ? chunk : textDecoder.decode(chunk);
      if (!text) {
        return;
      }

      const remainingBytes = PROCESS_OUTPUT_CAPTURE_LIMIT - totalBytes;
      if (remainingBytes <= 0) {
        return;
      }

      const slice = textDecoder.decode(textEncoder.encode(text).subarray(0, remainingBytes));
      totalBytes += textEncoder.encode(slice).byteLength;
      chunks.push(`[${source}] ${slice}`);
    };

    return {
      attach: (process: BrowserChildProcess) => {
        process.stdout?.on('data', (chunk) => push('stdout', chunk));
        process.stderr?.on('data', (chunk) => push('stderr', chunk));
      },
      snapshot: () => chunks.join(''),
    };
  }

  private async startExtensionBrowser(input: {
    strictChromeForTesting?: boolean;
    navigateUrl?: string;
    browserId: string;
    launchMode: BrowserMode;
    profileName?: string;
    vmRuntime: ResolvedVmRuntime;
    spawnArgs: string[];
    recordVideo?: VideoRecordingOptions;
    startupDelayMs?: number;
    launchUrl?: string;
    proxyAuthExtensionDir?: string;
  }): Promise<ExtensionBrowserLaunchResult> {
    const {
      browserId,
      launchMode,
      profileName,
      vmRuntime,
      spawnArgs,
      recordVideo,
      startupDelayMs,
      launchUrl,
      proxyAuthExtensionDir,
    } = input;
    const userDataDir = vmRuntime.userDataDir;
    const processOutput = this.captureProcessOutput();

    const startProcess = () =>
      this.host.spawn(vmRuntime.command, spawnArgs, {
        detached: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: vmRuntime.kind === 'docker' ? this.host.env() : { ...this.host.env(), DISPLAY: this.host.env().DISPLAY },
      });
    const chromeProcess = this.admission ? (await this.admission.reserveSpawn())(startProcess) : startProcess();

    // Attach lifecycle listeners before checking child.pid so early spawn
    // failures never surface as unhandled 'error' events.
    let registeredInstance: BrowserInstance | undefined;
    let exitedBeforeRegister = false;
    const onGone = () => {
      if (!registeredInstance) {
        exitedBeforeRegister = true;
        return;
      }
      if (this.browsers.get(browserId) === registeredInstance && !this.closingBrowsers.has(browserId)) {
        this.cleanupStaleBrowser(browserId, profileName, registeredInstance.environmentId);
      }
    };
    chromeProcess.on('exit', onGone);
    chromeProcess.on('error', onGone);

    if (!chromeProcess.pid) {
      throw new Error('Failed to start Chrome process');
    }

    processOutput.attach(chromeProcess);

    const extNow = new Date();
    const browserInstance: BrowserInstance = {
      id: browserId,
      mode: launchMode,
      headless: spawnArgs.some((arg) => arg.startsWith('--headless')),
      strictChromeForTesting: input.strictChromeForTesting,
      browser: undefined,
      context: undefined,
      profileName,
      environmentId: this.effectiveEnvironmentId(),
      pageIds: new Set(),
      currentPageId: null,
      pid: chromeProcess.pid,
      userDataDir,
      proxyAuthExtensionDir,
      createdAt: extNow,
      lastAccessedAt: extNow,
    };
    registeredInstance = browserInstance;
    this.browsers.set(browserId, browserInstance);
    if (profileName) {
      this.profileToBrowserId.set(this.profileBrowserKey(profileName, browserInstance.environmentId), browserId);
    }
    if (exitedBeforeRegister) {
      this.cleanupStaleBrowser(browserId, profileName, browserInstance.environmentId);
      throw new Error('Chrome process exited before startup completed');
    }

    let pageId = '';
    try {
      if (!input.strictChromeForTesting) {
        pageId = this.pageRegistry.registerExtensionPage(browserId);
        browserInstance.pageIds.add(pageId);
        browserInstance.currentPageId = pageId;
      }
      await this.browserProcessRegistry?.registerBrowserProcess({
        browserId,
        profileName,
        userDataDir,
        pid: chromeProcess.pid,
        serverPid: this.host.pid(),
        mode: launchMode,
      });

      await this.waitForExtensionReady(browserId, chromeProcess, processOutput, {
        vmRuntimeKind: vmRuntime.kind,
        launchUrl,
      });

      // The bootstrap tab is not a session page. Require an acknowledged, explicitly mapped tab.
      if (input.strictChromeForTesting) {
        ({ pageId } = await this.openExtensionPage(browserId, input.navigateUrl));
      }
      if (recordVideo) {
        if (this.isExtensionRecordingDebugEnabled()) {
          this.logger?.log(
            'debug',
            `[ExtensionRecordingDebug] initialize recording browser=${browserInstance.id} page=${pageId} dir=${recordVideo.dir}`,
          );
        }
        this.initializeExtensionRecording(browserInstance, pageId, recordVideo);
        const recording = browserInstance.extensionRecording;
        if (recording) {
          void this.startExtensionRecording(browserInstance, recording).catch((error) => {
            this.logger?.log(
              'warn',
              `[BrowserService] Failed to eagerly start extension recording for browser "${browserInstance.id}" on page "${pageId}":`,
              { exception: error },
            );
          });
        }
      }
    } catch (error) {
      await this.closeBrowser(browserId).catch(() => {
        this.logger?.log('warn', '[BrowserService] Browser cleanup after a failed launch failed.');
      });
      throw error;
    }

    if (startupDelayMs && startupDelayMs > 0) {
      await this.delay(startupDelayMs);
    }

    return { browserInstance, pageId, process: chromeProcess };
  }

  private async waitForExtensionReady(
    browserId: string,
    chromeProcess: BrowserChildProcess,
    processOutput: { snapshot(): string },
    context: {
      vmRuntimeKind: ResolvedVmRuntime['kind'];
      launchUrl?: string;
    },
  ): Promise<void> {
    if (!this.webSocketHub && !this.extensionSessionRegistry) {
      return;
    }

    let exitCode: number | null = null;
    let exitSignal: string | null = null;
    let processError: Error | undefined;

    chromeProcess.once('exit', (code, signal) => {
      exitCode = code;
      exitSignal = signal;
    });
    chromeProcess.once('error', (error) => {
      processError = error;
    });

    let stableSince: number | null = null;
    let sawConnection = false;
    let connectionFlaps = 0;
    let longestStableConnectionMs = 0;
    let firstConnectedAt: number | null = null;
    let graceApplied = false;
    const startedAt = Date.now();
    const startupTimeoutMs = this.getExtensionStartupTimeoutMs(context.vmRuntimeKind);
    const startupGraceTimeoutMs = this.getExtensionStartupGraceTimeoutMs(context.vmRuntimeKind);
    const readyStabilityMs = this.getExtensionReadyStabilityMs();
    const startupPollIntervalMs = this.getExtensionStartupPollIntervalMs();
    let deadline = startedAt + startupTimeoutMs;

    while (true) {
      const now = Date.now();
      if (now >= deadline) {
        if (!graceApplied && processError === undefined && exitCode === null && exitSignal === null) {
          graceApplied = true;
          deadline = now + startupGraceTimeoutMs;
          continue;
        }
        break;
      }

      const readyState = this.getExtensionReadyState(browserId);
      if (readyState.connected) {
        sawConnection = true;
        if (readyState.explicit) {
          return;
        }
        stableSince ??= now;
        firstConnectedAt ??= now;
        longestStableConnectionMs = Math.max(longestStableConnectionMs, now - stableSince);
        if (now - stableSince >= readyStabilityMs) {
          return;
        }
      } else {
        if (stableSince !== null) {
          connectionFlaps += 1;
          longestStableConnectionMs = Math.max(longestStableConnectionMs, now - stableSince);
        }
        stableSince = null;
      }

      if (processError || exitCode !== null || exitSignal !== null) {
        break;
      }

      await Effect.runPromise(Effect.sleep(startupPollIntervalMs));
    }

    const finalReadyState = this.getExtensionReadyState(browserId);
    if (
      finalReadyState.connected &&
      (finalReadyState.explicit || (stableSince !== null && Date.now() - stableSince >= readyStabilityMs))
    ) {
      return;
    }

    const output = processOutput.snapshot();
    const logPath = await this.writeLaunchFailureLog(browserId, output);
    const details = [
      `Chrome extension browser "${browserId}" failed to become ready within ${startupTimeoutMs + (graceApplied ? startupGraceTimeoutMs : 0)}ms.`,
      `Ready state requires a stable session for ${readyStabilityMs}ms.`,
      `Observed connection: ${sawConnection ? 'yes' : 'no'}.`,
      sawConnection && firstConnectedAt !== null
        ? `First connection observed after ${Math.max(0, firstConnectedAt - startedAt)}ms.`
        : undefined,
      `Longest stable connection: ${longestStableConnectionMs}ms.`,
      connectionFlaps > 0 ? `Connection flaps: ${connectionFlaps}.` : undefined,
      graceApplied ? `Startup grace applied: ${startupGraceTimeoutMs}ms.` : undefined,
      context.launchUrl ? `Launch URL: ${context.launchUrl}.` : undefined,
      processError ? `Error: ${processError.message}` : undefined,
      exitCode !== null ? `Exit code: ${String(exitCode)}` : undefined,
      exitSignal ? `Signal: ${String(exitSignal)}` : undefined,
      logPath ? `Launch log: ${logPath}` : undefined,
    ]
      .filter(Boolean)
      .join(' ');

    throw new Error(details);
  }

  private getExtensionStartupTimeoutMs(vmRuntimeKind?: ResolvedVmRuntime['kind']): number {
    return vmRuntimeKind === 'docker' ? DOCKER_EXTENSION_STARTUP_TIMEOUT_MS : EXTENSION_STARTUP_TIMEOUT_MS;
  }

  private getExtensionStartupGraceTimeoutMs(vmRuntimeKind?: ResolvedVmRuntime['kind']): number {
    return vmRuntimeKind === 'docker' ? DOCKER_EXTENSION_STARTUP_GRACE_TIMEOUT_MS : EXTENSION_STARTUP_GRACE_TIMEOUT_MS;
  }

  private getExtensionReadyStabilityMs(): number {
    return EXTENSION_READY_STABILITY_MS;
  }

  private getExtensionStartupPollIntervalMs(): number {
    return EXTENSION_STARTUP_POLL_INTERVAL_MS;
  }

  private isRetryableExtensionLaunchError(error: Error): boolean {
    return /failed to become ready/i.test(error.message) || /Failed to start Chrome process/i.test(error.message);
  }

  private shouldSerializeChromeForTestingLaunch(vmRuntime: ResolvedVmRuntime): boolean {
    return (
      this.host.platform() === 'darwin' && vmRuntime.kind === 'host' && this.isChromeTestingAlias(vmRuntime.command)
    );
  }

  private async runSerializedChromeForTestingLaunch<T>(operation: () => Promise<T>): Promise<T> {
    const queueDeferred = Deferred.makeUnsafe<void>();
    const releaseQueue = () => {
      Deferred.doneUnsafe(queueDeferred, Exit.void);
    };
    const previousLaunch = BrowserService.chromeForTestingLaunchQueue;
    BrowserService.chromeForTestingLaunchQueue = Effect.runPromise(Deferred.await(queueDeferred));

    await previousLaunch;

    try {
      return await operation();
    } finally {
      releaseQueue?.();
    }
  }

  private getProfileLaunchTimeoutMs(): number {
    const configured = this.options.timeouts?.profileLaunchMs;
    return configured !== undefined && Number.isFinite(configured) && configured > 0
      ? configured
      : BrowserService.DEFAULT_PROFILE_LAUNCH_TIMEOUT_MS;
  }

  /**
   * Serializes launches that target the same profile so concurrent callers cannot
   * race on profileToBrowserId or the Chromium user-data-dir. The first caller
   * creates the browser; later callers observe it and reuse it (a new page). Waiting
   * on predecessors is bounded by the configured timeout, after which a
   * BrowserLaunchBusyError is thrown so the caller can retry or pick another profile.
   */
  /**
   * Run an operation serialized with launches and closes for the same profile.
   */
  public withProfileLock<T>(profileName: string, operation: () => Promise<T>): Promise<T> {
    return this.withProfileLaunchLock(profileName, operation);
  }

  private async withProfileLaunchLock<T>(profileName: string, operation: () => Promise<T>): Promise<T> {
    const lockKey = this.profileBrowserKey(profileName);
    const predecessor = this.profileLaunchTails.get(lockKey) ?? Promise.resolve();
    const mineDeferred = Deferred.makeUnsafe<void>();
    const releaseMine = () => {
      Deferred.doneUnsafe(mineDeferred, Exit.void);
    };
    const mine = Effect.runPromise(Deferred.await(mineDeferred));
    const myTail = predecessor.then(() => mine);
    this.profileLaunchTails.set(lockKey, myTail);

    const timeoutMs = this.getProfileLaunchTimeoutMs();
    const timedOut = await this.didTimeout(predecessor, timeoutMs);
    if (timedOut) {
      // Release our slot so queued successors advance behind the slow predecessor,
      // and prune our tail once predecessor settles if nothing queued behind us.
      releaseMine?.();
      void myTail.finally(() => {
        if (this.profileLaunchTails.get(lockKey) === myTail) {
          this.profileLaunchTails.delete(lockKey);
        }
      });
      throw new BrowserLaunchBusyError({ profileName, timeoutMs });
    }

    try {
      return await operation();
    } finally {
      releaseMine?.();
      if (this.profileLaunchTails.get(lockKey) === myTail) {
        this.profileLaunchTails.delete(lockKey);
      }
    }
  }

  private async didTimeout(promise: Promise<void>, timeoutMs: number): Promise<boolean> {
    return Effect.runPromise(
      Effect.raceFirst(
        Effect.promise(() => promise.then(() => false).catch(() => false)),
        Effect.sleep(timeoutMs).pipe(Effect.as(true)),
      ),
    );
  }

  private async delay(ms: number): Promise<void> {
    await Effect.runPromise(Effect.sleep(ms));
  }

  private getExtensionReadyState(browserId: string): { connected: boolean; explicit: boolean } {
    if (this.extensionSessionRegistry) {
      return {
        connected: Boolean(this.extensionSessionRegistry.getSessionByBrowserId(browserId)),
        explicit: true,
      };
    }

    return {
      connected: Boolean(this.webSocketHub?.hasConnection(browserId)),
      explicit: false,
    };
  }

  private hasExtensionConnection(browserId: string): boolean {
    return this.getExtensionReadyState(browserId).connected;
  }

  private canReuseExtensionBrowser(browserInstance: BrowserInstance): boolean {
    if ((browserInstance.mode !== 'extension' && browserInstance.mode !== 'vm') || !browserInstance.pid) {
      return false;
    }

    return this.isProcessRunning(browserInstance.pid) && this.hasExtensionConnection(browserInstance.id);
  }

  private async writeLaunchFailureLog(browserId: string, output: string): Promise<string | undefined> {
    if (!output.trim()) {
      return undefined;
    }

    try {
      const logPath = this.paths.join(this.host.tmpdir(), `${browserId}-launch.log`);
      await this.host.writeFile(logPath, output, 'utf8');
      return logPath;
    } catch {
      return undefined;
    }
  }

  private async prepareDockerRetryUserDataDir(userDataDir: string): Promise<string> {
    await this.delay(DOCKER_RETRY_CLEANUP_DELAY_MS);

    try {
      const lockManagerCleaned = await this.lockManager.cleanupOrphanedLocks(userDataDir);
      await this.cleanupExtensionSingletonArtifacts(userDataDir);
      return `${lockManagerCleaned ? 'cleaned' : 'checked'} ${userDataDir}`;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await this.cleanupExtensionSingletonArtifacts(userDataDir);
      return `lock-manager cleanup failed (${message}); singleton artifacts removed directly from ${userDataDir}`;
    }
  }

  private async cleanupExtensionSingletonArtifacts(userDataDir: string): Promise<void> {
    const artifactPaths = [
      this.paths.join(userDataDir, 'SingletonLock'),
      this.paths.join(userDataDir, 'SingletonCookie'),
      this.paths.join(userDataDir, 'SingletonSocket'),
      this.paths.join(userDataDir, 'lockfile'),
      this.paths.join(userDataDir, 'Default', 'LOCK'),
    ];

    for (const artifactPath of artifactPaths) {
      try {
        await this.host.rm(artifactPath, { force: true });
      } catch {
        this.logger?.log('warn', '[BrowserService] Browser singleton artifact cleanup failed.');
      }
    }
  }

  /**
   * Clean up stale browser references from maps and registry.
   * Called when a browser is detected as dead/disconnected.
   * Also cleans up orphaned lock files for extension mode browsers.
   */
  private cleanupStaleBrowser(browserId: string, profileName?: string, environmentId?: string): void {
    const existing = this.browsers.get(browserId);
    const resolvedEnvId = environmentId ?? existing?.environmentId;
    const externalProcess = existing?.externalProcess === true;
    const releaseShared = this.sharedBrowserReleases.get(browserId);
    this.sharedBrowserReleases.delete(browserId);
    void releaseShared?.().catch(() => {
      this.logger?.log('warn', '[BrowserService] Shared browser release failed.', {
        attributes: { reason: 'browser_close_failed' },
      });
    });
    if (profileName && !externalProcess) {
      const userDataDir = this.getExtensionUserDataDir(profileName, resolvedEnvId);
      void this.cleanupExtensionSingletonArtifacts(userDataDir).catch(() => {
        this.logger?.log('warn', '[BrowserService] Stale browser artifact cleanup failed.');
      });
      this.lockManager.cleanupOrphanedLocks(userDataDir).catch(() => {
        this.logger?.log('warn', '[BrowserService] Stale browser lock cleanup failed.');
      });
    }
    if (!externalProcess && !this.reservedBrowserIds.has(browserId)) {
      if (existing?.proxyAuthExtensionDir) {
        void removeProxyAuthExtension(existing.proxyAuthExtensionDir, this.paths, this.host).catch(() => undefined);
      }
      if (
        !existing?.profileName &&
        existing?.userDataDir &&
        this.isAnonymousExtensionUserDataDir(existing.userDataDir) &&
        !(existing.pid && this.isProcessRunning(existing.pid))
      ) {
        void this.host.rm(existing.userDataDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }

    const staleGeneration = existing ? this.instanceGenerations.get(existing) : undefined;
    if (this.browsers.get(browserId) === existing) {
      this.browsers.delete(browserId);
    }
    if (staleGeneration && staleGeneration.state() !== 'Closed' && staleGeneration.state() !== 'Failed') {
      staleGeneration.confirmTerminated();
    }
    if (!externalProcess)
      this.browserProcessRegistry?.releaseBrowserProcess(browserId).catch(() => {
        this.logger?.log('warn', '[BrowserService] Stale browser registry cleanup failed.');
      });
    if (profileName) {
      this.profileToBrowserId.delete(this.profileBrowserKey(profileName, resolvedEnvId));
    }
    // Playwright pages clean themselves up through their close handlers, but
    // extension pages have no such event and would otherwise keep resolving to
    // this dead browser until the idle reaper notices.
    this.releaseBrowserResources(browserId);
  }

  private initializeExtensionRecording(
    browserInstance: BrowserInstance,
    pageId: string,
    recordVideo: VideoRecordingOptions,
  ): void {
    const outputPath = this.paths.join(
      recordVideo.dir,
      `recording-${this.toSafeRecordingId(browserInstance.id)}-${browserInstance.createdAt.getTime()}.webm`,
    );
    this.initializeExtensionRecordingAtPath(browserInstance, pageId, outputPath);
  }

  private createExtensionRecordingSink(tempPath: string, outputPath: string): RecordingSinkHandle {
    return Effect.runSync(
      makeRecordingSink({
        tempPath,
        outputPath,
        storage: createFsRecordingSinkStorage(this.paths, this.host),
      }),
    );
  }

  private countActiveRecordings(exclude?: ExtensionRecordingSession): number {
    const active = new Set<ExtensionRecordingSession>();
    for (const instance of this.browsers.values()) {
      const recording = instance.extensionRecording;
      if (recording && recording !== exclude && recording.active) {
        active.add(recording);
      }
    }
    for (const recording of this.closingExtensionRecordings.values()) {
      if (recording !== exclude && recording.active) {
        active.add(recording);
      }
    }
    return active.size;
  }

  private ensureRecordingAdmissionSlot(browserId: string, exclude?: ExtensionRecordingSession): void {
    const activeCount = this.countActiveRecordings(exclude);
    if (activeCount >= BrowserService.MAX_ACTIVE_RECORDINGS) {
      throw new RecordingAdmissionError({
        statusCode: 429,
        code: 'max-active-recordings',
        message: `Cannot start recording for browser "${browserId}": maximum concurrent recordings (${BrowserService.MAX_ACTIVE_RECORDINGS}) reached.`,
      });
    }
  }

  private recordingSinkFailureToError(cause: unknown, browserId: string): Error {
    if (cause instanceof RecordingSinkError) {
      switch (cause.reason) {
        case 'in-flight-chunks-exceeded':
        case 'in-flight-bytes-exceeded':
          return new RecordingAdmissionError({ statusCode: 429, code: cause.reason, message: cause.message });
        case 'output-size-exceeded':
          return new RecordingAdmissionError({ statusCode: 413, code: cause.reason, message: cause.message });
        case 'closed':
          return new RecordingAdmissionError({
            statusCode: 409,
            code: cause.reason,
            message: `Recording for browser "${browserId}" is no longer accepting chunks: ${cause.message}`,
          });
        default:
          return new Error(cause.message);
      }
    }
    return cause instanceof Error ? cause : new Error(String(cause));
  }

  private async writeExtensionRecordingArtifactAtomically(
    recording: ExtensionRecordingSession,
    videoBase64: string,
    browserId: string,
  ): Promise<void> {
    if (recording.finalized) {
      throw new RecordingAdmissionError({
        statusCode: 409,
        code: 'closed',
        message: `Recording for browser "${browserId}" is already finalized; late artifact rejected.`,
      });
    }

    const videoBuffer = Result.getOrThrow(Base64.decodeLenient(videoBase64));
    if (videoBuffer.byteLength > DEFAULT_MAX_OUTPUT_BYTES) {
      throw new RecordingAdmissionError({
        statusCode: 413,
        code: 'output-size-exceeded',
        message: `Recording output size limit exceeded (max ${DEFAULT_MAX_OUTPUT_BYTES}).`,
      });
    }

    const aborted = await Effect.runPromise(recording.sink.abort('artifact-uploaded'));
    if (!aborted) {
      throw new RecordingAdmissionError({
        statusCode: 409,
        code: 'closed',
        message: `Recording for browser "${browserId}" is already finalized; late artifact rejected.`,
      });
    }

    const artifactTempPath = `${recording.outputPath}.artifact.part`;
    await this.host.mkdir(this.paths.dirname(recording.outputPath), { recursive: true });
    try {
      await this.host.writeFile(artifactTempPath, videoBuffer);
      await this.host.rename(artifactTempPath, recording.outputPath);
    } catch (error) {
      await this.host.rm(artifactTempPath, { force: true }).catch(() => undefined);
      throw error;
    }

    recording.chunkCount = 0;
    recording.chunkBytes = 0;
    recording.active = false;
    recording.finalized = true;
  }

  private initializeExtensionRecordingAtPath(
    browserInstance: BrowserInstance,
    pageId: string,
    outputPath: string,
  ): void {
    const chunkPath = `${outputPath}.part`;
    browserInstance.extensionRecording = {
      pageId,
      outputPath,
      chunkPath,
      active: false,
      chunkCount: 0,
      chunkBytes: 0,
      sink: this.createExtensionRecordingSink(chunkPath, outputPath),
      finalized: false,
    };
  }

  private async startExtensionRecording(
    browserInstance: BrowserInstance,
    recording: ExtensionRecordingSession,
  ): Promise<void> {
    if (!this.extensionTaskQueue) {
      throw new Error(`Extension recording task queue is unavailable for browser "${browserInstance.id}"`);
    }

    this.ensureRecordingAdmissionSlot(browserInstance.id, recording);

    if (this.isExtensionRecordingDebugEnabled()) {
      this.logger?.log(
        'debug',
        `[ExtensionRecordingDebug] queue start browser=${browserInstance.id} page=${recording.pageId} active=${recording.active}`,
      );
    }

    const result = await this.extensionTaskQueue.queueTask(
      'browser_start_recording',
      { pageId: recording.pageId },
      DEFAULT_TOOL_TIMEOUT_MS,
      browserInstance.id,
    );

    if (this.isExtensionRecordingDebugEnabled()) {
      this.logger?.log(
        'debug',
        `[ExtensionRecordingDebug] start result browser=${browserInstance.id} success=${result?.success === true} isError=${result?.result?.isError === true}`,
      );
    }

    if (!result.success || result.result?.isError) {
      const errorMessage = this.getExtensionTaskError(result);
      if (this.isExtensionRecordingAlreadyActiveError(errorMessage)) {
        recording.active = true;
        return;
      }

      throw new Error(errorMessage ?? `Failed to start extension recording for "${browserInstance.id}"`);
    }

    recording.active = true;
  }

  private isExtensionRecordingAlreadyActiveError(errorMessage?: string): boolean {
    if (!errorMessage) {
      return false;
    }

    return /active stream/i.test(errorMessage) || /recording already in progress/i.test(errorMessage);
  }

  private async attemptExtensionRecordingFinalization(
    browserId: string,
  ): Promise<{ completed: boolean; error?: Error }> {
    const finalizationPromise = this.finalizeExtensionRecording(browserId)
      .then(() => ({ completed: true as const }))
      .catch((error) => ({
        completed: true as const,
        error: error instanceof Error ? error : new Error(String(error)),
      }));

    const timeoutPromise = this.delay(EXTENSION_RECORDING_FINALIZE_TIMEOUT_MS).then(() => ({
      completed: false as const,
    }));
    return Promise.race([finalizationPromise, timeoutPromise]);
  }

  private async waitForExtensionRecordingArtifact(outputPath: string): Promise<boolean> {
    const startedAt = Date.now();

    while (Date.now() - startedAt < EXTENSION_RECORDING_ARTIFACT_WAIT_MS) {
      try {
        const stats = await this.host.stat(outputPath);
        if (stats.isFile() && stats.size > 0) {
          return true;
        }
      } catch {
        // File not ready yet.
      }

      await this.delay(EXTENSION_RECORDING_ARTIFACT_POLL_MS);
    }

    return false;
  }

  private async waitForExtensionRecordingArtifactOrChunks(
    recording: ExtensionRecordingSession,
  ): Promise<{ artifactReady: boolean; chunkReady: boolean }> {
    const startedAt = Date.now();

    while (Date.now() - startedAt < EXTENSION_RECORDING_ARTIFACT_WAIT_MS) {
      try {
        const artifactStats = await this.host.stat(recording.outputPath);
        if (artifactStats.isFile() && artifactStats.size > 0) {
          return { artifactReady: true, chunkReady: false };
        }
      } catch {
        // Artifact not ready yet.
      }

      try {
        const chunkStats = await this.host.stat(recording.chunkPath);
        if (chunkStats.isFile() && chunkStats.size > 0) {
          return { artifactReady: false, chunkReady: true };
        }
      } catch {
        // Chunks not ready yet.
      }

      await this.delay(EXTENSION_RECORDING_ARTIFACT_POLL_MS);
    }

    return { artifactReady: false, chunkReady: false };
  }

  private getExtensionRecordingSession(browserId: string): ExtensionRecordingSession | undefined {
    return this.browsers.get(browserId)?.extensionRecording ?? this.closingExtensionRecordings.get(browserId);
  }

  private async finalizeClosingExtensionRecording(browserId: string): Promise<void> {
    const recording = this.closingExtensionRecordings.get(browserId);
    if (!recording) {
      return;
    }

    try {
      const artifactState = await this.waitForExtensionRecordingArtifactOrChunks(recording);
      if (!artifactState.artifactReady && artifactState.chunkReady) {
        await this.persistExtensionRecordingArtifact(browserId);
      }
    } finally {
      this.closingExtensionRecordings.delete(browserId);
    }
  }

  private shouldCloseRecordedExtensionPageFirst(browserInstance: BrowserInstance): boolean {
    return (
      (browserInstance.mode === 'extension' || browserInstance.mode === 'vm') &&
      !!browserInstance.extensionRecording &&
      !!this.extensionTaskQueue
    );
  }

  private async closeRecordedExtensionPage(
    browserInstance: BrowserInstance,
    recording: ExtensionRecordingSession,
  ): Promise<void> {
    if (!this.extensionTaskQueue) {
      throw new Error(`Extension recording task queue is unavailable for browser "${browserInstance.id}"`);
    }

    if (browserInstance.pageIds.size <= 1) {
      const keepAliveResult = await this.extensionTaskQueue.queueTask(
        'browser_new_page',
        { url: 'about:blank', setAsCurrent: false },
        DEFAULT_TOOL_TIMEOUT_MS,
        browserInstance.id,
      );

      if (!keepAliveResult.success || keepAliveResult.result?.isError) {
        throw new Error(
          this.getExtensionTaskError(keepAliveResult) ??
            `Failed to create a keepalive tab for browser "${browserInstance.id}" before closing the recorded page`,
        );
      }
    }

    const result = await this.extensionTaskQueue.queueTask(
      'browser_close_page',
      { pageId: recording.pageId },
      DEFAULT_TOOL_TIMEOUT_MS,
      browserInstance.id,
    );

    if (!result.success || result.result?.isError) {
      throw new Error(
        this.getExtensionTaskError(result) ??
          `Failed to close the recorded page "${recording.pageId}" for browser "${browserInstance.id}"`,
      );
    }
  }

  private parseExtensionRecordingPayload(result: ExtensionTaskResult): { videoBase64?: string } {
    if (!result.success || result.result?.isError) {
      throw new Error(this.getExtensionTaskError(result) ?? 'Extension recording task failed');
    }

    const firstContent = result.result?.content[0];
    const text = firstContent?.type === 'text' ? firstContent.text : undefined;
    if (!text) {
      return {};
    }

    try {
      return JSON.parse(text) as { videoBase64?: string };
    } catch {
      throw new Error('Extension recording task returned invalid JSON payload');
    }
  }

  private getExtensionTaskError(result: ExtensionTaskResult): string | undefined {
    if (result.error) {
      return result.error;
    }

    const firstContent = result.result?.content[0];
    if (firstContent?.type === 'text') {
      return firstContent.text;
    }

    return undefined;
  }

  private toSafeRecordingId(browserId: string): string {
    return browserId.replace(/[^a-zA-Z0-9_-]+/g, '-');
  }

  private async persistExtensionRecordingChunksToArtifact(
    recording: ExtensionRecordingSession,
    browserId: string,
  ): Promise<boolean> {
    if (await this.hasPersistedExtensionRecordingArtifact(recording)) {
      await Effect.runPromise(recording.sink.abort('artifact-already-persisted'));
      recording.chunkCount = 0;
      recording.chunkBytes = 0;
      recording.finalized = true;
      return true;
    }

    const exit = await Effect.runPromiseExit(recording.sink.finalize);
    if (Exit.isSuccess(exit)) {
      recording.chunkCount = 0;
      recording.chunkBytes = 0;
      recording.finalized = true;
      return exit.value.persisted;
    }

    throw this.recordingSinkFailureToError(Cause.squash(exit.cause), browserId);
  }

  private async hasPersistedExtensionRecordingArtifact(recording: ExtensionRecordingSession): Promise<boolean> {
    try {
      const outputStats = await this.host.stat(recording.outputPath);
      return outputStats.isFile() && outputStats.size > 0;
    } catch {
      return false;
    }
  }

  private async clearExtensionRecordingChunkState(recording: ExtensionRecordingSession): Promise<void> {
    await Effect.runPromise(recording.sink.abort('chunk-state-cleared'));
    recording.chunkCount = 0;
    recording.chunkBytes = 0;

    try {
      await this.host.rm(recording.chunkPath, { force: true });
    } catch {
      this.logger?.log('warn', '[BrowserService] Recording chunk cleanup failed.');
    }
  }

  private buildContextOptions(
    profile: BrowserProfile | null,
    baseURL?: string,
    recordVideo?: VideoRecordingOptions,
  ): NonNullable<Parameters<Browser['newContext']>[0]> {
    const options: NonNullable<Parameters<Browser['newContext']>[0]> = {};

    if (baseURL) {
      options.baseURL = baseURL;
    }

    if (recordVideo) {
      options.recordVideo = recordVideo;
    }

    if (!profile) {
      return options;
    }

    if (profile.viewport) {
      options.viewport = profile.viewport;
    }

    if (profile.userAgent) {
      options.userAgent = profile.userAgent;
    }

    if (profile.locale) {
      options.locale = profile.locale;
    }

    if (profile.timezone) {
      options.timezoneId = profile.timezone;
    }

    if (profile.geolocation) {
      options.geolocation = profile.geolocation;
    }

    if (profile.permissions) {
      options.permissions = profile.permissions;
    }

    if (profile.colorScheme) {
      options.colorScheme = profile.colorScheme;
    }

    return options;
  }
}
