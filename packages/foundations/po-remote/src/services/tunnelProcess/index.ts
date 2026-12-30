import type { PoHostNetworkService, PoHostProcessService } from '@agimon-ai/po-contract';
import { Effect, type Path } from 'effect';

import { PAIRING_PAGE_ROUTE } from '../../constants/remoteContract';
import type { TunnelConfig, TunnelLauncher, TunnelStartInput, TunnelStartResult } from '../../types/remoteContract';
import { PAIRING_PAGE_MARKER } from '../pairingPage';
import { decoder } from '../remoteBytes';
import { type RemoteRunEffect, type RemoteTimer, standaloneRunEffect, standaloneTimer } from '../remoteJobs';
import {
  describeTunnelFailure,
  extractTailcatAddress,
  extractTunnelUrl,
  mentionsRegisteredConnection,
  expandTunnelPaths,
  ownsNamedTunnel,
  redactTailcat,
  tailcatArgs,
  tunnelArgs,
} from '../tunnelOutput';

/** Explicit binary path, ahead of a PATH scan. */
export const CLOUDFLARED_ENV = 'PO_CLOUDFLARED';
/** The bundled tailcat binary, set by Desktop; a PATH scan is the fallback. */
export const TAILCAT_ENV = 'PO_TAILCAT';
/** The saved server key, so the tailcat address survives restarts. */
const TAILCAT_KEY_FILE = 'server.private.json';
// Give new quick-host DNS and negative caches time to settle, within a bounded startup.
const START_TIMEOUT_MS = 120_000;
const TERMINATE_GRACE_MS = 2000;
const SELF_TEST_ATTEMPTS = 240;
const SELF_TEST_RETRY_MS = 500;
const NAMED_RESTART_ATTEMPTS = 3;
const NAMED_RESTART_BASE_DELAY_MS = 500;
const NAMED_RESTART_MAX_DELAY_MS = 4000;
const NAMED_RESTART_STABLE_MS = 60_000;
const DEFAULT_NAMED_MONITOR_INTERVAL_MS = 30_000;
const DEFAULT_NAMED_MONITOR_TIMEOUT_MS = 5_000;
const NAMED_MONITOR_DEGRADED_THRESHOLD = 3;
const MAX_PROBE_BODY_BYTES = 64 * 1024;
/** Lines of process output kept for a failure report. */
const LOG_TAIL = 20;
const MAX_LOG_CHUNK_BYTES = 4096;
const MAX_TAILCAT_STDOUT_CHARS = 4096;
const UNAUTHORIZED = 401;
const REDIRECT_LIMIT = 400;
/** Cloudflare has the DNS route but no connector has registered yet. */
const EDGE_TUNNEL_UNAVAILABLE = 530;
const OK = 200;
const PID_FILE = 'tunnel.pid';
const TOKEN_FILE = 'tunnel.token';
const FILE_MODE = 0o600;
/** A pid file older than this is stale beyond usefulness and the pid has likely been recycled. */
const PID_FILE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export interface ProbeResult {
  status: number;
  body: string;
}

export type TunnelHealthStatus = 'healthy' | 'degraded' | 'unexpected_public_access';

export interface TunnelHealthEvent {
  status: TunnelHealthStatus;
  reason: string;
  consecutiveFailures: number;
}

export interface NamedTunnelMonitorOptions {
  /** Opt-in: must be explicitly true to enable periodic named Cloudflare origin checks. Off by default. */
  enabled?: boolean;
  /** Interval between completed checks. Defaults to 30 seconds. */
  intervalMs?: number;
  /** Combined deadline for one origin probe. Defaults to 5 seconds. */
  timeoutMs?: number;
  /** Consecutive transport or origin failures before marking degraded. Defaults to 3. */
  degradedThreshold?: number;
  /** Transition-only callback when tunnel reachability health changes. */
  onHealthChange?: (event: TunnelHealthEvent) => void;
  /** Test seam for scheduling and cancelling periodic checks. */
  timer?: RemoteTimer;
}

export interface TunnelChildStream {
  on(event: 'data', listener: (chunk: Uint8Array) => void): unknown;
}

export interface TunnelChildProcess {
  readonly pid?: number;
  readonly exitCode: number | null;
  readonly signalCode: string | null;
  readonly stdout: TunnelChildStream | null;
  readonly stderr: TunnelChildStream | null;
  kill(signal?: 'SIGTERM' | 'SIGKILL'): boolean;
  once(event: 'error', listener: (error: Error) => void): unknown;
  once(event: 'exit', listener: (code: number | null, signal?: string | null) => void): unknown;
  off(event: 'error', listener: (error: Error) => void): unknown;
  off(event: 'exit', listener: (code: number | null, signal?: string | null) => void): unknown;
}

export type TunnelSpawnProcess = (
  binary: string,
  args: readonly string[],
  options: { detached: boolean; stdio: ['ignore', 'ignore', 'ignore'] | ['ignore', 'pipe', 'pipe'] },
) => TunnelChildProcess;

export type TunnelExecFile = (
  binary: string,
  args: readonly string[],
  options: { timeout: number; maxBuffer: number },
  callback: (error: Error | null, stdout: string | Uint8Array, stderr: string | Uint8Array) => void,
) => unknown;

export interface TunnelFileSystem {
  readonly constants: { readonly X_OK: number };
  access(filePath: string, mode?: number): Promise<void>;
  rm(filePath: string, options: { force: boolean }): Promise<void>;
  mkdir(directory: string, options: { recursive: boolean; mode: number }): Promise<unknown>;
  chmod(filePath: string, mode: number): Promise<void>;
  realpath(filePath: string): Promise<string>;
  readFile(filePath: string, encoding: 'utf8'): Promise<string>;
  writeFile(filePath: string, data: string, options: { mode: number }): Promise<void>;
}

export interface TunnelSyncFileSystem {
  readFileSync(filePath: string, encoding: 'utf8'): string;
  rmSync(filePath: string, options: { force: boolean }): void;
}

export interface TunnelProcessDeps {
  readonly fs?: TunnelFileSystem;
  readonly syncFs?: TunnelSyncFileSystem;
  readonly hostProcess?: Pick<PoHostProcessService, 'pid' | 'platform' | 'kill' | 'onExit'>;
  readonly hostNetwork?: Pick<PoHostNetworkService, 'resolvePublic4' | 'pinnedFetch'>;
  readonly fetch?: (url: string, init?: RequestInit) => Promise<Response>;
}

export interface TunnelProcessOptions extends TunnelProcessDeps {
  timer?: RemoteTimer;
  runEffect?: RemoteRunEffect;
  readonly path: Path.Path;
  /** Explicit binary, ahead of the env var and the PATH scan. */
  cloudflaredPath?: string;
  /** Explicit tailcat binary, ahead of the env var and the PATH scan. */
  tailcatPath?: string;
  stateDir: string;
  /** Expands `~` in a named tunnel's config and token file paths. */
  homeDirectory?: string;
  /** Where `PO_CLOUDFLARED`, `PO_TAILCAT` and PATH are read. */
  environment?: Record<string, string | undefined>;
  onNotice?: (message: string) => void;
  /** Runs one short cloudflared command, such as `tunnel create`, and collects its output. */
  runCommand?: (binary: string, args: string[]) => Promise<CommandResult>;
  /** Spawns a tunnel subprocess without a shell. */
  spawnProcess?: TunnelSpawnProcess;
  /** Test seam: reaches the tunnel from outside, so the self-test needs no network. */
  probe?: (url: string, signal: AbortSignal) => Promise<ProbeResult>;
  /** Test seam: production waits briefly for a new public hostname to propagate. */
  selfTestRetryMs?: number;
  /** Test seam: production bounds the complete startup, including its self-test. */
  startTimeoutMs?: number;
  /** Test seam: production backs named-tunnel restarts off from 500 ms. */
  restartBaseDelayMs?: number;
  /** Test seam: production resets the rapid-crash budget after one stable minute. */
  restartStableMs?: number;
  /** Opt-in periodic reachability monitoring for named Cloudflare tunnels. Never restarts the connector. */
  namedTunnelMonitor?: NamedTunnelMonitorOptions;
  /** Called after a quick tunnel exits, or after named-tunnel recovery is exhausted. */
  onExit?: (message: string) => void;
}

/**
 * Finds a binary without a shell.
 *
 * A manual scan rather than `which`: spawning a shell to locate a binary is a
 * quoting hazard for no benefit, and this also works the same on every platform.
 */
async function findOnPath(
  path: Path.Path,
  binary: string,
  env: Record<string, string | undefined>,
  fs?: TunnelFileSystem,
): Promise<string | undefined> {
  if (fs === undefined) return undefined;
  const windows = path.sep === '\\';
  const names = windows ? [`${binary}.exe`, binary] : [binary];
  for (const directory of (env.PATH ?? '').split(windows ? ';' : ':')) {
    if (directory === '') continue;
    for (const name of names) {
      const candidate = path.join(directory, name);
      try {
        await fs.access(candidate, fs.constants.X_OK);
        return candidate;
      } catch {
        // Not here, or not executable; keep looking.
      }
    }
  }
  return undefined;
}

/** Deletes the saved tailcat server key, so the next start mints a new address. Used when an address leaks. */
export async function forgetTailcatKey(path: Path.Path, stateDir: string, fs?: TunnelFileSystem): Promise<void> {
  if (fs === undefined) throw new Error('forgetTailcatKey requires a host filesystem capability.');
  await fs.rm(path.join(stateDir, 'tailcat', TAILCAT_KEY_FILE), { force: true });
}

export async function findCloudflared(
  path: Path.Path,
  env: Record<string, string | undefined> = {},
  fs?: TunnelFileSystem,
): Promise<string | undefined> {
  return await findOnPath(path, 'cloudflared', env, fs);
}

/**
 * The one place a tunnel binary is chosen, for launching and for the cockpit's availability check alike:
 * an explicit path, then the env var, then a PATH scan. An empty value counts as unset.
 */
export async function resolveTunnelBinary(
  path: Path.Path,
  binary: 'cloudflared' | 'tailcat',
  paths: { cloudflaredPath?: string; tailcatPath?: string } = {},
  env: Record<string, string | undefined> = {},
  fs?: TunnelFileSystem,
): Promise<string | undefined> {
  const explicit = binary === 'tailcat' ? paths.tailcatPath : paths.cloudflaredPath;
  const fromEnv = env[binary === 'tailcat' ? TAILCAT_ENV : CLOUDFLARED_ENV];
  return explicit || fromEnv || (await findOnPath(path, binary, env, fs));
}

/** The bundled tailcat binary named by `PO_TAILCAT`, else one on PATH. */
export async function findTailcat(
  path: Path.Path,
  env: Record<string, string | undefined> = {},
  fs?: TunnelFileSystem,
): Promise<string | undefined> {
  return await resolveTunnelBinary(path, 'tailcat', {}, env, fs);
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  if (response.body === null) {
    return (await response.text()).slice(0, maxBytes);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let body = '';
  try {
    while (bytes < maxBytes) {
      const chunk = await reader.read();
      if (chunk.done) break;
      const remaining = maxBytes - bytes;
      const slice = chunk.value.byteLength > remaining ? chunk.value.subarray(0, remaining) : chunk.value;
      bytes += slice.byteLength;
      body += decoder.decode(slice, { stream: bytes < maxBytes });
      if (bytes >= maxBytes) {
        await reader.cancel();
        break;
      }
    }
  } finally {
    reader.releaseLock();
  }
  return body + decoder.decode();
}

async function defaultProbe(
  url: string,
  signal: AbortSignal,
  hostNetwork?: Pick<PoHostNetworkService, 'resolvePublic4' | 'pinnedFetch'>,
  request?: (url: string, init?: RequestInit) => Promise<Response>,
): Promise<ProbeResult> {
  if (!request) {
    if (hostNetwork?.resolvePublic4 && hostNetwork.pinnedFetch) {
      return await probeViaPublicDns(url, signal, hostNetwork);
    }
    throw new Error('Tunnel probe requires an injected fetch capability.');
  }
  try {
    const response = await request(url, { redirect: 'manual', signal });
    return { status: response.status, body: await readBoundedText(response, MAX_PROBE_BODY_BYTES) };
  } catch (error) {
    if ((error as { cause?: { code?: string } }).cause?.code !== 'ENOTFOUND') throw error;
    if (!hostNetwork?.resolvePublic4 || !hostNetwork.pinnedFetch) throw error;
    // A hostname routed moments ago can still be cached as missing by the local resolver,
    // so ask public DNS, which is what an outside device sees.
    return await probeViaPublicDns(url, signal, hostNetwork);
  }
}

async function probeViaPublicDns(
  url: string,
  signal: AbortSignal,
  hostNetwork: Pick<PoHostNetworkService, 'resolvePublic4' | 'pinnedFetch'>,
): Promise<ProbeResult> {
  const target = new URL(url);
  const addresses = await hostNetwork.resolvePublic4!(target.hostname, signal);
  const address = addresses[0];
  if (address === undefined) {
    throw Object.assign(new Error(`${target.hostname} not found`), { code: 'ENOTFOUND' });
  }
  const response = await hostNetwork.pinnedFetch!(url, { address, family: 4 }, signal);
  return { status: response.status, body: await readBoundedText(response, MAX_PROBE_BODY_BYTES) };
}

export interface RemoteOriginProbe {
  pair: ProbeResult;
  health: ProbeResult;
}

/** Reaches the pairing page and the health route through a public origin, from outside. */
export async function probeRemoteOrigin(
  origin: string,
  probe: (url: string, signal: AbortSignal) => Promise<ProbeResult> = defaultProbe,
  signal: AbortSignal = new AbortController().signal,
): Promise<RemoteOriginProbe> {
  return {
    pair: await probe(`${origin}${PAIRING_PAGE_ROUTE}`, signal),
    health: await probe(`${origin}/api/health`, signal),
  };
}

/** Why an origin is unsafe to call on: pairing must answer and everything else must refuse. */
export function remoteOriginFailure({ pair, health }: RemoteOriginProbe): string | undefined {
  // The agent would be on the public internet unauthenticated. This is
  // the one failure worth an automatic abort rather than a warning.
  if (health.status !== UNAUTHORIZED)
    return `${describeTunnelFailure('self_test_failed')} /api/health answered ${String(health.status)} through the tunnel.`;
  if (pair.status !== OK || !pair.body.includes(PAIRING_PAGE_MARKER))
    return `The pairing page answered ${String(pair.status)} through the tunnel.`;
  return undefined;
}

const TAILSCALE_CANDIDATES = ['tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale'];

/** `Self.DNSName` from `tailscale status --json`, without the trailing root dot. */
export function tailscaleDnsName(statusJson: string): string | undefined {
  try {
    const name = (JSON.parse(statusJson) as { Self?: { DNSName?: unknown } }).Self?.DNSName;
    return typeof name === 'string' && name !== '' ? name.replace(/\.$/u, '') : undefined;
  } catch {
    return undefined;
  }
}

/** The device's tailnet DNS name, or undefined when Tailscale is missing, logged out or unreadable. Never a shell. */
export async function detectTailscaleHostname(
  run?: TunnelExecFile,
  runEffect: RemoteRunEffect = standaloneRunEffect,
): Promise<string | undefined> {
  if (run === undefined) return undefined;
  for (const binary of TAILSCALE_CANDIDATES) {
    const output = await runEffect(
      Effect.callback<string | undefined>((resume) => {
        run(binary, ['status', '--json'], { timeout: 5000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) =>
          resume(Effect.succeed(error ? undefined : String(stdout))),
        );
      }),
    );
    if (output !== undefined) return tailscaleDnsName(output);
  }
  return undefined;
}

/**
 * Kills a tunnel left behind by a hub that could not clean up after itself.
 *
 * A SIGKILLed hub never runs its exit handler, and the child is not detached so
 * it is reparented rather than killed. It then holds the tunnel open against a
 * dead port. This is the sweep on the next start.
 *
 * The residual risk is pid reuse after a reboot. The age window narrows it and
 * on Linux the command line is checked; macOS has no equally cheap check, so
 * there the window stands.
 */
interface TunnelPidRecord {
  pid?: unknown;
  ownerPid?: unknown;
  startedAt?: unknown;
}

function validPid(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/** Only ESRCH proves the owner is gone; permission and platform errors fail safe. */
function ownerMayBeAlive(pid: number, hostProcess: Pick<PoHostProcessService, 'kill'>): boolean {
  if (!hostProcess.kill) return true;
  try {
    hostProcess.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: string }).code !== 'ESRCH';
  }
}

// sync: exported createRemoteRuntime must reap stale public tunnels before its synchronous startup returns.
export function reapStaleTunnel(
  path: Path.Path,
  stateDir: string,
  onNotice: (message: string) => void,
  deps?: {
    readonly syncFs?: TunnelSyncFileSystem;
    readonly hostProcess?: Pick<PoHostProcessService, 'platform' | 'kill'>;
  },
): void {
  const syncFs = deps?.syncFs;
  const hostProcess = deps?.hostProcess;
  if (syncFs === undefined) return;
  const pidPath = path.join(stateDir, PID_FILE);
  const tokenPath = path.join(stateDir, TOKEN_FILE);
  let raw: string;
  try {
    raw = syncFs.readFileSync(pidPath, 'utf8');
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') syncFs.rmSync(tokenPath, { force: true });
    return; // No pid file is the normal case; other read failures are unsafe to guess through.
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return; // A malformed record cannot prove that its owner is gone.
  }
  if (typeof parsed !== 'object' || parsed === null) return;
  const record = parsed as TunnelPidRecord;
  if (Object.hasOwn(record, 'ownerPid')) {
    if (!validPid(record.ownerPid) || (hostProcess !== undefined && ownerMayBeAlive(record.ownerPid, hostProcess)))
      return;
  }

  syncFs.rmSync(tokenPath, { force: true });
  syncFs.rmSync(pidPath, { force: true });
  const pid = validPid(record.pid) ? record.pid : undefined;
  const startedAt = typeof record.startedAt === 'number' ? record.startedAt : 0;
  if (pid === undefined || Date.now() - startedAt > PID_FILE_MAX_AGE_MS) return;
  if (hostProcess?.platform === 'linux') {
    try {
      const cmdline = syncFs.readFileSync(`/proc/${String(pid)}/cmdline`, 'utf8');
      if (!cmdline.includes('cloudflared') && !cmdline.includes('tailcat')) return;
    } catch {
      return; // The process is gone.
    }
  }
  if (!hostProcess?.kill) return;
  try {
    hostProcess.kill(pid, 'SIGTERM');
    onNotice(`stopped a tunnel left running by a previous hub (pid ${String(pid)})`);
  } catch (error) {
    if ((error as { code?: string }).code !== 'ESRCH') onNotice(`Could not stop stale tunnel: ${String(error)}`);
  }
}

function tailOf(lines: readonly string[]): string {
  return redactTailcat(lines.slice(-LOG_TAIL).join('').trim());
}

/** Creates the tailcat server key once, with its relay region fixed so the address stays stable. */
async function ensureTailcatKey(
  path: Path.Path,
  fs: TunnelFileSystem,
  binary: string,
  keyFile: string,
  spawnProcess: TunnelSpawnProcess,
  runEffect: RemoteRunEffect = standaloneRunEffect,
): Promise<void> {
  try {
    await fs.access(keyFile);
  } catch {
    await fs.mkdir(path.dirname(keyFile), { recursive: true, mode: 0o700 });
    const child = spawnProcess(binary, ['genkey', `--key=${keyFile}`, '--fixed-region'], {
      detached: false,
      stdio: ['ignore', 'ignore', 'ignore'],
    });
    const code = await runEffect(
      Effect.callback<number | null, Error>((resume) => {
        const onError = (error: Error): void => {
          cleanup();
          resume(Effect.fail(error));
        };
        const onExit = (exitCode: number | null): void => {
          cleanup();
          resume(Effect.succeed(exitCode));
        };
        const cleanup = (): void => {
          child.off('error', onError);
          child.off('exit', onExit);
        };
        child.once('error', onError);
        child.once('exit', onExit);
        return Effect.sync(cleanup);
      }),
    );
    if (code !== 0) throw new Error(`tailcat genkey exited with code ${String(code)}.`);
  }
  await fs.chmod(keyFile, FILE_MODE);
}

export interface CommandResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

function missingRunCommand(_binary: string, _args: string[]): Promise<CommandResult> {
  return Promise.resolve({
    ok: false,
    stdout: '',
    stderr: 'Tunnel command execution requires a host runCommand capability.',
  });
}

/**
 * The default named tunnel: creates a tunnel named after the hostname once, points the hostname
 * at it and returns its run token. A token needs no credentials file or config on this machine.
 * The DNS record is overwritten because the person chose this hostname for Po.
 */
async function provisionNamedTunnel(
  binary: string,
  hostname: string,
  run: (binary: string, args: string[]) => Promise<CommandResult>,
): Promise<string> {
  const step = async (args: string[]): Promise<string> => {
    const result = await run(binary, args);
    if (result.ok) return result.stdout;
    const cause = result.stderr.trim().split('\n').at(-1) ?? '';
    throw new Error(
      /origin ?cert|cert\.pem|tunnel login/iu.test(result.stderr)
        ? `Sign cloudflared in to Cloudflare once with \`cloudflared tunnel login\`, then turn the tunnel on again. ${cause}`
        : `\`cloudflared ${args.slice(0, 2).join(' ')}\` failed: ${cause}`,
    );
  };
  const existing = JSON.parse(await step(['tunnel', 'list', '--name', hostname, '--output', 'json'])) as unknown;
  if (!Array.isArray(existing) || existing.length === 0) await step(['tunnel', 'create', hostname]);
  await step(['tunnel', 'route', 'dns', '--overwrite-dns', hostname, hostname]);
  return (await step(['tunnel', 'token', hostname])).trim();
}

/** Copies a named tunnel token to a private runtime file understood by cloudflared. */
async function writeTokenFile(
  path: Path.Path,
  fs: TunnelFileSystem,
  config: TunnelConfig,
  stateDir: string,
): Promise<string | undefined> {
  if (config.kind !== 'named' || config.tokenFile === undefined) return undefined;
  let token: string;
  let sourcePath: string;
  try {
    sourcePath = await fs.realpath(config.tokenFile);
    token = (await fs.readFile(sourcePath, 'utf8')).trim();
  } catch {
    return undefined;
  }
  if (token === '') return undefined;
  return await writeRuntimeToken(path, fs, token, stateDir, sourcePath);
}

async function writeRuntimeToken(
  path: Path.Path,
  fs: TunnelFileSystem,
  token: string,
  stateDir: string,
  sourcePath?: string,
): Promise<string> {
  await fs.mkdir(stateDir, { recursive: true, mode: 0o700 });
  const tokenPath = path.join(stateDir, TOKEN_FILE);
  let existingTarget: string | undefined;
  try {
    existingTarget = await fs.realpath(tokenPath);
  } catch (error) {
    // Missing is the normal state before launch; other failures must not hide an alias.
    if ((error as { code?: string }).code !== 'ENOENT') throw error;
  }
  if (sourcePath !== undefined && (sourcePath === path.resolve(tokenPath) || sourcePath === existingTarget)) {
    throw new Error('The configured tunnel token file cannot also be Po runtime token storage.');
  }
  await fs.rm(tokenPath, { force: true });
  await fs.writeFile(tokenPath, token, { mode: FILE_MODE });
  await fs.chmod(tokenPath, FILE_MODE);
  return tokenPath;
}

export function createTunnelLauncher(options: TunnelProcessOptions): TunnelLauncher {
  const schedule = options.timer ?? standaloneTimer;
  const runEffect = options.runEffect ?? standaloneRunEffect;
  const { path, fs, hostNetwork } = options;
  // Every message passes redaction: a tailcat address must never reach a log or the cockpit.
  const notice = (message: string): void => options.onNotice?.(redactTailcat(message));
  const onExit = options.onExit && ((message: string): void => options.onExit?.(redactTailcat(message)));
  const restartBaseDelayMs = options.restartBaseDelayMs ?? NAMED_RESTART_BASE_DELAY_MS;
  const restartStableMs = options.restartStableMs ?? NAMED_RESTART_STABLE_MS;
  const probe =
    options.probe ?? ((url: string, signal: AbortSignal) => defaultProbe(url, signal, hostNetwork, options.fetch));
  const monitor = options.namedTunnelMonitor;

  return async function launch(input: TunnelStartInput): Promise<TunnelStartResult> {
    let stopped = false;
    let activeStop: (() => Promise<void>) | undefined;
    let stopPromise: Promise<void> | undefined;
    let recoveryPromise: Promise<void> | undefined;
    let pendingExit: string | undefined;
    let restartCount = 0;
    let lastReadyAt = 0;
    let monitorGeneration = 0;
    let monitorTimer: (() => void) | undefined;
    let monitorProbeAbort: AbortController | undefined;
    let monitorStatus: TunnelHealthStatus = 'healthy';
    let monitorConsecutiveFailures = 0;
    const recoveryAbort = new AbortController();
    const signal =
      input.signal === undefined ? recoveryAbort.signal : AbortSignal.any([input.signal, recoveryAbort.signal]);
    const supervisedInput: TunnelStartInput = { ...input, signal };
    const setMonitorTimer = monitor?.timer ?? schedule;

    function stopMonitor(): void {
      monitorGeneration += 1;
      if (monitorTimer !== undefined) {
        monitorTimer();
        monitorTimer = undefined;
      }
      monitorProbeAbort?.abort();
      monitorProbeAbort = undefined;
    }

    function reportMonitorTransition(status: TunnelHealthStatus, reason: string, consecutiveFailures: number): void {
      if (monitorStatus === status) return;
      monitorStatus = status;
      monitor?.onHealthChange?.({ status, reason, consecutiveFailures });
      if (status === 'unexpected_public_access') {
        notice(`named tunnel monitor: unexpected public access detected (${reason})`);
      } else if (status === 'degraded') {
        notice(
          `named tunnel monitor: origin reachability degraded after ${String(consecutiveFailures)} checks (${reason})`,
        );
      } else {
        notice(`named tunnel monitor: origin reachability restored (${reason})`);
      }
    }

    function startMonitor(publicOrigin: string): void {
      stopMonitor();
      if (stopped || input.config.kind !== 'named' || monitor?.enabled !== true) return;
      const generation = monitorGeneration;
      const intervalMs = Math.max(0, monitor.intervalMs ?? DEFAULT_NAMED_MONITOR_INTERVAL_MS);
      const timeoutMs = Math.max(1, monitor.timeoutMs ?? DEFAULT_NAMED_MONITOR_TIMEOUT_MS);
      const degradedThreshold = Math.max(1, monitor.degradedThreshold ?? NAMED_MONITOR_DEGRADED_THRESHOLD);
      monitorConsecutiveFailures = 0;
      if (monitorStatus !== 'healthy') {
        reportMonitorTransition('healthy', 'connector_recovered', 0);
      }

      const scheduleNext = (): void => {
        if (stopped || generation !== monitorGeneration) return;
        monitorTimer = setMonitorTimer(() => {
          monitorTimer = undefined;
          void runCheck();
        }, intervalMs);
      };

      const runCheck = async (): Promise<void> => {
        if (stopped || generation !== monitorGeneration) return;
        const checkAbort = new AbortController();
        monitorProbeAbort = checkAbort;
        const deadline = setMonitorTimer(() => {
          checkAbort.abort(new Error('probe_timeout'));
        }, timeoutMs);
        const checkSignal = AbortSignal.any([recoveryAbort.signal, checkAbort.signal]);
        try {
          const probed = await probeRemoteOrigin(publicOrigin, probe, checkSignal);
          if (stopped || generation !== monitorGeneration) return;
          if (probed.health.status >= OK && probed.health.status < REDIRECT_LIMIT) {
            monitorConsecutiveFailures = 0;
            reportMonitorTransition('unexpected_public_access', 'health_unauthenticated_response', 0);
            return;
          }
          const failure = remoteOriginFailure(probed);
          if (failure !== undefined) {
            monitorConsecutiveFailures += 1;
            if (monitorConsecutiveFailures >= degradedThreshold) {
              reportMonitorTransition('degraded', 'origin_probe_failed', monitorConsecutiveFailures);
            }
            return;
          }
          monitorConsecutiveFailures = 0;
          reportMonitorTransition('healthy', 'origin_probe_ok', 0);
        } catch {
          if (stopped || generation !== monitorGeneration) return;
          monitorConsecutiveFailures += 1;
          if (monitorConsecutiveFailures >= degradedThreshold) {
            const reason = checkAbort.signal.aborted ? 'probe_timeout' : 'transport_failure';
            reportMonitorTransition('degraded', reason, monitorConsecutiveFailures);
          }
        } finally {
          deadline();
          if (monitorProbeAbort === checkAbort) monitorProbeAbort = undefined;
          scheduleNext();
        }
      };

      scheduleNext();
    }

    function queueUnexpectedExit(message: string): void {
      if (stopped) return;
      stopMonitor();
      if (input.config.kind === 'quick') {
        onExit?.(message);
        return;
      }
      if (recoveryPromise !== undefined) {
        pendingExit = message;
        return;
      }
      beginRecovery(message);
    }

    const single = createSingleTunnelLauncher({ ...options, onNotice: notice, onExit: queueUnexpectedExit });
    const binary = input.config.kind === 'tailcat' ? 'tailcat' : 'cloudflared';

    async function waitForRestart(attempt: number): Promise<void> {
      if (recoveryAbort.signal.aborted) return;
      const delayMs = Math.min(restartBaseDelayMs * 2 ** (attempt - 1), NAMED_RESTART_MAX_DELAY_MS);
      const wait = (resolve: () => void): (() => void) => {
        let timer: () => void = () => {};
        const cleanup = (): void => {
          timer();
          recoveryAbort.signal.removeEventListener('abort', done);
        };
        const done = (): void => {
          cleanup();
          resolve();
        };
        timer = schedule(done, delayMs);
        recoveryAbort.signal.addEventListener('abort', done, { once: true });
        if (recoveryAbort.signal.aborted) done();
        return cleanup;
      };
      await runEffect(Effect.callback<void>((resume) => Effect.sync(wait(() => resume(Effect.void)))));
    }

    async function recover(initialMessage: string): Promise<void> {
      if (Date.now() - lastReadyAt >= restartStableMs) restartCount = 0;
      let lastFailure = initialMessage;
      while (!stopped && restartCount < NAMED_RESTART_ATTEMPTS) {
        restartCount += 1;
        notice(
          `${binary} stopped; restarting ${input.config.kind} tunnel (attempt ${String(restartCount)} of ${String(NAMED_RESTART_ATTEMPTS)})`,
        );
        await waitForRestart(restartCount);
        if (stopped) return;

        const outcome = await single(supervisedInput);
        if (stopped) {
          if (outcome.ok) {
            await outcome.stop().catch((error: unknown) => {
              notice(`Could not stop recovered tunnel: ${String(error)}`);
            });
          }
          return;
        }
        if (!outcome.ok) {
          lastFailure = outcome.message;
          continue;
        }
        activeStop = outcome.stop;
        lastReadyAt = Date.now();
        notice(`${input.config.kind} tunnel recovered at ${outcome.publicOrigin}`);
        startMonitor(outcome.publicOrigin);
        return;
      }

      if (!stopped) {
        onExit?.(
          `${initialMessage}\n${input.config.kind} tunnel recovery failed after ${String(NAMED_RESTART_ATTEMPTS)} attempts. Last failure: ${lastFailure}`,
        );
      }
    }

    function beginRecovery(message: string): void {
      stopMonitor();
      recoveryPromise = recover(message)
        .catch((error: unknown) => {
          if (!stopped) {
            const cause = error instanceof Error ? error.message : String(error);
            onExit?.(`${message}\n${input.config.kind} tunnel recovery failed: ${cause}`);
          }
        })
        .finally(() => {
          recoveryPromise = undefined;
          const queued = pendingExit;
          pendingExit = undefined;
          if (queued !== undefined && !stopped) beginRecovery(queued);
        });
    }

    const initial = await single(supervisedInput);
    if (!initial.ok) {
      stopped = true;
      stopMonitor();
      recoveryAbort.abort();
      return { ...initial, message: redactTailcat(initial.message) };
    }
    activeStop = initial.stop;
    lastReadyAt = Date.now();
    startMonitor(initial.publicOrigin);

    const stop = async (): Promise<void> => {
      if (stopPromise !== undefined) return await stopPromise;
      stopped = true;
      stopMonitor();
      recoveryAbort.abort();
      const recovering = recoveryPromise;
      stopPromise = (async () => {
        await activeStop?.().catch((error: unknown) => {
          notice(`Could not stop tunnel: ${String(error)}`);
        });
        await recovering?.catch((error: unknown) => {
          notice(`Tunnel recovery cleanup failed: ${String(error)}`);
        });
        if (fs !== undefined) {
          await fs.rm(path.join(options.stateDir, PID_FILE), { force: true });
          await fs.rm(path.join(options.stateDir, TOKEN_FILE), { force: true });
        }
      })();
      return await stopPromise;
    };

    return { ok: true, publicOrigin: initial.publicOrigin, stop };
  };
}

/** Starts one cloudflared or tailcat child; the exported launcher supervises successive children. */
function createSingleTunnelLauncher(options: TunnelProcessOptions): TunnelLauncher {
  const schedule = options.timer ?? standaloneTimer;
  const runEffect = options.runEffect ?? standaloneRunEffect;
  const { path, fs, syncFs, hostProcess, hostNetwork } = options;
  const notice = options.onNotice ?? ((): void => {});
  const spawnProcess = options.spawnProcess;
  const runCommand = options.runCommand ?? missingRunCommand;
  const probe =
    options.probe ?? ((url: string, signal: AbortSignal) => defaultProbe(url, signal, hostNetwork, options.fetch));
  const selfTestRetryMs = options.selfTestRetryMs ?? SELF_TEST_RETRY_MS;
  const startTimeoutMs = options.startTimeoutMs ?? START_TIMEOUT_MS;
  const pidPath = path.join(options.stateDir, PID_FILE);
  const runtimeTokenPath = path.join(options.stateDir, TOKEN_FILE);

  return async function launch(input: TunnelStartInput): Promise<TunnelStartResult> {
    if (input.signal?.aborted === true) {
      return { ok: false, failure: 'exited', message: 'Tunnel startup was cancelled.' };
    }
    const tailcat = input.config.kind === 'tailcat';
    const label = tailcat ? 'tailcat' : 'cloudflared';
    const binary = await resolveTunnelBinary(path, label, options, options.environment, fs);
    if (binary === undefined) {
      return { ok: false, failure: 'not_installed', message: describeTunnelFailure('not_installed', label) };
    }

    let args: string[];
    try {
      if (fs === undefined) throw new Error('Tunnel launcher requires a host filesystem capability.');
      if (tailcat) {
        if (spawnProcess === undefined) throw new Error('Tunnel launcher requires a host process spawner.');
        const keyFile = path.join(options.stateDir, 'tailcat', TAILCAT_KEY_FILE);
        await ensureTailcatKey(path, fs, binary, keyFile, spawnProcess, options.runEffect);
        args = tailcatArgs(input.port, input.allow ?? [], keyFile);
      } else {
        const config =
          options.homeDirectory === undefined ? input.config : expandTunnelPaths(input.config, options.homeDirectory);
        const tokenFile = ownsNamedTunnel(config)
          ? await writeRuntimeToken(
              path,
              fs,
              await provisionNamedTunnel(binary, config.hostname, runCommand),
              options.stateDir,
            )
          : await writeTokenFile(path, fs, config, options.stateDir);
        args = tunnelArgs(config, input.port, tokenFile);
      }
    } catch (error) {
      const cause = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        failure: 'spawn_failed',
        message: `${describeTunnelFailure('spawn_failed', label)} ${cause}`,
      };
    }
    let child: TunnelChildProcess;
    try {
      if (spawnProcess === undefined) throw new Error('Tunnel launcher requires a host process spawner.');
      // Never detached and never unref'd. A detached child becomes a process
      // group leader that survives the terminal's SIGINT, which is exactly the
      // orphaned public tunnel this must avoid. Contrast serverSpawner.ts,
      // which detaches on purpose because sessions outlive the hub.
      child = spawnProcess(binary, args, { detached: false, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      await fs?.rm(runtimeTokenPath, { force: true });
      const cause = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        failure: 'spawn_failed',
        message: `${describeTunnelFailure('spawn_failed', label)} ${cause}`,
      };
    }

    const lines: string[] = [];
    let stopped = false;
    let settle: ((result: TunnelStartResult) => void) | undefined;
    let selfTestStarted = false;
    const selfTestAbort = new AbortController();

    const killTree = (): void => {
      try {
        child.kill('SIGTERM');
      } catch (error) {
        if ((error as { code?: string }).code !== 'ESRCH') notice(`Could not stop tunnel: ${String(error)}`);
      }
    };
    const onProcessExit = (): void => {
      // sync: Node does not await filesystem cleanup in the process exit handler.
      // This is the net under process.exit(), an uncaught exception, and an
      // unhandled rejection, none of which reach the graceful close path.
      syncFs?.rmSync(runtimeTokenPath, { force: true });
      try {
        if (child.pid !== undefined) hostProcess?.kill?.(child.pid, 'SIGKILL');
      } catch (error) {
        if ((error as { code?: string }).code !== 'ESRCH') notice(`Could not kill tunnel at exit: ${String(error)}`);
      }
    };
    const disposeExit = hostProcess?.onExit?.(onProcessExit);

    const stop = async (): Promise<void> => {
      if (stopped) return;
      stopped = true;
      if (child.exitCode !== null || child.signalCode !== null) {
        disposeExit?.();
        await pidWrite;
        await fs?.rm(pidPath, { force: true });
        await fs?.rm(runtimeTokenPath, { force: true });
        return;
      }
      await runEffect(
        Effect.callback<void>((resume) => {
          const onExit = (): void => {
            cancelEscalation();
            resume(Effect.void);
          };
          const cancelEscalation = schedule(() => {
            try {
              child.kill('SIGKILL');
            } catch (error) {
              if ((error as { code?: string }).code !== 'ESRCH') notice(`Could not kill tunnel: ${String(error)}`);
            }
          }, TERMINATE_GRACE_MS);
          child.once('exit', onExit);
          killTree();
          return Effect.sync(() => {
            cancelEscalation();
            child.off('exit', onExit);
          });
        }),
      );
      disposeExit?.();
      await pidWrite;
      await fs?.rm(pidPath, { force: true });
      await fs?.rm(runtimeTokenPath, { force: true });
    };

    // Register child listeners below without yielding, so early exits cannot be missed.
    // Cleanup waits for this ordered write before removing the record.
    const pidWrite = (
      fs
        ? fs
            .mkdir(options.stateDir, { recursive: true, mode: 0o700 })
            .then(() =>
              fs.writeFile(
                pidPath,
                JSON.stringify({ pid: child.pid, ownerPid: hostProcess?.pid, startedAt: Date.now(), command: binary }),
                { mode: FILE_MODE },
              ),
            )
        : Promise.resolve()
    ).catch((error: unknown) => {
      // The reaper is a safety net; report unavailable recovery without blocking startup.
      notice(`Could not write tunnel process record: ${String(error)}`);
    });

    const configuredOrigin = input.config.kind === 'named' ? `https://${input.config.hostname}` : undefined;
    let seenUrl = configuredOrigin;
    let seenConnection = false;

    const waitToRetry = async (): Promise<void> => {
      if (selfTestRetryMs <= 0) return;
      const wait = (resolve: () => void): (() => void) => {
        let timer: () => void = () => {};
        const cleanup = (): void => {
          timer();
          selfTestAbort.signal.removeEventListener('abort', done);
        };
        const done = (): void => {
          cleanup();
          resolve();
        };
        timer = schedule(done, selfTestRetryMs);
        selfTestAbort.signal.addEventListener('abort', done, { once: true });
        return cleanup;
      };
      await runEffect(Effect.callback<void>((resume) => Effect.sync(wait(() => resume(Effect.void)))));
    };

    /** Proves end to end that pairing is reachable and that everything else is not. */
    const runSelfTest = async (origin: string): Promise<TunnelStartResult> => {
      let probed: RemoteOriginProbe | undefined;
      let cause = 'fetch failed';
      for (let attempt = 0; attempt < SELF_TEST_ATTEMPTS && !selfTestAbort.signal.aborted; attempt += 1) {
        try {
          probed = await probeRemoteOrigin(origin, probe, selfTestAbort.signal);
          if (probed.pair.status !== EDGE_TUNNEL_UNAVAILABLE && probed.health.status !== EDGE_TUNNEL_UNAVAILABLE) break;
          cause = `Cloudflare edge answered ${String(probed.health.status)} before the connector registered`;
        } catch (error) {
          cause = error instanceof Error ? error.message : String(error);
        }
        if (attempt + 1 < SELF_TEST_ATTEMPTS && !selfTestAbort.signal.aborted) await waitToRetry();
      }
      if (probed === undefined) {
        return { ok: false, failure: 'self_test_failed', message: `The tunnel did not answer: ${cause}` };
      }
      // Still 530 after every retry: Cloudflare has no connector for this hostname, so nothing was exposed. Usually a
      // named tunnel whose name or config file is missing, which makes cloudflared run its default tunnel instead.
      if (probed.health.status === EDGE_TUNNEL_UNAVAILABLE || probed.pair.status === EDGE_TUNNEL_UNAVAILABLE) {
        const message = `Cloudflare has no connector for ${origin} (530). Check the tunnel name or config file.`;
        notice(message);
        return { ok: false, failure: 'self_test_failed', message };
      }
      const message = remoteOriginFailure(probed);
      if (message !== undefined) {
        notice(message);
        return { ok: false, failure: 'self_test_failed', message };
      }
      notice(`tunnel ready at ${origin}`);
      return { ok: true, publicOrigin: origin, stop };
    };

    let stdout = '';
    const consider = (chunk: string, fromStdout: boolean): void => {
      const bounded = chunk.length > MAX_LOG_CHUNK_BYTES ? chunk.slice(-MAX_LOG_CHUNK_BYTES) : chunk;
      lines.push(bounded);
      if (lines.length > LOG_TAIL) lines.splice(0, lines.length - LOG_TAIL);
      if (settle === undefined || selfTestStarted) return;
      if (tailcat) {
        // Tailcat is reachable only with an allowlisted key, so there is no outside self-test:
        // readiness is the address on stdout, which is a secret and never an origin.
        if (!fromStdout) return;
        stdout = (stdout + chunk).slice(-MAX_TAILCAT_STDOUT_CHARS);
        const address = extractTailcatAddress(stdout);
        if (address === undefined) return;
        selfTestStarted = true;
        settle({ ok: true, publicOrigin: address, stop });
        return;
      }
      seenUrl ??= extractTunnelUrl(chunk);
      seenConnection ||= mentionsRegisteredConnection(chunk);
      if (seenUrl === undefined || !seenConnection) return;
      selfTestStarted = true;
      input.acceptOrigin?.(seenUrl);
      void runSelfTest(seenUrl).then((result) => settle?.(result));
    };

    child.stdout?.on('data', (data: Uint8Array) => consider(decoder.decode(data), true));
    child.stderr?.on('data', (data: Uint8Array) => consider(decoder.decode(data), false));

    const awaitStartup = (resolve: (result: TunnelStartResult) => void): (() => void) => {
      let deadline: () => void = () => {};
      const cleanup = (): void => {
        deadline();
        input.signal?.removeEventListener('abort', cancel);
      };
      const finish = (result: TunnelStartResult, stopProcess = !result.ok): void => {
        if (settle === undefined) return;
        settle = undefined;
        cleanup();
        selfTestAbort.abort();
        if (stopProcess) {
          void stop().then(() => resolve(result));
        } else {
          resolve(result);
        }
      };
      const cancel = (): void => {
        finish({ ok: false, failure: 'exited', message: 'Tunnel startup was cancelled.' });
      };
      settle = (result) => finish(result);
      deadline = schedule(() => {
        finish({
          ok: false,
          failure: 'timeout',
          message: `${describeTunnelFailure('timeout', label)}\n${tailOf(lines)}`,
        });
      }, startTimeoutMs);
      input.signal?.addEventListener('abort', cancel, { once: true });

      child.once('error', (error) => {
        finish({
          ok: false,
          failure: 'spawn_failed',
          message: `${describeTunnelFailure('spawn_failed', label)} ${error.message}`,
        });
      });

      child.once('exit', async (code) => {
        disposeExit?.();
        await pidWrite;
        await fs?.rm(runtimeTokenPath, { force: true }).catch((error: unknown) => {
          notice(`Tunnel token cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
        });
        const message = `${describeTunnelFailure('exited', label)} (code ${String(code)})\n${tailOf(lines)}`;
        if (settle !== undefined) {
          finish({ ok: false, failure: 'exited', message }, false);
          return;
        }
        // It came up and then died: network loss, an edge rejection, or a
        // self-update. The supervisor either replaces a named connector or tells
        // the host to fail closed rather than leave an unreachable cockpit enabled.
        if (!stopped) options.onExit?.(message);
      });

      // A named tunnel already knows its hostname, but it still waits for
      // cloudflared to register an edge connection before probing the public URL.
      if (input.signal?.aborted === true) cancel();
      return cleanup;
    };
    return await runEffect(
      Effect.callback<TunnelStartResult>((resume) =>
        Effect.sync(awaitStartup((result) => resume(Effect.succeed(result)))),
      ),
    );
  };
}
