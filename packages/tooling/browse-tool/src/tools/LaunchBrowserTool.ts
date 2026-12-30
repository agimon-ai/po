/**
 * LaunchBrowserTool
 *
 * DESIGN PATTERNS:
 * - Tool pattern with getDefinition() and execute() methods
 * - Service delegation to BrowserService
 * - JSON Schema validation for inputs
 * - Mode-aware execution (playwright vs extension)
 *
 * CODING STANDARDS:
 * - Implement Tool interface from ../types
 * - Use TOOL_NAME constant with snake_case
 * - Return CallToolResult with content array
 * - Handle errors with isError flag
 *
 * AVOID:
 * - Complex business logic in execute method
 * - Unhandled promise rejections
 */

import type { RegistryClient } from '@agimon-ai/po-registry-client';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';

import { type ExtensionLinkTokens, LINK_TOKEN_FRAGMENT_KEY, redactLinkTokens } from '../server/extensionLinkTokens.js';
import { hasDisplay, type IBrowserService, type LaunchIdentity } from '../services/BrowserService.js';
import type { IPageRegistry } from '../services/PageRegistry.js';
import type { IProxyConfigService, ProxyInput } from '../services/ProxyConfigService.js';
import type { IStealthLauncher } from '../services/StealthLauncher.js';
import type { BrowseOptions, Tool, ToolDefinition } from '../types/index.js';
import { browseLog } from '../utils/logger.js';
import { buildPlaywrightBaseUrl } from '../utils/networkConfig.js';
import { getCurrentProfileName, getCurrentUnattended } from '../utils/ownerContext.js';
import { withPreservedFocus } from '../utils/preserveFocus.js';
import type { ProxyConfig } from '../utils/proxyAuthExtension.js';

const ABOUT_BLANK_URL = 'about:blank';
/** Where a Po server mounts the browse API that serves the extension link. */
const PO_EXTENSION_LINK_PATH = '/api/plugins/browse';
const EXTENSION_BROWSER_ID_PREFIX = 'browser-extension-';
const DEFAULT_DOCKER_VM_SERVER_HOST = 'host.docker.internal';
const DOCKER_VM_ALIASES = new Set(['docker', 'docker-vm', 'docker-chromium', 'docker-chrome-testing']);

/** Browser launch modes */
export type LaunchMode = 'playwright' | 'extension' | 'vm' | 'stealth';

export interface LaunchBrowserToolInput {
  /** Execution mode: 'playwright' uses Playwright APIs, 'extension' uses Playwright with extension, 'vm' launches in an isolated runtime (e.g., Docker), 'stealth' spawns Chrome directly without automation flags */
  mode?: LaunchMode;
  strictChromeForTesting?: boolean;
  /** Browser type to use */
  browserType?: 'chromium' | 'firefox' | 'webkit';
  /** Run browser in headless mode */
  headless?: boolean;
  /** Optional URL to navigate to after launch */
  url?: string;
  /** Optional profile name to use */
  profileName?: string;
  /** Custom command path for vm mode */
  vmCommand?: string;
  /** Custom command arguments for vm mode */
  vmCommandArgs?: string[];
  /** Docker browser runtime for vm mode: 'cloakbrowser' (default) or 'chrome-for-testing' */
  vmDockerBrowser?: 'cloakbrowser' | 'chrome-for-testing';
  /** Optional browserId to use for vm mode */
  vmBrowserId?: string;
  /** Optional startup delay (ms) before returning in vm mode */
  startupDelayMs?: number;
  /** Explicit MCP server URL reachable from inside VM (overrides registry/env discovery) */
  vmServerUrl?: string;
  /** Explicit extension path that exists inside VM filesystem */
  vmExtensionPath?: string;
  /** Expose Docker VM VNC (5900) and noVNC (7900) ports to host */
  vmEnableVnc?: boolean;
  /** Host port mapped to Docker VNC server (container 5900) */
  vmVncPort?: number;
  /** Host port mapped to Docker noVNC server (container 7900) */
  vmNoVncPort?: number;
  /** Optional VNC password passed to Docker VM runtime (SE_VNC_PASSWORD) */
  vmVncPassword?: string;
  /** Base URL for relative navigation */
  baseURL?: string;
  /** Directory to save video recordings. If provided, video will be recorded for all pages */
  videoDir?: string;
  /** Proxy configuration for routing traffic through a proxy server */
  proxy?: ProxyInput;
  /** IANA timezone for this launch (playwright mode) */
  timezone?: string;
  /** BCP 47 locale for this launch (playwright mode) */
  locale?: string;
  /** Derive timezone and locale from the proxy exit IP (cloak engine) */
  geoip?: boolean;
  /** Enable CloakBrowser's human-like mouse, keyboard and scroll behavior */
  humanize?: boolean;
  /** Human behavior preset for the cloak engine */
  humanPreset?: LaunchIdentity['humanPreset'];
  /** Cloak fingerprint for this launch (playwright mode) */
  fingerprint?: LaunchIdentity['fingerprint'];
}

type ResolvedLaunchBrowserToolInput = Omit<LaunchBrowserToolInput, 'proxy'> & {
  proxy?: ProxyConfig;
};

const proxyConfigSchema = z.object({
  server: z.string().describe('Proxy server URL (e.g., "http://proxy.example.com:8080")'),
  username: z.string().optional().describe('Proxy username for authentication'),
  password: z.string().optional().describe('Proxy password for authentication'),
  bypass: z
    .string()
    .optional()
    .describe('Comma-separated list of hosts to bypass the proxy (e.g., "localhost,127.0.0.1")'),
});

function isTimezone(value: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

function isLocale(value: string): boolean {
  try {
    return Intl.getCanonicalLocales(value).length === 1;
  } catch {
    return false;
  }
}

const fingerprintSchema = z
  .object({
    platform: z.enum(['windows', 'macos']).optional().describe('Operating system the cloak fingerprint reports'),
    seed: z
      .number()
      .int()
      .min(10000)
      .max(99999)
      .optional()
      .describe('Fixed cloak fingerprint seed; otherwise the profile keeps the seed it was first given'),
    required: z
      .boolean()
      .optional()
      .describe('Require the cloak engine: fail instead of falling back to a browser without fingerprint protection'),
  })
  .strict();

export const LaunchBrowserToolInputSchema = z.object({
  strictChromeForTesting: z
    .boolean()
    .optional()
    .describe('Require a profiled Chrome for Testing extension launch without proxy or fallback.'),
  mode: z
    .enum(['playwright', 'extension', 'vm', 'stealth'])
    .optional()
    .describe(
      'Execution mode. Unset: "extension", or "playwright" when headless is true; falls back to "playwright" with a warning when the extension cannot start. "playwright" uses Playwright APIs. "extension" drives Chrome through the browse-tool extension (headed). "vm" launches in an isolated runtime (for example via Docker). "stealth" spawns Chrome directly without automation flags.',
    ),
  browserType: z
    .enum(['chromium', 'firefox', 'webkit'])
    .optional()
    .default('chromium')
    .describe('Browser type to use (only applies to playwright mode)'),
  headless: z
    .boolean()
    .optional()
    .describe(
      'Run browser in headless mode (only applies to playwright mode; true also selects playwright when mode is unset). Unset: the profile setting, else headless for the playwright engine and headed for the cloak engine',
    ),
  url: z.string().optional().describe('Optional URL to navigate to after launch'),
  profileName: z
    .string()
    .optional()
    .describe('Optional profile name to use for browser settings and persistent storage'),
  vmCommand: z
    .string()
    .optional()
    .describe('Executable/alias for vm mode launch (e.g., "docker" for isolated container runtime)'),
  vmCommandArgs: z.array(z.string()).optional().describe('Browser arguments for vm command runtime'),
  vmDockerBrowser: z
    .enum(['cloakbrowser', 'chrome-for-testing'])
    .optional()
    .describe(
      'Docker browser runtime for vm mode. "cloakbrowser" (default) uses stealth CloakBrowser with C++ anti-detection patches. "chrome-for-testing" uses Google Chrome for Testing.',
    ),
  vmBrowserId: z.string().optional().describe('Optional browserId override for vm mode'),
  startupDelayMs: z.number().optional().describe('Optional startup delay in milliseconds before returning in vm mode'),
  vmServerUrl: z
    .string()
    .optional()
    .describe(
      'Explicit MCP server URL reachable from inside VM (e.g., "http://host.docker.internal:3200"). Overrides registry discovery.',
    ),
  vmExtensionPath: z
    .string()
    .optional()
    .describe(
      'Explicit extension path that exists inside VM filesystem. Useful when VM does not share host workspace paths.',
    ),
  vmEnableVnc: z.boolean().optional().default(false).describe('Expose VNC/noVNC ports when using Docker VM runtime'),
  vmVncPort: z
    .number()
    .min(1)
    .max(65535)
    .optional()
    .describe('Host port for VNC (container port 5900) when vmEnableVnc is true'),
  vmNoVncPort: z
    .number()
    .min(1)
    .max(65535)
    .optional()
    .describe('Host port for noVNC web UI (container port 7900) when vmEnableVnc is true'),
  vmVncPassword: z.string().optional().describe('Optional VNC password for Docker VM runtime'),
  baseURL: z
    .string()
    .optional()
    .describe('Base URL for relative navigation (e.g., page.goto("/") will use this as the base)'),
  videoDir: z
    .string()
    .optional()
    .describe(
      'Directory to save video recordings. If provided, video will be recorded for all pages. Videos are saved when the page or context is closed.',
    ),
  proxy: z
    .union([proxyConfigSchema, z.literal(true)])
    .optional()
    .describe(
      'Proxy configuration for routing browser traffic. Pass an object for explicit proxy settings, or true to load session.yaml from the proxy config directory.',
    ),
  timezone: z
    .string()
    .refine(isTimezone, 'timezone must be an IANA timezone')
    .optional()
    .describe(
      'IANA timezone for this launch, e.g. "America/Chicago" (playwright mode). Overrides the profile and geoip',
    ),
  locale: z
    .string()
    .refine(isLocale, 'locale must be a BCP 47 language tag')
    .optional()
    .describe('BCP 47 locale for this launch, e.g. "en-US" (playwright mode). Overrides the profile and geoip'),
  geoip: z
    .boolean()
    .optional()
    .describe('Derive timezone and locale from the proxy exit IP (cloak engine, playwright mode)'),
  humanize: z
    .boolean()
    .optional()
    .describe('Enable human-like mouse, keyboard and scroll behavior (cloak engine, playwright mode)'),
  humanPreset: z
    .enum(['default', 'careful'])
    .optional()
    .describe('Human behavior preset when humanize is enabled (cloak engine, playwright mode)'),
  fingerprint: fingerprintSchema.optional().describe('Cloak fingerprint for this launch (playwright mode)'),
});

/**
 * Tool for launching a new browser instance.
 * Returns browserId and pageId for subsequent browser operations.
 */
export class LaunchBrowserTool implements Tool<LaunchBrowserToolInput> {
  static readonly TOOL_NAME = 'browser_launch';

  constructor(
    private readonly browserService: IBrowserService,
    private readonly stealthLauncher: IStealthLauncher,
    private readonly proxyConfigService: IProxyConfigService,
    private readonly options: BrowseOptions = {},
    private readonly linkTokens: ExtensionLinkTokens | undefined,
    private readonly pageRegistry: IPageRegistry | undefined,
    private readonly registryClient: RegistryClient,
    private readonly hostPlatform?: string,
  ) {}

  getInputSchema(): z.ZodObject<z.ZodRawShape> {
    return LaunchBrowserToolInputSchema;
  }

  /**
   * Returns the tool definition including name, description, and input schema.
   * @returns The tool definition for MCP registration.
   */
  getDefinition(): ToolDefinition {
    return {
      name: LaunchBrowserTool.TOOL_NAME,
      description:
        // po-assistant-terminology: ignore - bot-detection is the external anti-bot term
        'Launches a new browser instance. Returns browserId and pageId for subsequent browser operations. Defaults to extension mode (headed, bot-detection-free) and to playwright when headless is true. Use mode "vm" for isolated runtime launch.',
      inputSchema: z.toJSONSchema(LaunchBrowserToolInputSchema, { reused: 'inline' }),
    };
  }

  /**
   * Executes the browser launch operation.
   * @param input - The input parameters for launching the browser.
   * @returns A CallToolResult with browser and page information.
   */
  async execute(requestedInput: LaunchBrowserToolInput): Promise<CallToolResult> {
    const explicitMode = requestedInput.mode;
    // Extensions need a headed Chrome, so a headless request picks the playwright engine.
    const mode = explicitMode ?? (requestedInput.headless ? 'playwright' : 'extension');
    // A request bound to a profile (x-browse-profile) may only launch that identity.
    const boundProfile = getCurrentProfileName();
    if (boundProfile && requestedInput.profileName && requestedInput.profileName !== boundProfile) {
      return {
        content: [
          {
            type: 'text',
            text: `This session is bound to browser profile "${boundProfile}" and cannot launch profile "${requestedInput.profileName}". Omit profileName.`,
          },
        ],
        isError: true,
      };
    }
    const input = boundProfile ? { ...requestedInput, profileName: boundProfile } : requestedInput;
    if (
      input.strictChromeForTesting &&
      (explicitMode !== 'extension' ||
        !input.profileName ||
        input.headless ||
        input.proxy ||
        input.fingerprint ||
        input.videoDir ||
        (input.browserType && input.browserType !== 'chromium'))
    ) {
      return {
        content: [
          {
            type: 'text',
            text: 'Strict Chrome for Testing requires explicit headed extension mode and a profile, without proxy, fingerprint or recording.',
          },
        ],
        isError: true,
      };
    }
    if (input.fingerprint?.required && mode !== 'playwright') {
      return {
        content: [{ type: 'text', text: 'A required fingerprint needs playwright mode.' }],
        isError: true,
      };
    }

    try {
      const launchInput: ResolvedLaunchBrowserToolInput = {
        ...input,
        proxy: input.strictChromeForTesting
          ? undefined
          : await this.proxyConfigService.resolve({
              proxy: input.proxy,
              profileName: input.profileName,
            }),
      };

      // A headed launch must not pull the browser in front of what the user is doing.
      return await withPreservedFocus(
        () => {
          if (mode === 'stealth') {
            return this.launchStealthMode(launchInput);
          }
          if (mode === 'vm') {
            return this.launchVmMode(launchInput);
          }
          if (mode === 'extension') {
            return explicitMode ? this.launchExtensionMode(launchInput) : this.launchDefaultExtensionMode(launchInput);
          }
          return this.launchPlaywrightMode(launchInput);
        },
        undefined,
        this.hostPlatform,
      );
    } catch (error) {
      const message = this.formatLaunchError(error);
      return {
        content: [{ type: 'text', text: message }],
        isError: true,
      };
    }
  }

  private formatLaunchError(error: unknown): string {
    // Launch errors can quote the bootstrap URL, which carries the link token.
    const message = redactLinkTokens(error instanceof Error ? error.message : String(error));
    if (!/Browser session conflict|already in use|profile ".*" is busy/i.test(message)) {
      return message;
    }

    return `${message}\n\nThis is a browser automation session conflict, not an application failure. List your pages (browser.pages() in code mode, browser_list_pages otherwise) to see reusable browserId/pageId values, retry after the active launch completes, or launch with a different profileName.`;
  }

  /**
   * The default launch: extension mode, falling back to playwright with a warning
   * when the extension cannot start, so changing the default never fails a launch.
   * ponytail: a profile whose saved setting is headless still opens a headed extension
   * window when headless is unset; resolve the profile setting here if that matters.
   */
  private async launchDefaultExtensionMode(input: ResolvedLaunchBrowserToolInput): Promise<CallToolResult> {
    let reason = hasDisplay(this.hostPlatform ?? 'linux', this.options.env ?? {})
      ? undefined
      : 'no display is available';
    if (!reason) {
      try {
        return await this.launchExtensionMode(input);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // A session conflict would hit playwright too; report it instead of masking it.
        if (/Browser session conflict|already in use|profile ".*" is busy/i.test(message)) {
          throw error;
        }
        reason = message;
      }
    }
    return this.launchPlaywrightMode(
      input,
      `Extension launch unavailable (${reason}); launched in playwright mode instead. Pass mode "extension" to require it.`,
    );
  }

  /**
   * Launch browser in Playwright mode (original behavior)
   */
  private async launchPlaywrightMode(
    input: ResolvedLaunchBrowserToolInput,
    fallbackWarning?: string,
  ): Promise<CallToolResult> {
    const launchResult = await this.browserService.launch({
      browserType: input.browserType,
      headless: input.headless,
      profileName: input.profileName,
      baseURL: input.baseURL,
      recordVideo: input.videoDir ? { dir: input.videoDir } : undefined,
      proxy: input.proxy,
      identity: {
        timezone: input.timezone,
        locale: input.locale,
        geoip: input.geoip,
        humanize: input.humanize,
        humanPreset: input.humanPreset,
        fingerprint: input.fingerprint,
      },
    });

    if (input.url) {
      try {
        await launchResult.page.goto(input.url);
        // The page was registered blank. Update listings before handing the tab to the caller.
        await this.pageRegistry?.updateMetadata(launchResult.pageId);
      } catch (error) {
        await this.browserService.abandonLaunch?.(launchResult.browserInstance, launchResult.pageId);
        throw error;
      }
    }

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              browserId: launchResult.browserInstance.id,
              pageId: launchResult.pageId,
              mode: 'playwright',
              url: input.url ?? launchResult.page.url(),
              ...(launchResult.warning || fallbackWarning
                ? { warning: [fallbackWarning, launchResult.warning].filter(Boolean).join(' ') }
                : {}),
            },
            null,
            2,
          ),
        },
      ],
    };
  }

  /**
   * Launch browser in stealth mode (Chrome spawned directly without Playwright/CDP)
   */
  private async launchStealthMode(input: ResolvedLaunchBrowserToolInput): Promise<CallToolResult> {
    const instance = await this.stealthLauncher.launch({
      url: input.url,
      profileName: input.profileName,
      proxy: input.proxy,
    });

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              browserId: instance.id,
              pageId: instance.pageId,
              mode: 'stealth',
              url: input.url ?? 'about:blank',
              pid: instance.pid,
            },
            null,
            2,
          ),
        },
      ],
    };
  }

  /**
   * Launch browser in extension mode (Chrome spawned directly without Playwright/CDP)
   */
  private async launchExtensionMode(input: ResolvedLaunchBrowserToolInput): Promise<CallToolResult> {
    if (this.options.env?.BROWSE_TOOL_DEBUG_EXTENSION_RECORDING === '1') {
      browseLog.warn(
        `[ExtensionRecordingDebug] launch tool mode=extension videoDir=${input.videoDir ?? ''} url=${input.url ?? ''}`,
      );
    }
    const browserId = input.profileName
      ? `browser-${input.profileName}`
      : `${EXTENSION_BROWSER_ID_PREFIX}${globalThis.crypto.randomUUID()}`;
    const navigateUrl = input.url ?? ABOUT_BLANK_URL;
    const serverUrl = await this.resolveExtensionBootstrapServerUrl();
    // Unattended anonymous runs share one Chrome; a proxy or recording is per browser, so it gets its own.
    const shareable = !input.profileName && getCurrentUnattended();
    const sharedSkipped = !shareable ? undefined : input.proxy ? 'proxy' : input.videoDir ? 'videoDir' : undefined;

    const launchResult = await this.browserService.launchWithExtension({
      strictChromeForTesting: input.strictChromeForTesting,
      bootstrapUrl: (id) =>
        this.buildVmBootstrapUrl(
          serverUrl,
          id,
          input.strictChromeForTesting ? ABOUT_BLANK_URL : navigateUrl,
          this.linkTokenFor(id),
        ),
      navigateUrl,
      shared: shareable && !sharedSkipped,
      baseURL: input.baseURL,
      profileName: input.profileName,
      recordVideo: input.videoDir ? { dir: input.videoDir } : undefined,
      proxy: input.proxy,
      mode: 'extension',
      browserId,
    });

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              browserId: launchResult.browserInstance.id,
              pageId: launchResult.pageId,
              mode: 'extension',
              url: navigateUrl,
              pid: launchResult.process.pid,
              ...(sharedSkipped ? { sharedSkipped } : {}),
            },
            null,
            2,
          ),
        },
      ],
    };
  }

  /**
   * Launch browser in vm mode (isolated runtime command)
   */
  private async launchVmMode(input: ResolvedLaunchBrowserToolInput): Promise<CallToolResult> {
    const browserId = input.vmBrowserId ?? `browser-vm-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const navigateUrl = input.url ?? ABOUT_BLANK_URL;
    const vmCommand = input.vmCommand ?? 'docker';
    const serverUrl = await this.resolveVmBootstrapServerUrl(input.vmServerUrl, vmCommand);
    const explicitServer = input.vmServerUrl ?? this.options.vm?.serverUrl;
    const token = explicitServer ? undefined : this.linkTokenFor(browserId);
    const bootstrapUrl = this.buildVmBootstrapUrl(serverUrl, browserId, navigateUrl, token);
    const dockerRuntimeOptions = this.buildVmDockerRuntimeOptions(input);

    const launchResult = await this.browserService.launchWithExtension({
      url: bootstrapUrl,
      baseURL: input.baseURL,
      profileName: input.profileName,
      recordVideo: input.videoDir ? { dir: input.videoDir } : undefined,
      proxy: input.proxy,
      extensionPath: input.vmExtensionPath ?? this.options.vm?.extensionPath,
      mode: 'vm',
      vmDockerBrowser: input.vmDockerBrowser,
      command: vmCommand,
      commandArgs: input.vmCommandArgs,
      dockerRunArgs: dockerRuntimeOptions.runArgs,
      dockerEnv: dockerRuntimeOptions.env,
      dockerEnableVnc: dockerRuntimeOptions.enableVnc,
      browserId,
      startupDelayMs: input.startupDelayMs,
    });

    const vmDetails = dockerRuntimeOptions.vnc
      ? {
          vncUrl: dockerRuntimeOptions.vnc.vncUrl,
          noVncUrl: dockerRuntimeOptions.vnc.noVncUrl,
        }
      : undefined;

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              browserId: launchResult.browserInstance.id,
              pageId: launchResult.pageId,
              mode: 'vm',
              url: navigateUrl,
              pid: launchResult.process.pid,
              ...(vmDetails ? { vm: vmDetails } : {}),
            },
            null,
            2,
          ),
        },
      ],
    };
  }

  /**
   * Build a bootstrap URL with MCP connection metadata for VM extension startup.
   * The link token goes in the fragment, which browsers never send to a server.
   */
  private buildVmBootstrapUrl(serverUrl: string, browserId: string, navigateUrl: string, token?: string): string {
    const bootstrapUrl = new URL(serverUrl);
    bootstrapUrl.searchParams.set('playwright_mcp_connect', '1');
    bootstrapUrl.searchParams.set('playwright_mcp_server', serverUrl);
    bootstrapUrl.searchParams.set('playwright_mcp_browser_id', browserId);
    bootstrapUrl.searchParams.set('playwright_mcp_navigate', navigateUrl);
    if (token) {
      bootstrapUrl.hash = new URLSearchParams({ [LINK_TOKEN_FRAGMENT_KEY]: token }).toString();
    }

    return bootstrapUrl.toString();
  }

  /**
   * The link token for a launch against a Po server. A running browser keeps its
   * token, since the launch reuses it; any other launch gets a fresh one.
   */
  private linkTokenFor(browserId: string): string | undefined {
    if (!this.linkTokens || !this.serverOrigin()) return undefined;
    const reused = this.browserService.getBrowser(browserId) ? this.linkTokens.current(browserId) : undefined;
    return reused ?? this.linkTokens.issue(browserId);
  }

  private async resolveVmBootstrapServerUrl(inputVmServerUrl?: string, vmCommand?: string): Promise<string> {
    const explicit = inputVmServerUrl ?? this.options.vm?.serverUrl;
    if (explicit) {
      return this.normalizeVmServerUrl(explicit);
    }

    const serverOrigin = this.serverOrigin();
    if (serverOrigin) {
      const url = new URL(serverOrigin);
      if (this.isDockerVmCommand(vmCommand ?? 'docker')) {
        url.hostname = DEFAULT_DOCKER_VM_SERVER_HOST;
      }
      return `${url.origin}${PO_EXTENSION_LINK_PATH}`;
    }

    const port = await this.getRegisteredPort();
    if (this.isDockerVmCommand(vmCommand ?? 'docker')) {
      return buildPlaywrightBaseUrl(DEFAULT_DOCKER_VM_SERVER_HOST, port);
    }

    return buildPlaywrightBaseUrl('127.0.0.1', port);
  }

  /**
   * Resolve the server URL the extension connects back to. With `serverOrigin`
   * it is the Po browse API on that origin and the port registry is not read.
   * Otherwise require a registered local daemon.
   */
  private async resolveExtensionBootstrapServerUrl(): Promise<string> {
    const serverOrigin = this.serverOrigin();
    if (serverOrigin) {
      return `${serverOrigin}${PO_EXTENSION_LINK_PATH}`;
    }
    const port = await this.getRegisteredPort();
    return buildPlaywrightBaseUrl('127.0.0.1', port);
  }

  private normalizeVmServerUrl(rawUrl: string): string {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new Error(`Invalid vmServerUrl: "${rawUrl}"`);
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`vmServerUrl must use http or https: "${rawUrl}"`);
    }

    return parsed.origin;
  }

  private isDockerVmCommand(command: string): boolean {
    return DOCKER_VM_ALIASES.has(command.trim().toLowerCase());
  }

  private buildVmDockerRuntimeOptions(input: LaunchBrowserToolInput): {
    runArgs?: string[];
    env?: Record<string, string>;
    enableVnc: boolean;
    vnc?: { vncUrl: string; noVncUrl: string };
  } {
    const shouldExposeVnc = input.vmEnableVnc || input.vmVncPort !== undefined || input.vmNoVncPort !== undefined;
    const runArgs: string[] = [];
    const env: Record<string, string> = {};

    let vnc: { vncUrl: string; noVncUrl: string } | undefined;
    if (shouldExposeVnc) {
      const hostVncPort = input.vmVncPort ?? 5901;
      const hostNoVncPort = input.vmNoVncPort ?? 7901;
      runArgs.push('-p', `${hostVncPort}:5900`, '-p', `${hostNoVncPort}:7900`);
      vnc = {
        vncUrl: `vnc://localhost:${hostVncPort}`,
        noVncUrl: `http://localhost:${hostNoVncPort}/`,
      };
    }

    if (input.vmVncPassword && input.vmVncPassword.trim().length > 0) {
      env.SE_VNC_PASSWORD = input.vmVncPassword.trim();
    }

    return {
      runArgs: runArgs.length > 0 ? runArgs : undefined,
      env: Object.keys(env).length > 0 ? env : undefined,
      enableVnc: shouldExposeVnc,
      vnc,
    };
  }

  /** The configured origin the extension connects back to, without a trailing slash. */
  private serverOrigin(): string | undefined {
    const configured = this.options.serverOrigin;
    const origin = typeof configured === 'function' ? configured() : configured;
    return origin ? origin.replace(/\/+$/, '') : undefined;
  }

  private async getRegisteredPort(): Promise<number> {
    const { lease } = await this.registryClient.request('lease/lookup', { tool: 'browse-tool', resourceKey: 'daemon' });
    if (!lease) throw new Error('No active browse-tool daemon lease. Start the Po server or configure serverOrigin.');
    return lease.port;
  }
}
