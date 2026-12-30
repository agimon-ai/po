/**
 * Cross-Process OAuth Callback Rendezvous
 *
 * DESIGN PATTERNS:
 * - The process holding the loopback socket brokers redirects for its peers, which
 *   is what lets every process in a workspace advertise the same redirect URI
 * - A file, not an RPC: results survive the broker exiting, and no route is added to
 *   a port any web page can reach
 * - `host.json` states "I hold the socket right now", never merely "I am alive"
 *
 * CODING STANDARDS:
 * - Publish every file by atomic rename, so a reader never observes a partial write
 * - Owner-only permissions on the directory and every file inside it
 * - Treat a reservation whose owner died as absent, without waiting for its mtime
 *
 * AVOID:
 * - Writing authorization codes anywhere but an owner-only file
 * - Echoing an authorization server's error text back without clamping it
 * - Deriving staleness from the caller-configurable flow timeout
 */

import { type ProxyHostService, requireProxyHost } from '../host';

const PRIVATE_FILE_MODE = 0o600;
const PRIVATE_DIRECTORY_MODE = 0o700;
const HOST_FILE = 'host.json';
const RESERVED_SUFFIX = '.reserved';
const RESULT_SUFFIX = '.result';

/**
 * How long a reservation may go without a heartbeat before peers ignore it.
 *
 * Generous on purpose. The primary liveness signal is the owner's pid, which detects
 * a crash immediately; this only has to catch a pid that was recycled, so it can sit
 * far above any plausible event-loop stall without pinning a port for long. It is
 * deliberately a constant rather than a function of the flow timeout, which callers
 * can set to any value they like.
 */
export const RESERVATION_STALE_MS = 60_000;

/** Longest authorization-server error string echoed into a brokered result. */
const MAX_ERROR_LENGTH = 200;

/** Result the broker banked for a peer's flow. */
export type BrokeredResult =
  | { status: 'ok'; code: string; iss?: string }
  | { status: 'denied'; error: string }
  | { status: 'malformed' };

/** Written by whichever process currently holds the loopback socket. */
export interface HostRecord {
  pid: number;
  startedAt: string;
}

interface ReservationRecord {
  pid: number;
}

/** Whether a process is still running. `EPERM` means it exists under another user. */
function isPidAliveWithHost(pid: number, host: ProxyHostService | undefined): boolean {
  try {
    requireProxyHost(host).process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: string }).code === 'EPERM';
  }
}

/**
 * Strip anything an authorization server should never have sent.
 *
 * OAuth error codes are a narrow printable set; clamping keeps control characters and
 * unbounded text out of a file another process will read back and raise as an error.
 */
function sanitizeError(value: string): string {
  // Keep printable ASCII and drop the rest, rather than enumerating what to remove.
  return value.replace(/[^\x20-\x7E]/g, '').slice(0, MAX_ERROR_LENGTH);
}

/** Default root for the per-port rendezvous directories. */
export function getDefaultRendezvousRoot(host?: ProxyHostService): string {
  const resolvedHost = requireProxyHost(host);
  return resolvedHost.path.join(resolvedHost.homeDirectory(), '.mcp-proxy', 'callbacks');
}

export interface CallbackRendezvousOptions {
  /** Overrides the rendezvous root, for tests. */
  root?: string;
  /** Overrides process liveness detection, for tests. */
  isPidAlive?: (pid: number) => boolean;
  /** Injected filesystem/path host service. */
  host?: ProxyHostService;
}

/**
 * Shared state that lets processes contending for one callback port cooperate.
 *
 * Everything is scoped to a port rather than a workspace: the port is what is actually
 * contended, and it is the one value a host and its guests are guaranteed to agree on.
 */
export class CallbackRendezvous {
  private readonly root: string;
  private readonly isPidAlive: (pid: number) => boolean;
  private readonly host?: ProxyHostService;

  constructor(options: CallbackRendezvousOptions = {}) {
    this.host = options.host;
    this.root = options.root ?? getDefaultRendezvousRoot(options.host);
    this.isPidAlive = options.isPidAlive ?? ((pid) => isPidAliveWithHost(pid, this.host));
  }

  private directoryFor(port: number): string {
    return requireProxyHost(this.host).path.join(this.root, String(port));
  }

  /**
   * Opaque filename for a CSRF state.
   *
   * Hashed rather than used directly so the state never appears in a directory listing
   * another process on the machine could read.
   */
  private static async keyFor(state: string): Promise<string> {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(state));
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
  }

  private async ensureDirectory(port: number): Promise<string> {
    const directory = this.directoryFor(port);
    await requireProxyHost(this.host).fs.mkdir(directory, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });
    return directory;
  }

  /**
   * Publish a file by atomic rename.
   *
   * A reader that lists the directory sees either nothing or the complete file, never
   * the half-written one a plain write would expose.
   */
  private async publish(directory: string, name: string, contents: unknown): Promise<void> {
    const suffix = Array.from(crypto.getRandomValues(new Uint8Array(6)), (byte) =>
      byte.toString(16).padStart(2, '0'),
    ).join('');
    const host = requireProxyHost(this.host);
    const temporary = host.path.join(directory, `.${name}.${suffix}`);
    await host.fs.writeFile(temporary, JSON.stringify(contents), { encoding: 'utf-8', mode: PRIVATE_FILE_MODE });
    try {
      await host.fs.rename(temporary, host.path.join(directory, name));
    } catch (error) {
      await host.fs.rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  private async readJson<T>(path: string): Promise<T | undefined> {
    try {
      return JSON.parse(await requireProxyHost(this.host).fs.readFile(path, 'utf-8')) as T;
    } catch {
      // Missing, half-removed or corrupt all mean "nothing usable here", which every
      // caller handles by falling back rather than failing.
      return undefined;
    }
  }

  /** Record that this process now holds the socket on `port`. */
  async claimHost(port: number): Promise<void> {
    const directory = await this.ensureDirectory(port);
    const record: HostRecord = { pid: requireProxyHost(this.host).process.pid, startedAt: new Date().toISOString() };
    await this.publish(directory, HOST_FILE, record);
  }

  /**
   * Withdraw this process's claim on `port`.
   *
   * Called wherever the socket is closed, including the idle release between flows:
   * a record left behind while the port is free would point a peer at whatever bound
   * the port next.
   */
  async releaseHost(port: number): Promise<void> {
    const host = requireProxyHost(this.host);
    await host.fs.rm(host.path.join(this.directoryFor(port), HOST_FILE), { force: true }).catch(() => undefined);
  }

  /**
   * The live broker holding `port`, if there is one.
   *
   * Only meaningful to a caller that has just failed to bind: it proves the port is
   * held, and this proves the holder is a broker rather than an unrelated process.
   */
  async readHost(port: number): Promise<HostRecord | undefined> {
    const host = requireProxyHost(this.host);
    const record = await this.readJson<HostRecord>(host.path.join(this.directoryFor(port), HOST_FILE));
    if (!record || typeof record.pid !== 'number') return undefined;
    return this.isPidAlive(record.pid) ? record : undefined;
  }

  /** Announce that this process is waiting for `state`'s redirect on `port`. */
  async reserve(port: number, state: string): Promise<void> {
    const directory = await this.ensureDirectory(port);
    const record: ReservationRecord = { pid: requireProxyHost(this.host).process.pid };
    await this.publish(directory, `${await CallbackRendezvous.keyFor(state)}${RESERVED_SUFFIX}`, record);
  }

  /** Keep a reservation from ageing out while its flow is still open. */
  async heartbeat(port: number, state: string): Promise<void> {
    const host = requireProxyHost(this.host);
    const path = host.path.join(this.directoryFor(port), `${await CallbackRendezvous.keyFor(state)}${RESERVED_SUFFIX}`);
    const now = new Date();
    await host.fs.utimes(path, now, now).catch(() => undefined);
  }

  /** Drop a reservation and anything banked against it. */
  async release(port: number, state: string): Promise<void> {
    const key = await CallbackRendezvous.keyFor(state);
    const directory = this.directoryFor(port);
    await Promise.all([
      requireProxyHost(this.host)
        .fs.rm(requireProxyHost(this.host).path.join(directory, `${key}${RESERVED_SUFFIX}`), { force: true })
        .catch(() => undefined),
      requireProxyHost(this.host)
        .fs.rm(requireProxyHost(this.host).path.join(directory, `${key}${RESULT_SUFFIX}`), { force: true })
        .catch(() => undefined),
    ]);
  }

  /** Whether a peer is genuinely waiting for this state's redirect. */
  async hasReservation(port: number, state: string): Promise<boolean> {
    const path = requireProxyHost(this.host).path.join(
      this.directoryFor(port),
      `${await CallbackRendezvous.keyFor(state)}${RESERVED_SUFFIX}`,
    );
    return this.isReservationLive(path);
  }

  /** Whether any peer is waiting, which is what keeps a broker's port bound. */
  async hasLiveReservations(port: number): Promise<boolean> {
    const directory = this.directoryFor(port);
    let entries: string[];
    try {
      entries = await requireProxyHost(this.host).fs.readdir(directory);
    } catch {
      return false;
    }
    for (const entry of entries) {
      if (!entry.endsWith(RESERVED_SUFFIX)) continue;
      if (await this.isReservationLive(requireProxyHost(this.host).path.join(directory, entry))) return true;
    }
    return false;
  }

  /**
   * Whether a reservation file still represents a waiting peer.
   *
   * A dead owner is decisive on its own; the mtime check only catches a pid that was
   * recycled onto an unrelated process.
   */
  private async isReservationLive(path: string): Promise<boolean> {
    const record = await this.readJson<ReservationRecord>(path);
    if (!record || typeof record.pid !== 'number') return false;
    if (!this.isPidAlive(record.pid)) return false;
    try {
      const stats = await requireProxyHost(this.host).fs.stat(path);
      return Date.now() - stats.mtimeMs < RESERVATION_STALE_MS;
    } catch {
      return false;
    }
  }

  /** Bank a redirect this process received on behalf of the peer waiting for it. */
  async bank(port: number, state: string, result: BrokeredResult): Promise<void> {
    const directory = await this.ensureDirectory(port);
    const stored: BrokeredResult =
      result.status === 'denied' ? { status: 'denied', error: sanitizeError(result.error) } : result;
    await this.publish(directory, `${await CallbackRendezvous.keyFor(state)}${RESULT_SUFFIX}`, stored);
  }

  /**
   * Take the result banked for this state, if one has landed.
   *
   * Removed only after it parses, so a read that fails part way leaves the result in
   * place for the next attempt rather than destroying an authorization code.
   */
  async takeResult(port: number, state: string): Promise<BrokeredResult | undefined> {
    const host = requireProxyHost(this.host);
    const path = host.path.join(this.directoryFor(port), `${await CallbackRendezvous.keyFor(state)}${RESULT_SUFFIX}`);
    const result = await this.readJson<BrokeredResult>(path);
    if (!result || typeof result.status !== 'string') return undefined;
    await host.fs.rm(path, { force: true }).catch(() => undefined);
    return result;
  }

  /**
   * Remove reservations and results left behind by processes that are gone.
   *
   * A backstop only: every flow cleans up after itself on completion, timeout and
   * cancellation. This exists for the flows that ended with the process dying.
   */
  async collectGarbage(port: number): Promise<void> {
    const directory = this.directoryFor(port);
    let entries: string[];
    try {
      entries = await requireProxyHost(this.host).fs.readdir(directory);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.endsWith(RESERVED_SUFFIX)) {
        const host = requireProxyHost(this.host);
        if (!(await this.isReservationLive(host.path.join(directory, entry)))) {
          await host.fs.rm(host.path.join(directory, entry), { force: true }).catch(() => undefined);
          const key = entry.slice(0, -RESERVED_SUFFIX.length);
          await host.fs.rm(host.path.join(directory, `${key}${RESULT_SUFFIX}`), { force: true }).catch(() => undefined);
        }
        continue;
      }
      if (!entry.endsWith(RESULT_SUFFIX)) continue;
      // A result whose reservation is gone has nobody left to collect it.
      const key = entry.slice(0, -RESULT_SUFFIX.length);
      const host = requireProxyHost(this.host);
      if (!(await this.isReservationLive(host.path.join(directory, `${key}${RESERVED_SUFFIX}`)))) {
        await host.fs.rm(host.path.join(directory, entry), { force: true }).catch(() => undefined);
      }
    }
  }
}
