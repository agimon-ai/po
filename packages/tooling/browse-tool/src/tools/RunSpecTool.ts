/**
 * RunSpecTool
 *
 * DESIGN PATTERNS:
 * - Tool pattern with getDefinition() and execute() methods
 * - Service delegation for business logic
 * - JSON Schema validation for inputs
 *
 * CODING STANDARDS:
 * - Implement Tool interface from ../types
 * - Use TOOL_NAME constant with snake_case (e.g., 'run_spec')
 * - Return CallToolResult with content array
 * - Handle errors with isError flag
 * - Delegate complex logic to AutomationRunner service
 *
 * AVOID:
 * - Complex business logic in execute method
 * - Unhandled promise rejections
 * - Missing input validation
 */

import type { CallToolResult } from '@modelcontextprotocol/server';
import { type Path, Result } from 'effect';
import { Base64 } from 'effect/encoding';
import { z } from 'zod';

import type { IAutomationRunner } from '../services/AutomationRunner.js';
import { ExtensionPageProxy } from '../services/ExtensionPageProxy.js';
import type { IExtensionSessionRegistry } from '../services/ExtensionSessionRegistry.js';
import type { ExtensionSpecExecutionResult, IExtensionSpecRunner } from '../services/ExtensionSpecRunner.js';
import type { ExtensionTaskQueue } from '../services/ExtensionTaskQueue.js';
import type { IPageRegistry, PageEntry } from '../services/PageRegistry.js';
import type { ISpecBundlerService } from '../services/SpecBundlerService.js';
import type { ISpecMetadataService } from '../services/SpecMetadataService.js';
import type { TestFilter, Tool, ToolDefinition, ToolFileSystem } from '../types/index.js';
import { isOwnedByOtherAgent } from '../utils/ownerContext.js';

/** Execution mode for running specs */
export type SpecExecutionMode = 'playwright' | 'extension';

/** Result returned by a hooks file's setup() function */
export interface HooksResult {
  baseURL?: string;
}

const HOOKS_FILENAME = 'run-spec-hooks.ts';
const MAX_HOOKS_SEARCH_DEPTH = 4;
const DEFAULT_VIDEO_SIZE = { width: 1920, height: 1080 };
const EXTENSION_HEARTBEAT_MAX_AGE_MS = 15_000;

interface ExtensionTargetPreflight {
  browserId: string;
  heartbeatAgeMs: number;
  pageId: string;
  remapped: boolean;
  requestedPageId: string;
}

interface RunSpecToolInput {
  /** Path to the Playwright spec file */
  specPath: string;
  /** Optional automation session ID */
  automationId?: string;
  /** Execution mode: 'playwright' for standard Playwright, 'extension' for Chrome extension mode */
  mode?: SpecExecutionMode;
  /** Browser ID to use (required for extension mode) */
  browserId?: string;
  /** Page ID to use (required for extension mode) */
  pageId?: string;
  /** Browser type to use */
  browserType?: 'chromium' | 'firefox' | 'webkit';
  /** Run browser in headless mode */
  headless?: boolean;
  /** Base URL for relative navigation (e.g., page.goto('/')) */
  baseURL?: string;
  /** Keep browser open after spec execution completes */
  keepBrowserOpen?: boolean;
  /** Path to playwright.config.ts for loading project settings */
  configPath?: string;
  /** Explicit path to run-spec-hooks.ts file. Skips auto-discovery when provided. */
  hooksPath?: string;
  /** Environment variables to set before running the spec. Applied before hooks execution. */
  env?: Record<string, string>;
  /** Run only the test with this exact name */
  testName?: string;
  /** Run only tests matching this regex pattern */
  testPattern?: string;
  /** Run only tests marked with test.only() */
  onlyMarked?: boolean;
  /** Run only tests in describe blocks matching this pattern */
  describeFilter?: string;
  /** Arguments to pass to the spec (available as fixtures.specArgs) */
  specArgs?: Record<string, unknown>;
  /** Load specArgs from environment variables using spec's envPrefix */
  loadArgsFromEnv?: boolean;
  /** Directory to save video recordings. Supported in both playwright and extension modes. */
  videoDir?: string;
}

export const RunSpecToolInputSchema = z.object({
  specPath: z.string().describe('Absolute path to the Playwright spec file to execute'),
  automationId: z.string().optional().describe('Optional automation session ID (auto-generated if not provided)'),
  mode: z
    .enum(['playwright', 'extension'])
    .optional()
    .default('playwright')
    .describe('Execution mode: playwright (standard) or extension (Chrome extension)'),
  browserId: z.string().optional().describe('Browser ID to use (required for extension mode)'),
  pageId: z.string().optional().describe('Page ID to use (required for extension mode)'),
  browserType: z
    .enum(['chromium', 'firefox', 'webkit'])
    .optional()
    .default('chromium')
    .describe('Browser type to use (only applies to playwright mode)'),
  headless: z
    .boolean()
    .optional()
    .default(true)
    .describe('Run browser in headless mode (only applies to playwright mode)'),
  baseURL: z
    .string()
    .optional()
    .describe('Base URL for relative navigation (e.g., page.goto("/") will use this as the base)'),
  keepBrowserOpen: z
    .boolean()
    .optional()
    .default(false)
    .describe('Keep browser open after spec execution completes for further interaction'),
  hooksPath: z
    .string()
    .optional()
    .describe(
      'Explicit absolute path to run-spec-hooks.ts file. Skips auto-discovery when provided. The source directory is injected as process.env.__HOOKS_SOURCE_DIR__ so hooks can resolve paths relative to their original location.',
    ),
  env: z
    .record(z.string(), z.string())
    .optional()
    .describe(
      'Environment variables to set before running the spec. Applied before hooks execution. Useful for passing config like API endpoints without relying on hooks file path resolution.',
    ),
  testName: z.string().optional().describe('Filter by exact test name'),
  testPattern: z.string().optional().describe('Filter by regex pattern on full test title (e.g., "login.*success")'),
  onlyMarked: z.boolean().optional().default(false).describe('Run only tests marked with test.only()'),
  describeFilter: z.string().optional().describe('Filter by describe block name pattern'),
  specArgs: z
    .record(z.string(), z.unknown())
    .optional()
    .describe('Arguments to pass to the spec (available as fixtures.specArgs)'),
  loadArgsFromEnv: z
    .boolean()
    .optional()
    .default(false)
    .describe("Load specArgs from environment variables using spec's envPrefix export"),
  videoDir: z
    .string()
    .optional()
    .describe('Absolute directory path to save video recordings. Supported in both playwright and extension modes.'),
});

export class RunSpecTool implements Tool<RunSpecToolInput> {
  static readonly TOOL_NAME = 'run_spec';

  constructor(
    private automationRunner: IAutomationRunner,
    private specMetadataService: ISpecMetadataService,
    private extensionSpecRunner: IExtensionSpecRunner,
    private extensionTaskQueue: ExtensionTaskQueue,
    private specBundlerService: ISpecBundlerService,
    private pageRegistry: IPageRegistry | undefined,
    private extensionSessionRegistry: IExtensionSessionRegistry | undefined,
    private readonly paths: Pick<Path.Path, 'dirname' | 'isAbsolute' | 'join' | 'resolve'>,
    private readonly fs: Pick<ToolFileSystem, 'access' | 'mkdir' | 'writeFile'>,
    private readonly envTarget?: Record<string, string | undefined>,
    private readonly logger?: Pick<import('../services/TelemetryService.js').ITelemetryService, 'log'>,
  ) {}

  getInputSchema(): z.ZodObject<z.ZodRawShape> {
    return RunSpecToolInputSchema;
  }

  getDefinition(): ToolDefinition {
    return {
      name: RunSpecTool.TOOL_NAME,
      description:
        'Runs a Playwright spec file with optional test filtering and dynamic arguments. Supports filtering by test name, pattern, or test.only markers.',
      inputSchema: z.toJSONSchema(RunSpecToolInputSchema, { reused: 'inline' }),
    };
  }

  async execute(input: RunSpecToolInput): Promise<CallToolResult> {
    const startedAt = Date.now();
    let hooksDurationMs: number;

    if (!this.paths.isAbsolute(input.specPath)) {
      return {
        content: [
          {
            type: 'text',
            text: 'Error: specPath must be an absolute path (e.g., /project/tests/my-spec.ts)',
          },
        ],
        isError: true,
      };
    }

    if (input.hooksPath && !this.paths.isAbsolute(input.hooksPath)) {
      return {
        content: [
          {
            type: 'text',
            text: 'Error: hooksPath must be an absolute path',
          },
        ],
        isError: true,
      };
    }

    if (input.videoDir && !this.paths.isAbsolute(input.videoDir)) {
      return {
        content: [
          {
            type: 'text',
            text: 'Error: videoDir must be an absolute path',
          },
        ],
        isError: true,
      };
    }

    try {
      if (input.env && this.envTarget) {
        for (const [key, value] of Object.entries(input.env)) {
          this.envTarget[key] = value;
        }
      }

      // Discover hooks file path — it will be bundled into the spec
      // so setup() runs before any spec module-level code.
      // We still run hooks separately to extract baseURL for the browser context.
      const resolvedHooksPath = await this.resolveHooksPath(input.specPath, input.hooksPath);
      const hooksStartedAt = Date.now();
      const hooksResult = resolvedHooksPath ? await this.runHooks(resolvedHooksPath) : null;
      hooksDurationMs = Date.now() - hooksStartedAt;
      if (hooksResult?.baseURL && !input.baseURL) {
        input.baseURL = hooksResult.baseURL;
      }

      const mode = input.mode ?? 'playwright';
      const executionStartedAt = Date.now();
      let result: CallToolResult;

      if (mode === 'extension') {
        result = await this.executeExtensionMode(input);
      } else {
        const hasEnhancedOptions =
          input.testName || input.testPattern || input.onlyMarked || input.describeFilter || input.loadArgsFromEnv;
        result = hasEnhancedOptions
          ? await this.executeEnhanced(input, resolvedHooksPath)
          : await this.executeBasic(input, resolvedHooksPath);
      }

      return this.addExecutionMetadata(result, {
        executionMs: Date.now() - executionStartedAt,
        hooksMs: hooksDurationMs,
        totalMs: Date.now() - startedAt,
      });
    } catch (error) {
      return {
        content: [
          {
            type: 'text',
            text: `Error: ${error instanceof Error ? error.message : 'Unknown error'}`,
          },
        ],
        isError: true,
      };
    }
  }

  private addExecutionMetadata(
    result: CallToolResult,
    timings: { executionMs: number; hooksMs: number; totalMs: number },
  ): CallToolResult {
    const firstContent = result.content[0];
    let payload: Record<string, unknown> | undefined;
    if (firstContent?.type === 'text') {
      try {
        const parsed = JSON.parse(firstContent.text) as unknown;
        payload = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : undefined;
      } catch {
        payload = undefined;
      }
    }

    const specResult =
      typeof payload?.specResult === 'object' && payload.specResult !== null
        ? (payload.specResult as Record<string, unknown>)
        : payload;
    const incomplete = specResult?.outcome === 'incomplete' || payload?.status === 'incomplete';
    const specFailed = specResult?.success === false || payload?.status === 'failed';
    const category = result.isError
      ? incomplete
        ? 'incomplete_run'
        : specFailed
          ? 'spec_failure'
          : 'infrastructure_failure'
      : 'success';

    return {
      ...result,
      structuredContent: {
        ...(result.structuredContent && typeof result.structuredContent === 'object' ? result.structuredContent : {}),
        outcome: {
          category,
          failedTests: typeof specResult?.failed === 'number' ? specResult.failed : 0,
          passedTests: typeof specResult?.passed === 'number' ? specResult.passed : 0,
          timings,
        },
      },
    };
  }

  /**
   * Finds a run-spec-hooks.ts file by walking up from the spec directory
   * up to MAX_HOOKS_SEARCH_DEPTH levels. Returns the first match found.
   */
  private async findHooksFile(specPath: string): Promise<string | null> {
    let currentDir = this.paths.dirname(specPath);

    for (let depth = 0; depth < MAX_HOOKS_SEARCH_DEPTH; depth++) {
      const hooksPath = this.paths.join(currentDir, HOOKS_FILENAME);
      if (
        await this.fs.access(hooksPath).then(
          () => true,
          () => false,
        )
      ) {
        return hooksPath;
      }
      const parentDir = this.paths.dirname(currentDir);
      if (parentDir === currentDir) break;
      currentDir = parentDir;
    }

    return null;
  }

  /**
   * Bundles and executes the hooks file, calling its setup() export.
   * Injects the original source directory as process.env.__HOOKS_SOURCE_DIR__
   * so hooks can resolve paths relative to their original location.
   */
  private async runHooks(hooksPath: string): Promise<HooksResult | undefined> {
    const sourceDir = this.paths.dirname(this.paths.resolve(hooksPath));
    const bundleResult = await this.specBundlerService.bundle(hooksPath);
    try {
      if (this.envTarget) {
        this.envTarget.__HOOKS_SOURCE_DIR__ = sourceDir;
      }
      const hooksModule = await import(`${bundleResult.outputPath}?t=${Date.now()}`);
      if (typeof hooksModule.setup === 'function') {
        return await hooksModule.setup();
      }
      return undefined;
    } finally {
      if (this.envTarget) {
        this.envTarget.__HOOKS_SOURCE_DIR__ = undefined;
      }
      await bundleResult.cleanup();
    }
  }

  /**
   * Resolves the hooks file path for a spec. Returns absolute path or null.
   * When explicitHooksPath is provided, skips auto-discovery.
   */
  private async resolveHooksPath(specPath: string, explicitHooksPath?: string): Promise<string | null> {
    return explicitHooksPath ? this.paths.resolve(explicitHooksPath) : this.findHooksFile(specPath);
  }

  private async executeExtensionMode(input: RunSpecToolInput): Promise<CallToolResult> {
    if (!input.pageId || !input.browserId) {
      return {
        content: [
          {
            type: 'text',
            text: 'Error: pageId and browserId are required for extension mode',
          },
        ],
        isError: true,
      };
    }

    const preflight = this.preflightExtensionTarget(input.pageId, input.browserId);
    if ('error' in preflight) {
      return preflight.error;
    }

    input.pageId = preflight.target.pageId;
    // Built per call: a spec run is long, and a shared proxy would let another
    // agent's retarget redirect this run's page mid-spec.
    const extensionPageProxy = new ExtensionPageProxy(this.extensionTaskQueue, this.paths, this.fs);
    extensionPageProxy.setTarget(preflight.target.pageId, input.browserId);

    let specArgs = input.specArgs ?? {};

    if (input.loadArgsFromEnv) {
      const metadata = await this.specMetadataService.extractSpecMetadata(input.specPath);
      if (metadata.argsSchema && metadata.envPrefix) {
        const envArgs = this.specMetadataService.parseArgsFromEnv(metadata.argsSchema, metadata.envPrefix);
        specArgs = { ...envArgs, ...specArgs };
      }
    }

    const testFilter: TestFilter = {};
    if (input.testName) testFilter.testName = input.testName;
    if (input.testPattern) testFilter.testPattern = input.testPattern;
    if (input.onlyMarked) testFilter.onlyMarked = input.onlyMarked;
    if (input.describeFilter) testFilter.describeFilter = input.describeFilter;

    const sessionId = input.automationId ?? `ext-spec-${Date.now()}`;

    const shouldRecord = !!input.videoDir;

    if (shouldRecord) {
      await extensionPageProxy.startRecording();
    }

    let result: ExtensionSpecExecutionResult | undefined;
    try {
      result = await this.extensionSpecRunner.executeSpec({
        specPath: input.specPath,
        sessionId,
        testFilter: Object.keys(testFilter).length > 0 ? testFilter : undefined,
        specArgs: Object.keys(specArgs).length > 0 ? specArgs : undefined,
        page: extensionPageProxy,
      });
    } finally {
      if (shouldRecord && input.videoDir) {
        try {
          const videoBase64 = await extensionPageProxy.stopRecording();
          if (videoBase64) {
            await this.fs.mkdir(input.videoDir, { recursive: true });
            const videoPath = this.paths.join(input.videoDir, `recording-${sessionId}.webm`);
            await this.fs.writeFile(videoPath, Result.getOrThrow(Base64.decodeLenient(videoBase64)));
            if (result) result.videoPath = videoPath;
          }
        } catch (error) {
          const warning = `Recording cleanup failed: ${error instanceof Error ? error.message : String(error)}`;
          if (result) (result.warnings ??= []).push(warning);
          else this.logger?.log('warn', warning);
        }
      }
    }

    return this.formatExtensionResult(result, preflight.target);
  }

  private preflightExtensionTarget(
    requestedPageId: string,
    browserId: string,
  ): { target: ExtensionTargetPreflight } | { error: CallToolResult } {
    if (!this.pageRegistry || !this.extensionSessionRegistry) {
      return {
        error: this.extensionPreflightError(
          'BROWSER_EXTENSION_PREFLIGHT_UNAVAILABLE',
          'Extension target registries are unavailable.',
          requestedPageId,
          browserId,
        ),
      };
    }

    const session = this.extensionSessionRegistry.getSessionByBrowserId(browserId);
    if (!session) {
      return {
        error: this.extensionPreflightError(
          'BROWSER_EXTENSION_SESSION_MISSING',
          `No live extension session is registered for browser ${browserId}.`,
          requestedPageId,
          browserId,
        ),
      };
    }

    const heartbeatAgeMs = Math.max(0, Date.now() - session.lastHeartbeatAt.getTime());
    if (heartbeatAgeMs > EXTENSION_HEARTBEAT_MAX_AGE_MS) {
      return {
        error: this.extensionPreflightError(
          'BROWSER_EXTENSION_SESSION_STALE',
          `Extension session heartbeat is stale by ${heartbeatAgeMs}ms.`,
          requestedPageId,
          browserId,
          heartbeatAgeMs,
        ),
      };
    }

    const requestedPage = this.pageRegistry.get(requestedPageId);
    if (requestedPage && isOwnedByOtherAgent(requestedPage)) {
      return {
        error: this.extensionPreflightError(
          'BROWSER_EXTENSION_PAGE_OWNERSHIP_MISMATCH',
          `Page ${requestedPageId} belongs to another agent session.`,
          requestedPageId,
          browserId,
          heartbeatAgeMs,
        ),
      };
    }

    const requestedPageIsValid = requestedPage?.mode === 'extension' && requestedPage.browserId === browserId;
    if (requestedPageIsValid) {
      return {
        target: {
          browserId,
          heartbeatAgeMs,
          pageId: requestedPageId,
          remapped: false,
          requestedPageId,
        },
      };
    }

    const recoveryCandidates = this.pageRegistry
      .findByBrowser(browserId)
      .filter((page): page is PageEntry => page.mode === 'extension' && !isOwnedByOtherAgent(page));
    if (recoveryCandidates.length !== 1) {
      return {
        error: this.extensionPreflightError(
          'BROWSER_EXTENSION_PAGE_UNRESOLVED',
          `Page ${requestedPageId} is stale or does not belong to browser ${browserId}, and exactly one replacement page could not be resolved.`,
          requestedPageId,
          browserId,
          heartbeatAgeMs,
        ),
      };
    }

    return {
      target: {
        browserId,
        heartbeatAgeMs,
        pageId: recoveryCandidates[0].id,
        remapped: true,
        requestedPageId,
      },
    };
  }

  private extensionPreflightError(
    code: string,
    reason: string,
    pageId: string,
    browserId: string,
    heartbeatAgeMs?: number,
  ): CallToolResult {
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              status: 'incomplete',
              code,
              reason,
              browserId,
              pageId,
              heartbeatAgeMs,
            },
            null,
            2,
          ),
        },
      ],
      isError: true,
    };
  }

  private async executeBasic(input: RunSpecToolInput, hooksPath?: string | null): Promise<CallToolResult> {
    const result = await this.automationRunner.runSpec({
      specPath: input.specPath,
      automationId: input.automationId,
      browserId: input.browserId,
      pageId: input.pageId,
      keepBrowserOpen: input.keepBrowserOpen ?? false,
      recordVideo: input.videoDir ? { dir: input.videoDir, size: DEFAULT_VIDEO_SIZE } : undefined,
      browserOptions: {
        browserType: input.browserType,
        headless: input.headless,
        baseURL: input.baseURL,
      },
      hooksPath: hooksPath ?? undefined,
    });

    return this.formatResult(result, input.keepBrowserOpen ?? false);
  }

  private async executeEnhanced(input: RunSpecToolInput, hooksPath?: string | null): Promise<CallToolResult> {
    let specArgs = input.specArgs ?? {};

    if (input.loadArgsFromEnv) {
      const metadata = await this.specMetadataService.extractSpecMetadata(input.specPath);
      if (metadata.argsSchema && metadata.envPrefix) {
        const envArgs = this.specMetadataService.parseArgsFromEnv(metadata.argsSchema, metadata.envPrefix);
        specArgs = { ...envArgs, ...specArgs };
      }
    }

    const testFilter: TestFilter = {};
    if (input.testName) testFilter.testName = input.testName;
    if (input.testPattern) testFilter.testPattern = input.testPattern;
    if (input.onlyMarked) testFilter.onlyMarked = input.onlyMarked;
    if (input.describeFilter) testFilter.describeFilter = input.describeFilter;

    const result = await this.automationRunner.runSpecEnhanced({
      specPath: input.specPath,
      automationId: input.automationId,
      browserId: input.browserId,
      pageId: input.pageId,
      keepBrowserOpen: input.keepBrowserOpen ?? false,
      recordVideo: input.videoDir ? { dir: input.videoDir, size: DEFAULT_VIDEO_SIZE } : undefined,
      browserOptions: {
        browserType: input.browserType,
        headless: input.headless,
        baseURL: input.baseURL,
      },
      testFilter: Object.keys(testFilter).length > 0 ? testFilter : undefined,
      specArgs: Object.keys(specArgs).length > 0 ? specArgs : undefined,
      hooksPath: hooksPath ?? undefined,
    });

    return this.formatResult(result, input.keepBrowserOpen ?? false);
  }

  private formatResult(
    result: Awaited<ReturnType<IAutomationRunner['runSpec']>>,
    keepBrowserOpen: boolean,
  ): CallToolResult {
    const message =
      result.status === 'completed'
        ? keepBrowserOpen
          ? 'Spec completed. Browser kept open for further interaction.'
          : 'Spec completed.'
        : keepBrowserOpen
          ? 'Spec failed. Browser kept open for further interaction.'
          : 'Spec failed.';
    const isError = result.status !== 'completed' || result.specResult?.success === false;

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              automationId: result.automationId,
              status: result.status,
              pageIds: result.pageIds,
              browserId: result.browserId,
              specResult: result.specResult,
              warnings: result.specResult?.warnings,
              message,
            },
            null,
            2,
          ),
        },
      ],
      ...(isError ? { isError: true } : {}),
    };
  }

  private formatExtensionResult(
    result: ExtensionSpecExecutionResult,
    preflight: ExtensionTargetPreflight,
  ): CallToolResult {
    const message =
      result.outcome === 'incomplete'
        ? `Spec incomplete: ${result.incompleteReason}`
        : result.success
          ? `Spec completed: ${result.passed}/${result.totalTests} tests passed`
          : `Spec failed: ${result.failed}/${result.totalTests} tests failed`;

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              sessionId: result.sessionId,
              status: result.outcome,
              discoveredTests: result.discoveredTests,
              totalTests: result.totalTests,
              passed: result.passed,
              failed: result.failed,
              duration: result.duration,
              handoffOccurred: result.handoffOccurred,
              testResults: result.testResults,
              videoPath: result.videoPath,
              warnings: result.warnings,
              incompleteReason: result.incompleteReason,
              preflight,
              message,
            },
            null,
            2,
          ),
        },
      ],
      isError: !result.success,
    };
  }
}
