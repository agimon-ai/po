// Pi entry point for the Antigravity bridge: registers the antigravity-bridge
// provider and the session hooks that scope its Antigravity processes.

import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

import type { AgyChildProcess, AgyProcessSpawner, AgyProcessSpawnRequest } from './acp.js';
import { loadConfig, usesStandardBridgeProfile, type Config } from './config.js';
import { configureBridgeLogger, flushBridgeLogs, shutdownBridgeLogs } from './debug.js';
import type { BridgeFileStat, BridgeFileSystem } from './fs.js';
import { bridgeHome, readCatalogCache, writeCatalogCache } from './home.js';
import type { BridgeHost } from './host.js';
import type {
  McpCryptoCapabilities,
  McpHttpCapabilities,
  McpHttpServerHandle,
  McpServerCapabilities,
} from './mcp-server.js';
import { PROVIDER_ID, buildModels, normalizeCatalogOptions, type BridgeModel } from './models.js';
import { createStreamAntigravity, type ProviderScope } from './provider.js';
import { spawnNodeAgyProcess } from './src/bin/acpHost.js';
import { createNodeBridgeFileSystem } from './src/bin/fsHost.js';
import { piHost } from './src/bin/piHost.js';

export type { AgyChildProcess, AgyProcessSpawner, AgyProcessSpawnRequest };
export type { BridgeFileStat, BridgeFileSystem, BridgeHost };
export type { McpCryptoCapabilities, McpHttpCapabilities, McpHttpServerHandle, McpServerCapabilities };
export type { AntigravityProcessPool, ProcessLease, ProcessSpec, SessionContext } from './provider.js';

export interface AntigravityBridgeOptions {
  cwd?: string;
  homeDirectory?: string;
  env?: Record<string, string | undefined>;
  host?: BridgeHost;
  fs?: BridgeFileSystem;
  processPool?: ProviderScope['pool'];
  spawnProcess?: AgyProcessSpawner;
  mcp?: McpServerCapabilities;
  resolveSessionContext?: ProviderScope['resolveSessionContext'];
  onDisposeSession?(sessionId: string, listener: (sessionId: string) => Promise<void>): void;
}

// Workspaces come from each Pi session; Pi's one-argument loader passes none. A host can load
// this module once and create several instances: Po's shared model runtime streams through the
// host instance, while only the per-session instance sees session_start. Module scope lets every
// instance find the session's workspace and release its Antigravity processes.
const cwds = new Map<string, string>();
const streams = new Set<ReturnType<typeof createStreamAntigravity>>();

function createBridge(options?: AntigravityBridgeOptions) {
  const host = options?.host ?? piHost;
  const fs = options?.fs ?? host.fs ?? createNodeBridgeFileSystem();
  configureBridgeLogger(options?.env ?? host.env(), undefined, {
    cwd: () => options?.cwd ?? host.cwd(),
    onWarning: host.emitWarning,
  });
  host.onBeforeExit?.(shutdownBridgeLogs);

  let refresh: (() => void) | undefined;
  const initialConfig = loadConfig(fs, options?.cwd, options?.homeDirectory);
  const cached = usesStandardBridgeProfile(initialConfig)
    ? readCatalogCache(fs, bridgeHome(fs, options?.homeDirectory))
    : undefined;
  let models: BridgeModel[] = buildModels(initialConfig, cached);

  const cwdFor = (sessionId: string) =>
    cwds.get(sessionId) ?? options?.cwd ?? (cwds.size === 1 ? [...cwds.values()][0] : undefined);

  const stream = createStreamAntigravity({
    cwdFor,
    configFor: (cwd, homeDirectory) => loadConfig(fs, cwd, homeDirectory),
    env: options?.resolveSessionContext ? {} : (options?.env ?? host.env()),
    pool: options?.processPool,
    spawnProcess: options?.spawnProcess ?? host.spawnProcess ?? spawnNodeAgyProcess,
    fs,
    mcp: options?.mcp ?? host.mcp,
    resolveSessionContext: options?.resolveSessionContext,
    onDisposeSession: (sessionId, listener) => options?.onDisposeSession?.(sessionId, listener),
    onModels: (config: Config, advertised, homeDirectory) => {
      const normalized = normalizeCatalogOptions(advertised);
      if (normalized.length === 0) return;
      if (usesStandardBridgeProfile(config)) writeCatalogCache(fs, bridgeHome(fs, homeDirectory), normalized);
      const next = buildModels(config, normalized);
      if (JSON.stringify(next) === JSON.stringify(models)) return;
      models = next;
      refresh?.();
    },
  });

  const provider = () => ({ baseUrl: PROVIDER_ID, apiKey: 'not-used', api: PROVIDER_ID, models, streamSimple: stream });
  function attach(pi: ExtensionAPI) {
    refresh = () => pi.registerProvider(PROVIDER_ID, provider());
    if (!options?.resolveSessionContext) streams.add(stream);
    pi.on('session_start', (_event, ctx) => {
      if (options?.resolveSessionContext) return;
      streams.add(stream);
      cwds.set(ctx.sessionManager.getSessionId(), ctx.cwd);
    });
    pi.on('session_shutdown', async (_event, ctx) => {
      const sessionId = ctx.sessionManager.getSessionId();
      if (!options?.resolveSessionContext) {
        await Promise.all([...streams].map((each) => each.dispose(sessionId)));
        streams.delete(stream);
        cwds.delete(sessionId);
      }
      await flushBridgeLogs();
    });
    // A model switch applies at the next turn; an Antigravity prompt still waiting
    // on tool results for the old model is cancelled instead of left hanging.
    pi.on('turn_start', (_event, ctx) => {
      if (ctx.model?.provider === PROVIDER_ID) return;
      const sessionId = ctx.sessionManager.getSessionId();
      if (options?.resolveSessionContext) stream.releaseIdle(sessionId);
      else for (const each of streams) each.releaseIdle(sessionId);
    });
    pi.on('agent_end', flushBridgeLogs);
  }
  return {
    name: PROVIDER_ID,
    get provider() {
      return provider();
    },
    attach,
  };
}

/** Po owns the registry and admits each stream against its session token. */
export function createPoAntigravityProvider(
  options: AntigravityBridgeOptions &
    Required<Pick<AntigravityBridgeOptions, 'cwd' | 'resolveSessionContext' | 'onDisposeSession'>>,
) {
  if (!options.resolveSessionContext || !options.onDisposeSession)
    throw new Error('Antigravity requires Po session admission and disposal');
  return createBridge(options);
}

export function registerAntigravityBridge(pi: ExtensionAPI, options?: AntigravityBridgeOptions) {
  const bridge = createBridge(options);
  bridge.attach(pi);
  pi.registerProvider(bridge.name, bridge.provider);
  return bridge.provider.streamSimple;
}

export { registerAntigravityBridge as default };
