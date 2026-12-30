import fs from 'node:fs/promises';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  type Experimental,
  type InstallOptions,
  type InstallResult,
  type LogLevel,
  type PruneResult,
  type SpecOptions,
  type StoreAccess,
} from 'upm';

/** The build ships a pinned, scoped resolver correction inside the published dist. */
async function compatibleUpm(packageRoot: string | undefined): Promise<typeof import('upm')> {
  const exists = (target: string): Promise<boolean> =>
    fs.access(target).then(
      () => true,
      () => false,
    );
  let directory = path.dirname(fileURLToPath(import.meta.url));
  for (;;) {
    const candidate = path.join(directory, 'dist/vendor/upm/index.mjs');
    if (await exists(candidate)) return import(pathToFileURL(candidate).href);
    const parent = path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  const resolvers = [createRequire(import.meta.url)];
  if (packageRoot) resolvers.push(createRequire(path.resolve(packageRoot, 'package.json')));
  let lastError: unknown;
  for (const resolve of resolvers) {
    try {
      const root = path.dirname(resolve.resolve('@agimon-ai/po-host-node/package.json'));
      const candidate = path.join(root, 'dist/vendor/upm/index.mjs');
      if (await exists(candidate)) return import(pathToFileURL(candidate).href);
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(
    'Cannot locate the Po Node host package.',
    lastError === undefined ? undefined : { cause: lastError },
  );
}

/**
 * Runtime packages: what Po installs at run time (layer packages, npm plugins)
 * goes through upm into a directory under Po's home, never through a spawned
 * package manager.
 *
 * Every call passes the store explicitly as `<po home>/store`; upm would
 * otherwise fall back to `UPM_STORE` and then `~/.upm/store`.
 *
 * Proxies: Node's env proxy (`NODE_USE_ENV_PROXY=1` or `--use-env-proxy`) only
 * covers upm's registry worker threads when it is present at process start.
 * When a proxy variable is set without it, this module installs the proxy at
 * run time with `http.setGlobalProxyFromEnv()`, which covers the main thread
 * only, and so asks upm to read the registry on the main thread
 * (`experimental.resolvePool: 0`).
 *
 * Certificates: a private CA is supplied the usual Node ways, with
 * `NODE_EXTRA_CA_CERTS` or `--use-system-ca`. Whether either reaches upm's
 * worker threads is not verified.
 */

/** Days a newly picked version must have been published, matching `pnpm-workspace.yaml`. */
export const RUNTIME_MIN_RELEASE_AGE_DAYS = 2;
/**
 * Packages that are never held back: the first-party scopes and the pins `pnpm-workspace.yaml`
 * excludes by version. upm only honours name or scope entries, so the pins are listed by name.
 */
export const RUNTIME_MIN_RELEASE_AGE_EXCLUDE: readonly string[] = [
  '@agimon-ai/*',
  '@agiflowai/*',
  '@earendil-works/*',
  'effect',
];

const STORE_DIRECTORY = 'store';
const ENV_PROXY_FLAG = '--use-env-proxy';
const ENV_PROXY_ENABLED = '1';
const PROXY_VARIABLES = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy'] as const;
const NO_PROXY_VARIABLES = ['NO_PROXY', 'no_proxy'] as const;

/** Whether Node's env proxy was on when the process started. */
function isStartupEnvProxyEnabled(environment: Readonly<Record<string, string | undefined>>): boolean {
  return (
    environment.NODE_USE_ENV_PROXY === ENV_PROXY_ENABLED ||
    process.execArgv.includes(ENV_PROXY_FLAG) ||
    (environment.NODE_OPTIONS ?? '').split(/\s+/).includes(ENV_PROXY_FLAG)
  );
}

/** The proxy settings last installed with `setGlobalProxyFromEnv`, so a repeat call keeps the pool. */
let appliedProxySettings: string | undefined;

/**
 * How runtime package traffic reaches a proxy:
 * - `startup`: Node's env proxy was on at process start and covers every thread;
 * - `runtime`: a proxy variable is set without it, so the main thread carries all registry traffic;
 * - `none`: no proxy variable is set.
 */
export type RuntimeProxyMode = 'startup' | 'runtime' | 'none';

export interface RuntimePackageOptions {
  /** The project upm works on: its `package.json`, `upm.lock` and `node_modules`. */
  dir: string;
  /** Po's home; the store is always `<poHome>/store`. */
  poHome: string;
  /**
   * Extra `.npmrc` files, such as the workspace's own, read after `~/.npmrc` and before
   * `<dir>/.npmrc`: their scoped registries and credentials reach the shared runtime
   * without being copied into it. A missing file reads as empty.
   */
  npmrcFiles?: readonly string[];
  /** Admitted process environment used to detect proxy settings without reading process.env. */
  environment?: Readonly<Record<string, string | undefined>>;
  log?: (message: string, level: LogLevel) => void;
}

/** `npmrcFiles` is Po's addition to upm's config loader, applied by the build patch in tsdown.config.ts. */
interface NpmrcFilesAccess {
  npmrcFiles?: string[];
}

export interface InstallRuntimePackagesOptions extends RuntimePackageOptions {
  /** Pick from kept registry documents however old; ask the registry only for what they cannot answer. */
  preferOffline?: boolean;
  /** Never use the network: install from `upm.lock` and the store. */
  offline?: boolean;
  /** Registry base url for this install, over `.npmrc` and `npm_config_registry`. */
  registry?: string;
}

function proxySettings(environment: Readonly<Record<string, string | undefined>>): string | undefined {
  const proxies = PROXY_VARIABLES.map((name) => environment[name]?.trim() ?? '');
  if (!proxies.some(Boolean)) return undefined;
  return [...proxies, ...NO_PROXY_VARIABLES.map((name) => environment[name]?.trim() ?? '')].join('\n');
}

export function runtimeProxyMode(environment: Readonly<Record<string, string | undefined>> = {}): RuntimeProxyMode {
  if (isStartupEnvProxyEnabled(environment)) return 'startup';
  return proxySettings(environment) === undefined ? 'none' : 'runtime';
}

/** Installs the runtime proxy when needed and returns the upm tuning that keeps traffic on it. */
function proxyTuning(
  log: RuntimePackageOptions['log'],
  environment: Readonly<Record<string, string | undefined>> = {},
): Experimental | undefined {
  if (isStartupEnvProxyEnabled(environment)) return undefined;
  const settings = proxySettings(environment);
  if (settings === undefined) return undefined;
  if (settings !== appliedProxySettings) {
    if (typeof http.setGlobalProxyFromEnv === 'function') {
      http.setGlobalProxyFromEnv(environment);
      appliedProxySettings = settings;
    } else {
      log?.('this Node.js has no http.setGlobalProxyFromEnv; start it with NODE_USE_ENV_PROXY=1', 'warn');
    }
  }
  return { resolvePool: 0 };
}

export function runtimeStoreDirectory(poHome: string): string {
  return path.join(poHome, STORE_DIRECTORY);
}

/** Installs the dependency set `<dir>/package.json` declares. */
export async function installRuntimePackages(options: InstallRuntimePackagesOptions): Promise<InstallResult> {
  // Offline catalog repairs need the transitive registry metadata and files that
  // first-launch installation used to populate. Never write into the application.
  const bundled = options.environment?.PO_DESKTOP_PREBUILT;
  if (options.offline && bundled && options.environment?.PO_DISTRIBUTION === 'desktop') {
    await fs.cp(runtimeStoreDirectory(bundled), runtimeStoreDirectory(options.poHome), {
      recursive: true,
      force: false,
      verbatimSymlinks: true,
    });
  }
  // upm treats an undefined option as an absent one (verified in upm 1.4.0's dist).
  const installOptions: InstallOptions & NpmrcFilesAccess = {
    dir: options.dir,
    store: runtimeStoreDirectory(options.poHome),
    npmrcFiles: options.npmrcFiles && [...options.npmrcFiles],
    minReleaseAge: RUNTIME_MIN_RELEASE_AGE_DAYS,
    minReleaseAgeExclude: [...RUNTIME_MIN_RELEASE_AGE_EXCLUDE],
    preferOffline: options.preferOffline,
    offline: options.offline,
    registry: options.registry,
    log: options.log,
    experimental: proxyTuning(options.log, options.environment),
  };
  const { install } = await compatibleUpm(options.environment?.PO_PACKAGE_ROOT);
  return install(installOptions);
}

/** The newest version of a package that the release-age policy allows. */
export async function resolveNewest(name: string, options: RuntimePackageOptions): Promise<string> {
  // upm's resolve always reads the registry on the main thread, so the runtime proxy covers it.
  proxyTuning(options.log, options.environment);
  // upm 1.4.0's resolve keeps registry documents in `options.store` although SpecOptions does not
  // declare it; without it they land in ~/.upm/store.
  const specOptions: SpecOptions & StoreAccess & NpmrcFilesAccess = {
    dir: options.dir,
    store: runtimeStoreDirectory(options.poHome),
    npmrcFiles: options.npmrcFiles && [...options.npmrcFiles],
    minReleaseAge: RUNTIME_MIN_RELEASE_AGE_DAYS,
    minReleaseAgeExclude: [...RUNTIME_MIN_RELEASE_AGE_EXCLUDE],
    log: options.log,
  };
  const { resolve } = await compatibleUpm(options.environment?.PO_PACKAGE_ROOT);
  const [manifest] = await resolve([name], specOptions);
  if (!manifest?.version) throw new Error(`The registry reported no version for ${name}.`);
  return manifest.version;
}

/** Drops stale project entries under `dir` and store content no package index references. */
export async function pruneRuntimePackages(options: RuntimePackageOptions): Promise<PruneResult> {
  const { prune } = await compatibleUpm(options.environment?.PO_PACKAGE_ROOT);
  return prune({ dir: options.dir, store: runtimeStoreDirectory(options.poHome), log: options.log });
}

/** Resolve Po's own UPM, never a binary from the package being built. */
export function runtimeUpmBuildArgs(): string[] {
  const manifest = createRequire(import.meta.url).resolve('@agimon-ai/po-host-node/package.json');
  const url = pathToFileURL(path.join(path.dirname(manifest), 'dist/vendor/upm/index.mjs'));
  // UPM's CLI installs before running. Local builds must not replace the checkout dependency tree.
  return [
    '--input-type=module',
    '--eval',
    "const { run } = await import(process.argv[1]); process.exitCode = (await run('build', { install: false })).code;",
    url.href,
  ];
}
