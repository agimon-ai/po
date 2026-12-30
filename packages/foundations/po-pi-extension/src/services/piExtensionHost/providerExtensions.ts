import type { FileSystem } from '@agimon-ai/po-agent/env';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import type { ProviderSessionAdmission } from '@agimon-ai/po-core/piExtensionSupport';
import {
  createEventBus,
  DefaultPackageManager,
  DefaultResourceLoader,
  ModelRegistry,
  SettingsManager as PiSettingsManager,
  type ExtensionAPI,
  type InlineExtension,
  type LoadExtensionsResult,
  type ModelRuntime,
} from '@earendil-works/pi-coding-agent';
import type { Path } from 'effect';

import type { AntigravityPool } from './antigravityPool';

export interface AntigravityMcpCapabilities {
  readonly http: {
    createHttpServer(options: {
      readonly host: string;
      readonly port: number;
      readonly handle: (request: Request) => Promise<Response>;
    }): Promise<{ readonly port: number; close(): Promise<void> | void }>;
  };
  readonly crypto: {
    timingSafeEqual(left: Uint8Array, right: Uint8Array): boolean;
  };
}

interface AntigravityRegistration {
  cwd: string;
  homeDirectory?: string;
  processPool: AntigravityPool;
  mcp?: AntigravityMcpCapabilities;
  resolveSessionContext(sessionId: string, token: unknown): ProviderSessionAdmission | undefined;
  onDisposeSession(sessionId: string, listener: (sessionId: string) => Promise<void>): void;
}
/**
 * Extension entries of the provider packages listed under `providers.packages` in Po's host config.
 *
 * Resolve installed packages under Po's agent directory (`npm/`, `git/`) and local paths (a folder or an entry file;
 * relative paths resolve against the agent directory) before passing their paths to Pi's resource loader with
 * discovery disabled. Auto-discovered `extensions/` folders are not loaded. A package that is not installed is skipped,
 * never installed, so starting a session cannot trigger a network install.
 */
export async function resolveProviderPackageEntries(options: {
  readonly cwd: string;
  readonly agentDir: string;
  readonly packages: readonly string[] | undefined;
  readonly onNotice?: (message: string) => void;
}): Promise<readonly string[]> {
  if (options.packages === undefined || options.packages.length === 0) return [];
  try {
    const packages = new DefaultPackageManager({
      cwd: options.cwd,
      agentDir: options.agentDir,
      settingsManager: PiSettingsManager.inMemory({ packages: [...options.packages] }),
    });
    const resolved = await packages.resolve(async (source) => {
      options.onNotice?.(`Provider package ${source} is not installed under ${options.agentDir}; skipped.`);
      return 'skip';
    });
    return resolved.extensions
      .filter((resource) => resource.enabled && resource.metadata.origin === 'package')
      .map((resource) => resource.path);
  } catch (error) {
    // Provider packages are optional additions; a broken entry must not stop the session.
    options.onNotice?.(`Provider packages: ${error instanceof Error ? error.message : String(error)}`);
    return [];
  }
}

/** Reads manifests and skill bodies through the composition root's admitted filesystem. */
export type PiExtensionFiles = Pick<FileSystem, 'readTextFile'>;

/** Only the owning manifest opts the installed bridge into its scoped registration API. */
async function bridgePackage(
  entry: string,
  files: PiExtensionFiles,
  path: Path.Path,
): Promise<'claude' | 'antigravity' | undefined> {
  let directory = path.dirname(entry);
  for (;;) {
    const read = await files.readTextFile(path.join(directory, 'package.json'), BACKGROUND_CONTEXT);
    if (read.ok) {
      try {
        const manifest: unknown = JSON.parse(read.value);
        if (typeof manifest !== 'object' || manifest === null || !('name' in manifest)) return undefined;
        if (manifest.name === '@agimon-ai/po-claude-bridge') return 'claude';
        if (manifest.name === '@agimon-ai/po-antigravity-bridge') return 'antigravity';
        return undefined;
      } catch {
        // Malformed packages stay on Pi's ordinary loader/error path.
        return undefined;
      }
    }
    // Unreadable packages stay on Pi's ordinary loader/error path; only a missing manifest walks up.
    if (read.error.code !== 'not_found') return undefined;
    const parent = path.dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}

type ProviderMount = {
  name: string;
  provider: Parameters<ModelRegistry['registerProvider']>[1];
  attach(api: ExtensionAPI): void;
};

async function loadWithResourceLoader(
  options: {
    readonly cwd: string;
    readonly agentDir: string;
    readonly extensionPaths: readonly string[];
    readonly files: PiExtensionFiles;
    readonly path: Path.Path;
    readonly toFileUrl: (entry: string) => Promise<URL>;
    readonly antigravity?: Omit<AntigravityRegistration, 'cwd'>;
  },
  events: ReturnType<typeof createEventBus>,
  mount: (bridge: ProviderMount) => void,
): Promise<LoadExtensionsResult> {
  const extensionPaths: string[] = [];
  const extensionFactories: InlineExtension[] = [];
  for (const entry of options.extensionPaths) {
    const entryPath = options.path.resolve(options.cwd, entry);
    const kind = await bridgePackage(entryPath, options.files, options.path);
    if (!kind || (kind === 'antigravity' && !options.antigravity)) {
      extensionPaths.push(entry);
      continue;
    }
    extensionFactories.push({
      name: entry,
      async factory(pi) {
        // Pi's default factory contract does not expose its loader cwd. Pass the
        // trusted host cwd explicitly, without changing process-global state.
        const url = await options.toFileUrl(entryPath);
        const bridge = (await import(url.href)) as {
          createPoClaudeProvider?: (scope: { cwd: string; lifecycle?: unknown }) => ProviderMount;
          createPoAntigravityProvider?: (scope: AntigravityRegistration) => ProviderMount;
          registerAntigravityBridge?: (api: ExtensionAPI, scope: AntigravityRegistration) => unknown;
        };
        if (kind === 'antigravity' && options.antigravity) {
          const scope = { cwd: options.cwd, ...options.antigravity };
          if (typeof bridge.createPoAntigravityProvider === 'function') {
            const provider = bridge.createPoAntigravityProvider(scope);
            provider.attach(pi);
            mount(provider);
            return;
          }
          // Older installed packages only expose the scoped Pi registration.
          if (typeof bridge.registerAntigravityBridge !== 'function') {
            throw new Error('Antigravity bridge must export registerAntigravityBridge for scoped loading');
          }
          await bridge.registerAntigravityBridge(pi, scope);
        } else {
          if (typeof bridge.createPoClaudeProvider !== 'function') {
            throw new Error('Claude bridge must export createPoClaudeProvider for Po mounting');
          }
          const lifecycle = (options.antigravity as { lifecycle?: unknown } | undefined)?.lifecycle;
          const provider = bridge.createPoClaudeProvider({ cwd: options.cwd, ...(lifecycle ? { lifecycle } : {}) });
          provider.attach(pi);
          mount(provider);
        }
      },
    });
  }
  const loader = new DefaultResourceLoader({
    cwd: options.cwd,
    agentDir: options.agentDir,
    // Empty settings: the settings packages were already resolved (missing ones skipped) and
    // arrive as paths, so the loader must not resolve, and possibly install, them again.
    settingsManager: PiSettingsManager.inMemory(),
    eventBus: events,
    additionalExtensionPaths: extensionPaths,
    extensionFactories,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await loader.reload();
  return loader.getExtensions();
}

/**
 * Load Pi extensions and apply their provider registrations to the model runtime.
 *
 * `pi.registerProvider` only queues into the extension runtime while extensions load; Pi drains
 * that queue in `ExtensionRunner.bindCore`. The runner cannot exist before the harness runtime,
 * and the harness runtime is built from an already-resolved model, so waiting for `bindCore`
 * would resolve the session's default model before extension providers exist and silently fall
 * back to the first available model. Draining the queue here puts provider registration ahead of
 * model resolution.
 *
 * The result is returned so `createPiExtensionHost` reuses it instead of discovering again, which
 * keeps every extension factory running exactly once.
 */
export async function preloadPiExtensions(options: {
  readonly cwd: string;
  readonly agentDir: string;
  readonly models: ModelRuntime;
  readonly extensionPaths: readonly string[];
  readonly files: PiExtensionFiles;
  readonly path: Path.Path;
  readonly toFileUrl: (entry: string) => Promise<URL>;
  readonly antigravity?: Omit<AntigravityRegistration, 'cwd'>;
  readonly registerProviders?: boolean; // false when `models` already holds them (the shared host runtime)
  readonly onNotice?: (message: string) => void;
}): Promise<(LoadExtensionsResult & { readonly events?: ReturnType<typeof createEventBus> }) | undefined> {
  if (options.extensionPaths.length === 0) return undefined;

  const events = createEventBus();
  // Pi caches imported factories, not extension instances. Each preload gets its own runtime.
  const registry = new ModelRegistry(options.models);
  const result = await loadWithResourceLoader(options, events, ({ name, provider }) => {
    if (options.registerProviders !== false) registry.registerProvider(name, provider);
  });
  for (const failure of result.errors) options.onNotice?.(`Pi extension ${failure.path}: ${failure.error}`);

  // The same target bindCore uses: without providerActions it registers through ModelRegistry,
  // which delegates to this ModelRuntime.
  // Recorded on the result too, so a caller without onNotice still sees every failed registration.
  const report = (extensionPath: string, error: unknown): void => {
    const message = `provider registration failed: ${error instanceof Error ? error.message : String(error)}`;
    result.errors.push({ path: extensionPath, error: message });
    options.onNotice?.(`Pi extension ${extensionPath}: ${message}`);
  };

  for (const pending of options.registerProviders === false ? [] : result.runtime.pendingProviderRegistrations) {
    try {
      registry.registerProvider(pending.name, pending.config);
    } catch (error) {
      report(pending.extensionPath, error);
    }
  }
  for (const pending of options.registerProviders === false ? [] : result.runtime.pendingNativeProviderRegistrations) {
    try {
      registry.registerProvider(pending.provider);
    } catch (error) {
      report(pending.extensionPath, error);
    }
  }
  // Cleared so bindCore does not repeat registrations already applied to the same runtime.
  result.runtime.pendingProviderRegistrations = [];
  result.runtime.pendingNativeProviderRegistrations = [];

  return Object.assign(result, { events });
}
