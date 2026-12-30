/**
 * AutomationRunner
 *
 * DESIGN PATTERNS:
 * - Service pattern for spec file execution
 * - Constructor injection; createBrowseRuntime wires the instances
 * - Single responsibility: spec execution management
 *
 * CODING STANDARDS:
 * - Use async/await for asynchronous operations
 * - Sessions track all pages created during spec execution
 *
 * AVOID:
 * - Global state for automation sessions
 */

import type { Path } from 'effect';

const textEncoder = new TextEncoder();

import type { TestFilter } from '../types/index.js';
import type { IBrowserService, LaunchOptions, VideoRecordingOptions } from './BrowserService.js';
import type { IPageRegistry } from './PageRegistry.js';
import type { ISetupRunner, SetupResult } from './SetupRunner.js';
import type { ISpecMetadataService } from './SpecMetadataService.js';
import type { ISpecRunner, SpecExecutionResult } from './SpecRunner.js';
import type { IWebServerManager, ServerStartResult } from './WebServerManager.js';

/**
 * Status of a spec session.
 */
export type AutomationStatus = 'pending' | 'running' | 'completed' | 'failed';

/**
 * Preset window position names for common layouts.
 */
export type WindowPositionPreset = 'right-half' | 'left-half' | 'top-half' | 'bottom-half' | 'center' | 'fullscreen';

/**
 * Screen dimensions for calculating window bounds.
 */
export interface ScreenDimensions {
  width: number;
  height: number;
}

/**
 * Window bounds configuration.
 */
export interface WindowBounds {
  /** Preset position name or custom bounds */
  preset?: WindowPositionPreset;
  /** Custom x position (overrides preset) */
  x?: number;
  /** Custom y position (overrides preset) */
  y?: number;
  /** Custom width (overrides preset) */
  width?: number;
  /** Custom height (overrides preset) */
  height?: number;
  /** Screen dimensions for preset calculations (defaults to 1920x1080) */
  screenDimensions?: ScreenDimensions;
}

/**
 * Represents a spec session tracking execution state.
 */
export interface AutomationRunSession {
  /** Unique session ID */
  id: string;
  /** Spec file path */
  scriptPath: string;
  /** Current status */
  status: AutomationStatus;
  /** All page IDs created during this session */
  pageIds: string[];
  /** Browser instance ID */
  browserId: string | null;
  /** Error message if failed */
  error: string | null;
  /** Creation timestamp */
  createdAt: Date;
  /** Last updated timestamp */
  updatedAt: Date;
}

/** Browser execution mode for spec running - only playwright mode supports spec execution */
export type SpecBrowserMode = 'playwright';

/**
 * Options for running a spec file.
 */
export interface RunSpecOptions {
  /** Spec file path to execute */
  specPath: string;
  /** Optional session ID (auto-generated if not provided) */
  automationId?: string;
  /** Keep browser open after spec execution completes */
  keepBrowserOpen?: boolean;
  /** Browser launch options */
  browserOptions?: LaunchOptions;
  /** Browser execution mode */
  mode?: SpecBrowserMode;
  /** Video recording options. Auto-enabled for extension mode */
  recordVideo?: VideoRecordingOptions;
  /** Existing browser ID to use instead of launching new browser */
  browserId?: string;
  /** Existing page ID to use instead of creating new page */
  pageId?: string;
  /** Window bounds configuration for positioning/sizing */
  windowBounds?: WindowBounds;
  /** Hooks file path to bundle with the spec for env setup */
  hooksPath?: string;
}

/**
 * Enhanced options for running a spec file with filtering and arguments.
 */
export interface RunSpecOptionsEnhanced extends RunSpecOptions {
  /** Filter to select which tests to run */
  testFilter?: TestFilter;
  /** Arguments to pass to the spec */
  specArgs?: Record<string, unknown>;
  /** Path to playwright.config.ts for loading MCP config */
  configPath?: string;
  /** Run setup file before spec execution */
  runSetup?: boolean;
  /** Start web server before spec execution */
  startServer?: boolean;
  /** Stop web server after spec execution */
  stopServerAfter?: boolean;
}

/**
 * Enhanced result of running a spec file with server and setup status.
 */
export interface RunSpecResultEnhanced extends RunSpecResult {
  /** Server start result if startServer was true */
  serverResult?: ServerStartResult;
  /** Setup execution result if runSetup was true */
  setupResult?: SetupResult;
}

/**
 * Result of running a spec file.
 */
export interface RunSpecResult {
  /** Session ID */
  automationId: string;
  /** Status after execution */
  status: AutomationStatus;
  /** Page IDs available for interaction */
  pageIds: string[];
  /** Browser instance ID */
  browserId: string | null;
  /** Spec execution result */
  specResult?: SpecExecutionResult;
}

export interface IAutomationRunner {
  /**
   * Runs a Playwright spec file.
   */
  runSpec(options: RunSpecOptions): Promise<RunSpecResult>;

  /**
   * Runs a Playwright spec file with filtering and enhanced options.
   * Orchestrates server start, setup execution, and spec run.
   */
  runSpecEnhanced(options: RunSpecOptionsEnhanced): Promise<RunSpecResultEnhanced>;

  /**
   * Gets a session by ID.
   */
  getSession(automationId: string): AutomationRunSession | undefined;

  /**
   * Lists all sessions.
   */
  listSessions(): AutomationRunSession[];

  /**
   * Stops a session.
   */
  stop(automationId: string): Promise<boolean>;
}

export const DEFAULT_MAX_AUTOMATION_SESSIONS = 100;
export const DEFAULT_MAX_AUTOMATION_SESSION_BYTES = 8 * 1024 * 1024;

export interface AutomationRunnerOptions {
  /** Maximum retained settled sessions before oldest completed/failed entries are evicted. Defaults to 100. */
  maxSessions?: number;
  /** Maximum estimated retained bytes across settled sessions before oldest completed/failed entries are evicted. Defaults to 8 MiB. */
  maxBytes?: number;
}

function estimateSessionBytes(session: AutomationRunSession): number {
  let bytes = 64;
  bytes += textEncoder.encode(session.id).byteLength;
  bytes += textEncoder.encode(session.scriptPath).byteLength;
  bytes += textEncoder.encode(session.status).byteLength;
  if (session.browserId) bytes += textEncoder.encode(session.browserId).byteLength;
  if (session.error) bytes += textEncoder.encode(session.error).byteLength;
  for (const pageId of session.pageIds) {
    bytes += textEncoder.encode(pageId).byteLength;
  }
  return bytes;
}

export class AutomationRunner implements IAutomationRunner {
  private sessions: Map<string, AutomationRunSession> = new Map();
  private sessionIdCounter = 0;
  private readonly maxSessions: number;
  private readonly maxBytes: number;

  constructor(
    private browserService: IBrowserService,
    private specRunner: ISpecRunner,
    private specMetadataService: ISpecMetadataService,
    private setupRunner: ISetupRunner,
    private webServerManager: IWebServerManager,
    private pageRegistry: IPageRegistry,
    private readonly paths: Pick<Path.Path, 'dirname' | 'resolve'>,
    options: AutomationRunnerOptions = {},
  ) {
    this.maxSessions = options.maxSessions ?? DEFAULT_MAX_AUTOMATION_SESSIONS;
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_AUTOMATION_SESSION_BYTES;
  }

  private admitSession(session: AutomationRunSession): void {
    const previous = this.sessions.get(session.id);
    if (previous && (previous.status === 'running' || previous.status === 'pending')) {
      throw new Error('Automation session is already active');
    }
    const bytes = estimateSessionBytes(session);
    if (bytes > this.maxBytes) throw new Error('Automation session exceeds byte limit');
    this.sessions.delete(session.id);
    if (!this.pruneSettledSessions(bytes)) throw new Error('Automation session capacity exhausted');
    this.sessions.set(session.id, session);
  }

  private pruneSettledSessions(reservedBytes = 0): boolean {
    const limit = this.maxSessions - (reservedBytes > 0 ? 1 : 0);
    let totalBytes = reservedBytes;
    for (const existing of this.sessions.values()) {
      totalBytes += estimateSessionBytes(existing);
    }
    for (const [id, existing] of this.sessions) {
      if (this.sessions.size <= limit && totalBytes <= this.maxBytes) {
        break;
      }
      if (existing.status === 'completed' || existing.status === 'failed') {
        totalBytes -= estimateSessionBytes(existing);
        this.sessions.delete(id);
      }
    }
    return this.sessions.size <= limit && totalBytes <= this.maxBytes;
  }

  /**
   * Runs a Playwright spec file.
   */
  async runSpec(options: RunSpecOptions): Promise<RunSpecResult> {
    const {
      specPath,
      automationId: providedId,
      keepBrowserOpen = false,
      browserOptions = {},
      browserId: existingBrowserId,
      pageId: existingPageId,
      hooksPath,
    } = options;

    const automationId = providedId ?? `spec-${++this.sessionIdCounter}`;

    const session: AutomationRunSession = {
      id: automationId,
      scriptPath: specPath,
      status: 'pending',
      pageIds: [],
      browserId: null,
      error: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    this.admitSession(session);
    const isExistingPage = !!(existingBrowserId && existingPageId);

    try {
      if (isExistingPage) {
        session.browserId = existingBrowserId!;
        session.pageIds.push(existingPageId!);
      }

      session.status = 'running';
      session.updatedAt = new Date();

      const specResult = await this.specRunner.executeSpec({
        specPath,
        sessionId: automationId,
        browserType: browserOptions.browserType,
        headless: browserOptions.headless,
        hooksPath,
        baseURL: browserOptions.baseURL,
        keepBrowserOpen,
      });

      if (keepBrowserOpen && specResult.browser) {
        const browserId = this.browserService.registerExternalBrowser(specResult.browser);
        session.browserId = browserId;

        if (specResult.keptPages?.length) {
          for (const kept of specResult.keptPages) {
            const newPageId = await this.pageRegistry.register({
              page: kept.page,
              context: kept.context,
              browserId,
              onClose: (pageId) => {
                const idx = session.pageIds.indexOf(pageId);
                if (idx >= 0) session.pageIds.splice(idx, 1);
              },
            });
            session.pageIds.push(newPageId);
          }
        }
      }

      session.status = 'completed';
      session.updatedAt = new Date();

      return {
        automationId,
        status: 'completed',
        pageIds: keepBrowserOpen || isExistingPage ? [...session.pageIds] : [],
        browserId: keepBrowserOpen || isExistingPage ? session.browserId : null,
        specResult,
      };
    } catch (error) {
      session.status = 'failed';
      session.error = error instanceof Error ? error.message : String(error);
      session.updatedAt = new Date();

      return {
        automationId,
        status: 'failed',
        pageIds: isExistingPage ? [...session.pageIds] : [],
        browserId: isExistingPage ? session.browserId : null,
      };
    } finally {
      this.pruneSettledSessions();
    }
  }

  /**
   * Runs a Playwright spec file with filtering and enhanced options.
   * Orchestrates server start, setup execution, and spec run.
   */
  async runSpecEnhanced(options: RunSpecOptionsEnhanced): Promise<RunSpecResultEnhanced> {
    const {
      specPath,
      automationId: providedId,
      keepBrowserOpen = false,
      browserOptions = {},
      testFilter,
      specArgs,
      configPath,
      runSetup = false,
      startServer = false,
      stopServerAfter = true,
      browserId: existingBrowserId,
      pageId: existingPageId,
      hooksPath,
    } = options;

    const automationId = providedId ?? `spec-${++this.sessionIdCounter}`;

    const session: AutomationRunSession = {
      id: automationId,
      scriptPath: specPath,
      status: 'pending',
      pageIds: [],
      browserId: null,
      error: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    this.admitSession(session);

    let serverResult: ServerStartResult | undefined;
    let setupResult: SetupResult | undefined;

    try {
      const config = configPath ? await this.specMetadataService.loadPlaywrightConfig(configPath) : null;
      const configDir = configPath ? this.paths.dirname(configPath) : this.paths.resolve('.');

      if (startServer && config?.webServer) {
        serverResult = await this.webServerManager.startServer(config.webServer, configDir);
      }

      const isExistingPage = !!(existingBrowserId && existingPageId);

      if (isExistingPage) {
        session.browserId = existingBrowserId!;
        session.pageIds.push(existingPageId!);
      }

      session.status = 'running';
      session.updatedAt = new Date();

      if (runSetup && config?.setupFile) {
        const setupPath = config.setupFile.startsWith('/') ? config.setupFile : `${configDir}/${config.setupFile}`;
        const setupExport = config.setupExport ?? 'default';

        const launchResult = await this.browserService.launch(browserOptions);
        try {
          setupResult = await this.setupRunner.runSetup(setupPath, setupExport, {
            browser: launchResult.browserInstance.browser,
            context: launchResult.browserInstance.context!,
            page: launchResult.page,
          });

          if (!setupResult.success) {
            throw new Error(setupResult.error ?? 'Setup failed');
          }
        } finally {
          await this.browserService.closeBrowser(launchResult.browserInstance.id);
        }
      }

      const specResult = await this.specRunner.executeSpecEnhanced({
        specPath,
        sessionId: automationId,
        browserType: browserOptions.browserType,
        headless: browserOptions.headless,
        testFilter,
        specArgs: { ...specArgs, ...setupResult?.state },
        hooksPath,
        baseURL: browserOptions.baseURL,
        keepBrowserOpen,
      });

      if (keepBrowserOpen && specResult.browser) {
        const browserId = this.browserService.registerExternalBrowser(specResult.browser);
        session.browserId = browserId;

        if (specResult.keptPages?.length) {
          for (const kept of specResult.keptPages) {
            const newPageId = await this.pageRegistry.register({
              page: kept.page,
              context: kept.context,
              browserId,
              onClose: (pageId) => {
                const idx = session.pageIds.indexOf(pageId);
                if (idx >= 0) session.pageIds.splice(idx, 1);
              },
            });
            session.pageIds.push(newPageId);
          }
        }
      }

      session.status = 'completed';
      session.updatedAt = new Date();

      if (stopServerAfter && serverResult?.started) {
        await this.webServerManager.stopServer();
      }

      return {
        automationId,
        status: 'completed',
        pageIds: keepBrowserOpen || isExistingPage ? [...session.pageIds] : [],
        browserId: keepBrowserOpen || isExistingPage ? session.browserId : null,
        specResult,
        serverResult,
        setupResult,
      };
    } catch (error) {
      session.status = 'failed';
      session.error = error instanceof Error ? error.message : String(error);
      session.updatedAt = new Date();

      if (stopServerAfter && serverResult?.started) {
        await this.webServerManager.stopServer();
      }

      const isExistingPage = !!(existingBrowserId && existingPageId);

      return {
        automationId,
        status: 'failed',
        pageIds: isExistingPage ? [...session.pageIds] : [],
        browserId: isExistingPage ? session.browserId : null,
        serverResult,
        setupResult,
      };
    } finally {
      this.pruneSettledSessions();
    }
  }

  /**
   * Gets a session by ID.
   */
  getSession(automationId: string): AutomationRunSession | undefined {
    return this.sessions.get(automationId);
  }

  /**
   * Lists all sessions.
   */
  listSessions(): AutomationRunSession[] {
    return Array.from(this.sessions.values());
  }

  /**
   * Stops a session.
   */
  async stop(automationId: string): Promise<boolean> {
    const session = this.sessions.get(automationId);
    if (!session) {
      return false;
    }

    if (session.browserId) {
      await this.browserService.closeBrowser(session.browserId);
    }

    session.status = 'completed';
    session.updatedAt = new Date();

    return true;
  }
}
