/**
 * Browser runtime composition
 *
 * `createBrowseRuntime` wires every service and tool by hand from one
 * `BrowseOptions` object. It reads no environment variables and registers no
 * `process` listeners, so a host can create and dispose it in-process.
 * `browseOptionsFromEnv` maps the legacy environment variables for the
 * command-line entry points only.
 */

import { createNodeTelemetryHost, type NodeTelemetryHost } from '@agimon-ai/po-logsink';
import type { RegistryClient } from '@agimon-ai/po-registry-client';
import { createNodeRegistryClient } from '@agimon-ai/po-registry-client/node';
import { Cause, Context, Effect, Exit, FiberSet, Layer, type Path, Scope } from 'effect';

import {
  nodeBrowserServiceHost,
  nodeChromeForTestingHost,
  nodeCodeSnippetFs,
  nodeCwd,
  nodeDockerChromeForTestingHost,
  nodeEmitWarning,
  nodeEnvironmentPartitionCrypto,
  nodeExecFile,
  nodeGetProcessCommandLine,
  nodeIsProcessAlive,
  nodeLinkTokenCrypto,
  nodeLockFs,
  nodeOwnerContextHost,
  nodePaths,
  nodePlatform,
  nodeProcessEnv,
  nodeProcessRecord,
  nodeProfileFs,
  nodeProfileHost,
  nodeProxyAuthExtensionHost,
  nodeProxyConfigHost,
  nodeReadFileUtf8,
  nodeSpecBundlerFs,
  nodeSpecDiscoveryFs,
  nodeSpecMetadataFs,
  nodeStealthLauncherHost,
  nodeTestInfoFs,
  nodeToolFs,
  nodeWorkspaceRootFs,
} from '../bin/nodeHost.js';
import { createNodeWebServerProcessHost } from '../bin/transportHost.js';
import { bindExtensionLinkTokenCrypto, ExtensionLinkTokens } from '../server/extensionLinkTokens.js';
import { AutomationRunner } from '../services/AutomationRunner.js';
import { BrowserLockManager } from '../services/BrowserLockManager.js';
import { processCapacity } from '../services/BrowserProcessAdmission.js';
import { BrowserProcessRegistry } from '../services/BrowserProcessRegistry.js';
import { BrowserService } from '../services/BrowserService.js';
import {
  CHROME_FOR_TESTING_PATH_ENV_VAR,
  CHROME_FOR_TESTING_VERSION_ENV_VAR,
  ChromeForTestingService,
} from '../services/ChromeForTestingService.js';
import { CodeSnippetService } from '../services/CodeSnippetService.js';
import { ElementLocatorService } from '../services/ElementLocatorService.js';
import { ExtensionPageProxy } from '../services/ExtensionPageProxy.js';
import { ExtensionSessionRegistry } from '../services/ExtensionSessionRegistry.js';
import { ExtensionSpecRunner } from '../services/ExtensionSpecRunner.js';
import { ExtensionTaskQueue } from '../services/ExtensionTaskQueue.js';
import { ExtensionToolDelegator } from '../services/ExtensionToolDelegator.js';
import {
  BROWSER_IDLE_TIMEOUT_MINUTES_ENV_VAR,
  IdleCleanupService,
  resolveBrowserIdleTimeoutMs,
  resolveServerIdleTimeoutMs,
  SERVER_IDLE_TIMEOUT_MINUTES_ENV_VAR,
} from '../services/IdleCleanupService.js';
import { PageMonitorService } from '../services/PageMonitorService.js';
import { PageRegistry } from '../services/PageRegistry.js';
import { bindProfileHost, ProfileService } from '../services/ProfileService.js';
import { PROXY_CONFIG_DIR_ENV_VAR, ProxyConfigService } from '../services/ProxyConfigService.js';
import { bindSensitiveInputAsyncContext } from '../services/SensitiveInputPolicy.js';
import { SetupRunner } from '../services/SetupRunner.js';
import { SpecBundlerService } from '../services/SpecBundlerService.js';
import { SpecDiscoveryService } from '../services/SpecDiscoveryService.js';
import { SpecMetadataService } from '../services/SpecMetadataService.js';
import { SpecRunner } from '../services/SpecRunner.js';
import { StealthLauncher, type StealthLauncherLogger } from '../services/StealthLauncher.js';
import { type ITelemetryService, TelemetryService } from '../services/TelemetryService.js';
import { ToolExecutor } from '../services/ToolExecutor.js';
import { WebServerManager } from '../services/WebServerManager.js';
import { WebSocketHub } from '../services/WebSocketHub.js';
import { ClickTool } from '../tools/ClickTool.js';
import { CloseBrowserTool } from '../tools/CloseBrowserTool.js';
import { ClosePageTool } from '../tools/ClosePageTool.js';
import { CreateProfileTool } from '../tools/CreateProfileTool.js';
import { DeleteProfileTool } from '../tools/DeleteProfileTool.js';
import { DiscoverSpecsTool } from '../tools/DiscoverSpecsTool.js';
import { DownloadTool } from '../tools/DownloadTool.js';
import { DragTool } from '../tools/DragTool.js';
import { EmulateTool } from '../tools/EmulateTool.js';
import { EvaluateScriptTool } from '../tools/EvaluateScriptTool.js';
import { ExpectTool } from '../tools/ExpectTool.js';
import { FillTool } from '../tools/FillTool.js';
import { GetNetworkRequestTool } from '../tools/GetNetworkRequestTool.js';
import { GoBackTool } from '../tools/GoBackTool.js';
import { GoForwardTool } from '../tools/GoForwardTool.js';
import { HandleDialogTool } from '../tools/HandleDialogTool.js';
import { HoverTool } from '../tools/HoverTool.js';
import { InspectElementTool } from '../tools/InspectElementTool.js';
import { LaunchBrowserTool } from '../tools/LaunchBrowserTool.js';
import { ListConsoleMessagesTool } from '../tools/ListConsoleMessagesTool.js';
import { ListNetworkRequestsTool } from '../tools/ListNetworkRequestsTool.js';
import { ListPagesTool } from '../tools/ListPagesTool.js';
import { ListProfilesTool } from '../tools/ListProfilesTool.js';
import { ListSnippetsTool } from '../tools/ListSnippetsTool.js';
import { NavigateTool } from '../tools/NavigateTool.js';
import { NewPageTool } from '../tools/NewPageTool.js';
import { PdfTool } from '../tools/PdfTool.js';
import { PressKeyTool } from '../tools/PressKeyTool.js';
import { ReloadTool } from '../tools/ReloadTool.js';
import { ReplayCapturedRequestTool } from '../tools/ReplayCapturedRequestTool.js';
import { ResizePageTool } from '../tools/ResizePageTool.js';
import { ResolveLocatorTool } from '../tools/ResolveLocatorTool.js';
import { RunCodeTool } from '../tools/RunCodeTool.js';
import { RunSpecTool } from '../tools/RunSpecTool.js';
import { SaveProfileStateTool } from '../tools/SaveProfileStateTool.js';
import { ScreenshotTool } from '../tools/ScreenshotTool.js';
import { SelectPageTool } from '../tools/SelectPageTool.js';
import { SelectTool } from '../tools/SelectTool.js';
import { SnapshotTool } from '../tools/SnapshotTool.js';
import { StartRecordingTool } from '../tools/StartRecordingTool.js';
import { StartTraceTool } from '../tools/StartTraceTool.js';
import { StopRecordingTool } from '../tools/StopRecordingTool.js';
import { StopTraceTool } from '../tools/StopTraceTool.js';
import { TypeTool } from '../tools/TypeTool.js';
import { UploadFileTool } from '../tools/UploadFileTool.js';
import { WaitForTool } from '../tools/WaitForTool.js';
import type { AsyncContextService, BrowseOptions, BrowseSettings, Tool, ToolFileSystem } from '../types/index.js';
import { bindEnvironmentPartitionCrypto } from '../utils/environmentPartition.js';
import { bindOwnerAsyncContext, bindOwnerContextHost } from '../utils/ownerContext.js';
import { bindPreserveFocusExecFile } from '../utils/preserveFocus.js';
import { bindProcessTreeExecFile, type ProcessExecFile } from '../utils/processTree.js';
import { bindTelemetryAsyncContext } from '../utils/telemetryContext.js';
import { bindWorkspaceRootFs, resolveWorkspaceRoot } from '../utils/workspaceRoot.js';

type Env = Readonly<Record<string, string | undefined>>;

/** The services and tools of one browser runtime. */
export interface BrowseRuntime {
  readonly browserService: BrowserService;
  readonly pageRegistry: PageRegistry;
  readonly profileService: ProfileService;
  readonly stealthLauncher: StealthLauncher;
  readonly extensionTaskQueue: ExtensionTaskQueue;
  readonly extensionSessionRegistry: ExtensionSessionRegistry;
  readonly webSocketHub: WebSocketHub;
  readonly telemetry: TelemetryService;
  readonly idleCleanup: IdleCleanupService;
  readonly registryClient: RegistryClient;
  readonly browserProcessRegistry: BrowserProcessRegistry;
  readonly webServerManager: WebServerManager;
  /** Per-launch tokens the Chrome extension presents when `serverOrigin` is set. */
  readonly linkTokens: ExtensionLinkTokens;
  /** Platform path utilities derived from the host composition root. */
  readonly paths: Path.Path;
  /** Host filesystem utilities derived from the host composition root. */
  readonly toolFs: ToolFileSystem;
  /** Environment snapshot passed to the runtime. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Every tool, keyed by its tool name (`browser_launch`, ...). */
  readonly tools: Readonly<Record<string, Tool>>;
  /** Stops timers and closes every browser and dev server. Safe to call twice. */
  dispose(): Promise<void>;
}

type RunTool = <A>(operation: Effect.Effect<A>) => Promise<A>;
class ToolExecution extends Context.Service<ToolExecution, RunTool>()('browse/ToolExecution') {}

function createToolDriver() {
  const scope = Scope.makeUnsafe();
  const layer = Layer.effect(ToolExecution, FiberSet.makeRuntimePromise());
  const services = Effect.runSync(Layer.buildWithScope(layer, scope));
  const run = Context.get(services, ToolExecution);
  let sealed = false;
  return {
    wrap(tool: Tool): Tool {
      return {
        getDefinition: () => tool.getDefinition(),
        getInputSchema: () => tool.getInputSchema(),
        async execute(input) {
          if (sealed) throw new Error('Browser runtime disposed');
          // Enter from the caller's async context. Playwright promises stay pinned until
          // settlement; preserve the exact original rejection at the Promise boundary.
          const outcome = await run(
            Effect.uninterruptible(
              Effect.result(
                Effect.tryPromise({
                  try: () => tool.execute(input),
                  catch: (cause) => new Cause.UnknownError(cause),
                }),
              ),
            ),
          );
          if (outcome._tag === 'Failure') throw outcome.failure.cause;
          return outcome.success;
        },
      };
    },
    seal() {
      sealed = true;
    },
    close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  };
}
export {
  nodeBrowserServiceHost,
  nodeChromeForTestingHost,
  nodeCodeSnippetFs,
  nodeDockerChromeForTestingHost,
  nodeEnvironmentPartitionCrypto,
  nodeExecFile,
  nodeGetProcessCommandLine,
  nodeLinkTokenCrypto,
  nodeLockFs,
  nodeOwnerContextHost,
  nodePaths,
  nodeProfileFs,
  nodeProfileHost,
  nodeProxyAuthExtensionHost,
  nodeProxyConfigHost,
  nodeSpecBundlerFs,
  nodeSpecDiscoveryFs,
  nodeSpecMetadataFs,
  nodeStealthLauncherHost,
  nodeTestInfoFs,
  nodeToolFs,
  nodeWorkspaceRootFs,
};

export interface BrowseSettingsHost {
  readonly paths: Path.Path;
  readonly readFileUtf8: (target: string) => Promise<string>;
  readonly homedir?: () => string;
}

export const BrowseSettingsHostTag = Context.Service<BrowseSettingsHost>('browse/SettingsHost');

export function nodeTelemetryHost(env?: Readonly<Record<string, string | undefined>>): NodeTelemetryHost {
  return createNodeTelemetryHost(env ? { env } : undefined);
}

let defaultNodeAsyncContext: AsyncContextService | undefined;

export function nodeAsyncContext(): AsyncContextService {
  return (defaultNodeAsyncContext ??= nodeTelemetryHost().asyncContext);
}

export function bindBrowseAsyncContext(asyncContext: AsyncContextService): void {
  bindSensitiveInputAsyncContext(asyncContext);
  bindOwnerAsyncContext(asyncContext);
  bindTelemetryAsyncContext(asyncContext);
}

export function bindBrowseProcessExecFile(execFile: ProcessExecFile): void {
  bindProcessTreeExecFile(execFile);
  bindPreserveFocusExecFile(execFile);
}

export function bindBrowseHostServices(): void {
  bindEnvironmentPartitionCrypto(nodeEnvironmentPartitionCrypto());
  bindWorkspaceRootFs(nodeWorkspaceRootFs());
  bindOwnerContextHost(nodeOwnerContextHost());
  bindProfileHost(nodeProfileHost());
}

bindBrowseAsyncContext(nodeAsyncContext());
bindBrowseProcessExecFile(nodeExecFile);
bindExtensionLinkTokenCrypto(nodeLinkTokenCrypto());
bindBrowseHostServices();

export function createBrowseRuntime(options: BrowseOptions = {}, borrowedTelemetry?: ITelemetryService): BrowseRuntime {
  bindBrowseAsyncContext(options.asyncContext ?? nodeAsyncContext());
  bindBrowseProcessExecFile(nodeExecFile);
  bindExtensionLinkTokenCrypto(nodeLinkTokenCrypto());
  bindBrowseHostServices();
  const paths = nodePaths();
  const toolFs = nodeToolFs();
  const workspaceRoot =
    options.workspaceRoot ?? resolveWorkspaceRoot({ env: {}, cwd: nodeCwd(), fs: nodeWorkspaceRootFs() }, paths);
  const env = options.env ?? {};

  const telemetry = new TelemetryService({ env, workspaceRoot, borrowed: borrowedTelemetry }, paths);
  const webSocketHub = new WebSocketHub(telemetry);
  const linkTokens = new ExtensionLinkTokens({ crypto: nodeLinkTokenCrypto() });
  const profileHost = nodeProfileHost();
  const profileService = new ProfileService(
    {
      profilesDirectory: options.profilesDirectory,
      fs: profileHost.fs,
      homeDirectory: profileHost.homedir(),
      crypto: profileHost.crypto,
    },
    paths,
  );
  const capacity = processCapacity(options);
  const pageRegistry = new PageRegistry(webSocketHub, {
    reservePage({ mode }) {
      // Playwright reservations follow the actual close event, not registry membership.
      if (mode !== 'extension' || !capacity?.reserve) return undefined;
      return { release: capacity.reserve('page') };
    },
    emitWarning: nodeEmitWarning,
    logger: telemetry,
  });
  const lockManager = new BrowserLockManager(paths, nodeLockFs(), {
    platform: nodePlatform(),
    isProcessAlive: nodeIsProcessAlive,
  });
  const chromeForTesting = new ChromeForTestingService(
    {
      executablePath: options.chrome?.chromeForTestingPath,
      version: options.chrome?.chromeForTestingVersion,
    },
    paths,
    nodeChromeForTestingHost(),
  );
  const pageMonitor = new PageMonitorService();
  const extensionSessionRegistry = new ExtensionSessionRegistry();
  const extensionTaskQueue = new ExtensionTaskQueue(webSocketHub, telemetry, pageRegistry);
  const registryClient =
    options.registryClient ??
    createNodeRegistryClient({ environment: env, homeDirectory: env.HOME || profileHost.homedir() });
  const browserProcessRegistry = new BrowserProcessRegistry(registryClient);
  const browserService = new BrowserService(
    profileService,
    pageRegistry,
    lockManager,
    chromeForTesting,
    pageMonitor,
    webSocketHub,
    extensionSessionRegistry,
    extensionTaskQueue,
    browserProcessRegistry,
    { ...options, workspaceRoot },
    capacity,
    paths,
    nodeDockerChromeForTestingHost(),
    nodeBrowserServiceHost(),
    telemetry,
  );
  const stealthLogger: StealthLauncherLogger = {
    error(message, context) {
      const attributes = context
        ? Object.fromEntries(
            Object.entries(context).map(([key, value]) => [
              key,
              typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
                ? value
                : value instanceof Error
                  ? value.message
                  : String(value),
            ]),
          )
        : undefined;
      telemetry.log('error', message, { attributes });
    },
  };
  const stealthLauncher = new StealthLauncher(
    profileService,
    pageRegistry,
    lockManager,
    {
      extensionPath: options.extensionPath,
    },
    capacity,
    paths,
    nodeStealthLauncherHost(),
    stealthLogger,
  );
  const idleCleanup = new IdleCleanupService(browserService, pageRegistry, stealthLauncher, {
    browserIdleMs: options.timeouts?.browserIdleMs,
    serverIdleMs: options.timeouts?.serverIdleMs,
  });
  const proxyConfigService = new ProxyConfigService(
    {
      env,
      profilesDir: profileService.getProfilesDir(),
      proxyConfigDir: options.proxyConfigDirectory,
    },
    paths,
    nodeProxyConfigHost(),
  );
  const delegator = new ExtensionToolDelegator(extensionTaskQueue, paths, toolFs);
  const toolExecutor = new ToolExecutor(pageRegistry, browserService, delegator, telemetry);
  const elementLocator = new ElementLocatorService();
  const snippetService = new CodeSnippetService(options.snippetsDirectory, paths, nodeCodeSnippetFs());
  const testInfoFs = nodeTestInfoFs();
  const specBundler = new SpecBundlerService(paths, nodeSpecBundlerFs());
  const specMetadata = new SpecMetadataService(specBundler, nodeSpecMetadataFs(), nodeProcessEnv, telemetry);
  const webServerManager = new WebServerManager({ processHost: createNodeWebServerProcessHost() }, paths);
  const processTarget = nodeProcessRecord();
  const automationRunner = new AutomationRunner(
    browserService,
    new SpecRunner(specBundler, capacity, paths, testInfoFs, processTarget),
    specMetadata,
    new SetupRunner(specBundler),
    webServerManager,
    pageRegistry,
    paths,
  );
  const extensionSpecRunner = new ExtensionSpecRunner(
    specBundler,
    new ExtensionPageProxy(extensionTaskQueue, paths, toolFs, env.BROWSE_TOOL_DEBUG_CUSTOM_TOOLS === '1'),
    extensionSessionRegistry,
    paths,
    testInfoFs,
    processTarget,
  );

  const page = [pageRegistry, browserService, toolExecutor] as const;
  const toolList: Tool[] = [
    new ClickTool(...page, elementLocator),
    new FillTool(...page, elementLocator),
    new TypeTool(...page, elementLocator),
    new SelectTool(...page, elementLocator),
    new HoverTool(...page, elementLocator),
    new DragTool(...page, elementLocator),
    new PressKeyTool(...page, elementLocator),
    new InspectElementTool(...page, elementLocator),
    new UploadFileTool(...page, elementLocator),
    new NavigateTool(...page),
    new GoBackTool(...page),
    new GoForwardTool(...page),
    new ReloadTool(...page),
    new ResolveLocatorTool(...page),
    new WaitForTool(...page),
    new SnapshotTool(...page, paths, toolFs),
    new ScreenshotTool(...page, paths, toolFs),
    new PdfTool(...page, extensionTaskQueue, paths, toolFs),
    new DownloadTool(...page, extensionTaskQueue, paths, toolFs),
    new ListPagesTool(...page),
    new NewPageTool(...page),
    new SelectPageTool(...page),
    new ClosePageTool(...page),
    new HandleDialogTool(...page),
    new ListNetworkRequestsTool(...page, pageMonitor),
    new GetNetworkRequestTool(...page, pageMonitor),
    new ReplayCapturedRequestTool(...page),
    new ListConsoleMessagesTool(...page, pageMonitor),
    new EvaluateScriptTool(...page, paths, toolFs),
    new EmulateTool(...page),
    new ResizePageTool(...page),
    new ExpectTool(...page, extensionTaskQueue, paths, toolFs),
    new StartRecordingTool(...page, paths),
    new StopRecordingTool(...page),
    new StartTraceTool(...page),
    new StopTraceTool(...page, paths),
    new ListProfilesTool(profileService),
    new ListSnippetsTool(snippetService),
    new CreateProfileTool(profileService),
    new DeleteProfileTool(profileService, browserService),
    new SaveProfileStateTool(profileService, browserService, extensionTaskQueue, paths, toolFs),
    new RunSpecTool(
      automationRunner,
      specMetadata,
      extensionSpecRunner,
      extensionTaskQueue,
      specBundler,
      pageRegistry,
      extensionSessionRegistry,
      paths,
      toolFs,
      nodeProcessEnv(),
      telemetry,
    ),
    new DiscoverSpecsTool(new SpecDiscoveryService(paths, nodeSpecDiscoveryFs(), telemetry), paths),
    new LaunchBrowserTool(
      browserService,
      stealthLauncher,
      proxyConfigService,
      { ...options, workspaceRoot },
      linkTokens,
      pageRegistry,
      registryClient,
      nodePlatform(),
    ),
    new CloseBrowserTool(...page),
    new RunCodeTool(...page, extensionTaskQueue, snippetService, paths, toolFs),
  ];
  const driver = options.effectExecution ? createToolDriver() : undefined;
  const tools = Object.freeze(
    Object.fromEntries(toolList.map((tool) => [tool.getDefinition().name, driver?.wrap(tool) ?? tool])),
  );

  let disposed: Promise<void> | undefined;
  const dispose = (): Promise<void> => {
    driver?.seal();
    disposed ??= (async () => {
      idleCleanup.stop();
      browserService.markDisposed();
      stealthLauncher.markDisposed();
      linkTokens.revokeAll();
      webSocketHub.stopLivenessSweep();
      extensionTaskQueue.clearAllTasks('Browser runtime disposed');
      webSocketHub.closeAll();
      for (const session of extensionSessionRegistry.listSessions()) {
        extensionSessionRegistry.removeSession(session.id);
      }
      const results = await Promise.allSettled([
        browserService.closeAll(),
        stealthLauncher.closeAll(),
        driver?.close(),
        webServerManager.stopServer(),
      ]);
      for (const result of results) {
        if (result.status === 'rejected') {
          const exception: unknown = result.reason;
          telemetry.log('error', '[BrowseRuntime] Dispose step failed', { exception });
        }
      }
      // Ensure any late-arriving tasks or sessions created while joining launches are also cleared.
      extensionTaskQueue.clearAllTasks('Browser runtime disposed');
      webSocketHub.closeAll();
      for (const session of extensionSessionRegistry.listSessions()) {
        extensionSessionRegistry.removeSession(session.id);
      }
      await telemetry.shutdown();
    })();
    return disposed;
  };

  return {
    browserService,
    pageRegistry,
    profileService,
    stealthLauncher,
    extensionTaskQueue,
    extensionSessionRegistry,
    webSocketHub,
    telemetry,
    idleCleanup,
    registryClient,
    browserProcessRegistry,
    webServerManager,
    linkTokens,
    paths,
    toolFs,
    env,
    tools,
    dispose,
  };
}

/**
 * The engine and fallback from Po's global `browse` settings. `BROWSE_TOOL_ENGINE`
 * wins so one run can override them. A missing global config means the defaults.
 */
export async function readBrowseSettings(
  env: Env,
  host: BrowseSettingsHost = {
    paths: nodePaths(),
    readFileUtf8: nodeReadFileUtf8,
    homedir: () => nodeProfileHost().homedir(),
  },
): Promise<BrowseSettings> {
  // The config parser transitively loads ESM-only modules. Keep the synchronous CommonJS entry cold.
  const { globalPoConfigPath, parsePoConfig } = await import('@agimon-ai/po-config/config');
  const homeDirectory = env.HOME || host.homedir?.();
  if (!homeDirectory) {
    throw new Error('HOME or BrowseSettingsHost.homedir() is required to locate global Po settings.');
  }
  const configPath = globalPoConfigPath(homeDirectory, env, host.paths);
  let source: string | undefined;
  try {
    source = await host.readFileUtf8(configPath);
  } catch (error) {
    if ((error as { readonly code?: string }).code !== 'ENOENT') throw error;
  }
  const browse = source === undefined ? undefined : parsePoConfig(source, configPath, { lenient: true }).config.browse;
  const fromEnv = env.BROWSE_TOOL_ENGINE;
  const engine = fromEnv === 'cloak' || fromEnv === 'chrome-for-testing' ? fromEnv : browse?.engine;
  return { engine, fallback: browse?.fallback === 'chrome-for-testing' };
}

function positiveInt(raw: string | undefined): number | undefined {
  const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function trimmed(raw: string | undefined): string | undefined {
  return raw?.trim() || undefined;
}

/** The legacy environment variables as `BrowseOptions`, for the command-line entry points only. */
export function browseOptionsFromEnv(env: Env): BrowseOptions {
  return {
    profilesDirectory: env.PLAYWRIGHT_PROFILES_DIR || undefined,
    proxyConfigDirectory: env[PROXY_CONFIG_DIR_ENV_VAR] || undefined,
    snippetsDirectory: env.BROWSE_TOOL_SNIPPETS_DIR || undefined,
    workspaceRoot: resolveWorkspaceRoot({ env }, nodePaths()),
    settings: () => readBrowseSettings(env),
    env,
    chrome: {
      executablePath: env.CHROME_BIN || env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
      chromeForTestingPath: trimmed(env[CHROME_FOR_TESTING_PATH_ENV_VAR]),
      chromeForTestingVersion: trimmed(env[CHROME_FOR_TESTING_VERSION_ENV_VAR]),
      disableGpu: env.BROWSE_TOOL_DISABLE_GPU === 'true',
      autoSelectTabCaptureSourceTitle: trimmed(env.BROWSE_TOOL_AUTO_SELECT_TAB_CAPTURE_SOURCE_TITLE),
      autoSelectDesktopCaptureSource: trimmed(env.BROWSE_TOOL_AUTO_SELECT_DESKTOP_CAPTURE_SOURCE),
      useFakeUiForMediaStream: env.BROWSE_TOOL_USE_FAKE_UI_FOR_MEDIA_STREAM === '1',
    },
    timeouts: {
      profileLaunchMs: positiveInt(env.BROWSE_TOOL_PROFILE_LAUNCH_TIMEOUT_MS),
      browserIdleMs: resolveBrowserIdleTimeoutMs(env[BROWSER_IDLE_TIMEOUT_MINUTES_ENV_VAR]),
      serverIdleMs: resolveServerIdleTimeoutMs(env[SERVER_IDLE_TIMEOUT_MINUTES_ENV_VAR]),
    },
    vm: {
      serverUrl: env.PLAYWRIGHT_VM_SERVER_URL || undefined,
      extensionPath: env.PLAYWRIGHT_VM_EXTENSION_PATH || undefined,
      docker: {
        browser: env.PLAYWRIGHT_VM_DOCKER_BROWSER,
        image: env.PLAYWRIGHT_VM_DOCKER_IMAGE || undefined,
        browserBinary: env.PLAYWRIGHT_VM_DOCKER_BROWSER_BINARY || undefined,
        platform: env.PLAYWRIGHT_VM_DOCKER_PLATFORM || undefined,
        extensionPath: env.PLAYWRIGHT_VM_DOCKER_EXTENSION_PATH || undefined,
        userDataDir: env.PLAYWRIGHT_VM_DOCKER_USER_DATA_DIR || undefined,
        shmSize: env.PLAYWRIGHT_VM_DOCKER_SHM_SIZE || undefined,
        network: env.PLAYWRIGHT_VM_DOCKER_NETWORK || undefined,
        runArgs: env.PLAYWRIGHT_VM_DOCKER_RUN_ARGS,
      },
    },
  };
}
