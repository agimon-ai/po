import type { DesktopEnvironmentConfig } from '@agimon-ai/po-config';
import type {
  getValidatedRuntimeEnvironment,
  packagedTestEnvironment,
} from '@agimon-ai/po-host-node/runtimeEnvironment';
import type { Path } from 'effect';

interface LaunchHost {
  path: Pick<Path.Path, 'join' | 'resolve' | 'dirname'> & { delimiter: string };
  pathToFileURL: (path: string) => URL;
  platform: string;
  arch: string;
  homeDirectory: string;
  getValidatedRuntimeEnvironment: typeof getValidatedRuntimeEnvironment;
}

export const DEFAULT_PORT = 7533;
export const DEFAULT_HEADLESS_PORT = 7534;
export const LOOPBACK_HOST = '127.0.0.1';
/** Node flag that trusts the operating system's certificate store, so a private CA works. */
export const SYSTEM_CA_FLAG = '--use-system-ca';
/** URLs whose system proxy the children use: the npm registry, as runtime installs reach it. */
export const PROXY_PROBE_URLS = { https: 'https://registry.npmjs.org/', http: 'http://registry.npmjs.org/' } as const;
/** Hosts the children reach directly; with Node's env proxy on, loopback would otherwise be proxied. */
const LOOPBACK_NO_PROXY = ['localhost', LOOPBACK_HOST, '::1'] as const;
const HTTPS_PROXY_VARIABLES = ['HTTPS_PROXY', 'https_proxy'] as const;
const HTTP_PROXY_VARIABLES = ['HTTP_PROXY', 'http_proxy'] as const;
/** Brackets the environment a login shell prints, so text from its startup files is ignored. */
export const SHELL_ENVIRONMENT_MARKER = '__PO_SHELL_ENVIRONMENT__';
const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;
/** Bookkeeping that describes the capturing shell itself rather than your setup. */
const SHELL_INTERNAL_VARIABLES = new Set(['PWD', 'OLDPWD', 'SHLVL', '_']);
/** Variables Po cannot start without, so no environment policy removes them. */
const CORE_VARIABLES = new Set(['HOME', 'LOGNAME', 'PATH', 'SHELL', 'USER', 'USERNAME', 'TMPDIR', 'TEMP', 'TMP']);
/** Host credentials and explicit log-level overrides read from your shell, kept although other `PO_` variables are not. */
const INHERITED_PO_VARIABLE = /^PO_(?:(?:APNS|FCM)_|LOG_LEVEL$)/u;
/** The proxies the operating system resolved for each scheme; absent means direct. */
export interface SystemProxy {
  https?: string;
  http?: string;
}

/**
 * The proxy URL in one Chromium proxy resolution, such as `PROXY host:8080; DIRECT`.
 *
 * Entries are tried in order and the first usable one wins. `DIRECT` first means no
 * proxy. SOCKS entries are skipped: Node's env proxy speaks only HTTP and HTTPS proxies.
 */
export function proxyUrlFromResolution(resolution: string): string | undefined {
  for (const entry of resolution.split(';')) {
    const [kind = '', address] = entry.trim().split(/\s+/u);
    const scheme = kind.toUpperCase();
    if (scheme === 'DIRECT') return undefined;
    if (address === undefined) continue;
    if (scheme === 'PROXY' || scheme === 'HTTP') return `http://${address}`;
    if (scheme === 'HTTPS') return `https://${address}`;
  }
  return undefined;
}

/**
 * Proxy variables for the children from the system proxy, each only when the parent left
 * it unset. An app started from Finder inherits no proxy variables at all.
 */
export function systemProxyEnvironment(base: NodeJS.ProcessEnv, proxy: SystemProxy): Record<string, string> {
  const unset = (names: readonly string[]): boolean => names.every((name) => !base[name]?.trim());
  return {
    ...(proxy.https !== undefined && unset(HTTPS_PROXY_VARIABLES) ? { HTTPS_PROXY: proxy.https } : {}),
    ...(proxy.http !== undefined && unset(HTTP_PROXY_VARIABLES) ? { HTTP_PROXY: proxy.http } : {}),
  };
}

/** The variables between the markers of `env -0` output; undefined when the shell printed none. */
export function shellEnvironmentFromOutput(output: string): Record<string, string> | undefined {
  const [, body] = output.split(SHELL_ENVIRONMENT_MARKER);
  const entries = (body ?? '').split('\0').flatMap((entry) => {
    const separator = entry.indexOf('=');
    const name = entry.slice(0, separator);
    return separator > 0 && VARIABLE_NAME.test(name) && !SHELL_INTERNAL_VARIABLES.has(name)
      ? [[name, entry.slice(separator + 1)] as const]
      : [];
  });
  return entries.length === 0 ? undefined : Object.fromEntries(entries);
}

/** Whether a name matches any pattern, `*` matching anything and case ignored. */
function matcher(patterns: readonly string[] = []): (name: string) => boolean {
  const escape = (text: string): string => text.replace(/[.+?^${}()|[\]\\]/gu, '\\$&');
  const expressions = patterns.map((pattern) => new RegExp(`^${pattern.split('*').map(escape).join('.*')}$`, 'iu'));
  return (name) => expressions.some((expression) => expression.test(name));
}

/**
 * The environment the children start from, after your `desktopEnvironment` policy. The core
 * variables and Po's own `PO_` switches always pass (`hubEnvironment` decides those), and `set`
 * wins over everything inherited.
 */
export function desktopEnvironment(
  source: Readonly<Record<string, string | undefined>>,
  policy: DesktopEnvironmentConfig = {},
): Record<string, string> {
  const excluded = matcher(policy.exclude);
  const included = matcher(policy.includeOnly);
  const restricted = (policy.includeOnly?.length ?? 0) > 0;
  const kept = Object.entries(source).filter((entry): entry is [string, string] => {
    const [name, value] = entry;
    if (value === undefined) return false;
    if (CORE_VARIABLES.has(name) || name.startsWith('PO_')) return true;
    if (policy.inherit === 'core' || excluded(name)) return false;
    return !restricted || included(name);
  });
  return { ...Object.fromEntries(kept), ...policy.set };
}

/** The parent's proxy exclusions plus loopback. Node reads `no_proxy` before `NO_PROXY`. */
function noProxyWithLoopback(base: NodeJS.ProcessEnv): string {
  const inherited = (base.no_proxy ?? base.NO_PROXY ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '');
  return [...new Set([...inherited, ...LOOPBACK_NO_PROXY])].join(',');
}

/** Locates the bundled presentation entry in the desktop runtime artifact. */
export function hubEntry(
  { join }: Pick<LaunchHost['path'], 'join'>,
  input: { resourcesPath: string; packaged: boolean; projectRoot: string },
): string {
  const runtimeRoot = input.packaged
    ? join(input.resourcesPath, 'runtime')
    : join(input.projectRoot, 'build', 'runtime');
  return join(runtimeRoot, 'po-web', 'dist', 'bin', 'serve.mjs');
}

/** Locates the bundled client-neutral headless entry in the desktop runtime artifact. */
export function headlessEntry(
  { join }: Pick<LaunchHost['path'], 'join'>,
  input: { resourcesPath: string; packaged: boolean; projectRoot: string },
): string {
  const runtimeRoot = input.packaged
    ? join(input.resourcesPath, 'runtime')
    : join(input.projectRoot, 'build', 'runtime');
  return join(runtimeRoot, 'po', 'dist', 'bin', 'serve.mjs');
}

/** Packaged metadata, not the launching shell, selects a bundled app's named home. */
export function packagedLaunchEnvironment(
  testEnvironment: typeof packagedTestEnvironment,
  base: NodeJS.ProcessEnv,
  environmentName: unknown,
  homeDirectory: string,
): Record<string, string> {
  if (environmentName !== undefined && environmentName !== 'test') {
    throw new Error('Unsupported packaged Po environment.');
  }
  const inherited = Object.fromEntries(
    Object.entries(base).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined && (!entry[0].startsWith('PO_') || INHERITED_PO_VARIABLE.test(entry[0])),
    ),
  );
  delete inherited.PI_CODING_AGENT_DIR;
  return {
    ...inherited,
    PO_DISTRIBUTION: 'desktop',
    ...(environmentName === 'test' ? testEnvironment(homeDirectory).env : {}),
  };
}

/**
 * Runs every desktop child on Electron's Node runtime and points dynamic launch
 * seams at files in the bundled artifact rather than an installed node_modules.
 * Runtime packages install with upm from the bundled catalog (`PO_PACKAGE_CATALOG`).
 */
export function hubEnvironment(
  { path, pathToFileURL, platform, arch, homeDirectory, getValidatedRuntimeEnvironment }: LaunchHost,
  base: NodeJS.ProcessEnv,
  entry: string,
  desktopDistribution = false,
): NodeJS.ProcessEnv {
  const context = getValidatedRuntimeEnvironment(base, base.HOME ?? homeDirectory);
  // Inherited `PO_` switches would override the bundled runtime, but host credentials such as native push keys must pass.
  const inherited = Object.fromEntries(
    Object.entries(base).filter(([name]) => !name.startsWith('PO_') || INHERITED_PO_VARIABLE.test(name)),
  );
  const noProxy = noProxyWithLoopback(base);
  const environment = {
    ...inherited,
    ELECTRON_RUN_AS_NODE: '1',
    // Every thread, upm's registry workers included, honours the proxy variables from startup.
    NODE_USE_ENV_PROXY: '1',
    NO_PROXY: noProxy,
    no_proxy: noProxy,
  };
  if (context?.checkoutRoot) {
    return {
      ...environment,
      ...context.env,
      ...(base.PO_ENVIRONMENT_RESET_HARNESS === '1' ? { PO_ENVIRONMENT_RESET_HARNESS: '1' } : {}),
      ...(desktopDistribution ? { PO_DISTRIBUTION: 'desktop' } : {}),
    };
  }
  const runtimeRoot = path.resolve(path.dirname(entry), '..', '..', '..');
  const artifact = (...segments: string[]): string => path.join(runtimeRoot, ...segments);
  return {
    ...environment,
    ...context?.env,
    ...(desktopDistribution ? { PO_DISTRIBUTION: 'desktop' } : {}),
    ...(desktopDistribution ? { PO_DESKTOP_PREBUILT: artifact('prebuilt', '.po') } : {}),
    NODE_PATH: artifact('node_modules'),
    PO_SERVER_COMMAND: artifact('po', 'dist', 'bin', 'serve.mjs'),
    // Session composition resolves Po's own extension entries from the preserved package, not the launcher.
    PO_PACKAGE_ROOT: artifact('node_modules', '@agimon-ai', 'po-cli'),
    PO_PACKAGE_CATALOG: artifact('catalog', 'index.json'),
    PO_WEB_MODULE: pathToFileURL(artifact('po-web', 'dist', 'index.mjs')).href,
    PO_WEB_PACKAGE_ROOT: artifact('po-web'),
    PO_CLOUDFLARED: artifact('vendor', 'cloudflared', platform === 'win32' ? 'cloudflared.exe' : 'cloudflared'),
    PO_TAILCAT: artifact('vendor', 'tailcat', 'tailcat'),
    PO_RMUX_BINARY: artifact(
      'node_modules',
      '@agimon-ai',
      `po-runner-rmux-${platform}-${arch}`,
      'vendor',
      'bin',
      'rmux',
    ),
    PO_RTK_BINARY: artifact('node_modules', '@agimon-ai', `po-runner-rtk-${platform}-${arch}`, 'vendor', 'bin', 'rtk'),
  };
}

/** Environment variable carrying the per-launch Po Cloud proxy key to the presentation process. */
export const CLOUD_KEY_ENV = 'PO_WEB_CLOUD_KEY';

/**
 * The presentation child's environment: the shared child runtime plus this launch's Po Cloud key.
 * Added after `hubEnvironment`, which drops inherited `PO_` variables, and never given to the headless child.
 */
export function presentationEnvironment(plan: {
  environment: NodeJS.ProcessEnv;
  cloudKey?: string;
}): NodeJS.ProcessEnv {
  return {
    ...plan.environment,
    ...(plan.cloudKey === undefined || plan.cloudKey === '' ? {} : { [CLOUD_KEY_ENV]: plan.cloudKey }),
  };
}

/** The argv for the client-neutral process owned by Desktop, Node flags first. */
export function headlessArguments(
  plan: { headlessEntry: string; headlessPort: number; tokenFile: string; safeMode?: boolean },
  environment: NodeJS.ProcessEnv,
): string[] {
  return [
    ...(/--max[-_]old[-_]space[-_]size/.test(environment.NODE_OPTIONS ?? '') ? [] : ['--max-old-space-size=10240']),
    SYSTEM_CA_FLAG,
    plan.headlessEntry,
    '--auth-token-file',
    plan.tokenFile,
    // HOME need not be a repository. Open a workspace/session through the cockpit.
    '--no-session',
    ...(plan.safeMode === true ? ['--safe-mode'] : []),
    '--name',
    'Po Desktop',
    '--web',
    String(plan.headlessPort),
  ];
}

/** The argv for the presentation-only proxy owned by Desktop. */
export function hubArguments(plan: {
  entry: string;
  host: string;
  port: number;
  headlessPort: number;
  token: string;
}): string[] {
  return [
    plan.entry,
    '--host',
    plan.host,
    '--port',
    String(plan.port),
    '--headless-url',
    `http://${plan.host}:${String(plan.headlessPort)}`,
    '--headless-token',
    plan.token,
  ];
}
