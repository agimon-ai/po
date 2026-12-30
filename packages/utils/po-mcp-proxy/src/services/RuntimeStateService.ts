/**
 * RuntimeStateService
 *
 * Persists runtime metadata for HTTP mcp-proxy instances so external commands
 * (for example `mcp-proxy stop`) can discover and target the correct server.
 */

import { type ProxyFileSystem, type ProxyHostService, requireProxyHost } from '../host';
import type { RuntimeStateManager, RuntimeStateRecord } from '../types';
import type { LoggerLike } from './logger';

const RUNTIME_DIR_NAME = 'runtimes';
const RUNTIME_FILE_SUFFIX = '.runtime.json';

/**
 * Create a directory and force owner-only permissions on it.
 *
 * `mkdir`'s `mode` applies only to directories it actually creates, so an upgrade
 * from a version that made this directory world-readable would silently keep those
 * permissions — the exact case the hardening exists for.
 * @param dir - Directory to create and restrict
 */
async function mkdirOwnerOnly(fs: ProxyFileSystem, dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await fs.chmod(dir, 0o700);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isRuntimeStateRecord(value: unknown): value is RuntimeStateRecord {
  if (!isObject(value)) {
    return false;
  }

  return (
    typeof value.serverId === 'string' &&
    typeof value.host === 'string' &&
    typeof value.port === 'number' &&
    value.transport === 'http' &&
    typeof value.shutdownToken === 'string' &&
    typeof value.startedAt === 'string' &&
    typeof value.pid === 'number' &&
    (value.configPath === undefined || typeof value.configPath === 'string') &&
    (value.runtimeLifecycle === undefined ||
      value.runtimeLifecycle === 'manual' ||
      value.runtimeLifecycle === 'stdio-http-managed')
  );
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isProcessAlive(pid: number, host: ProxyHostService | undefined): boolean {
  try {
    requireProxyHost(host).process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Runtime state persistence implementation.
 */
export class RuntimeStateService implements RuntimeStateManager {
  private runtimeDir: string;
  private logger: LoggerLike;
  private readonly host?: ProxyHostService;

  constructor(runtimeDir?: string, logger: LoggerLike = console, host?: ProxyHostService) {
    this.host = host;
    this.runtimeDir = runtimeDir ?? RuntimeStateService.getDefaultRuntimeDir(host);
    this.logger = logger;
  }

  /**
   * Resolve default runtime directory under the user's home cache path.
   * @returns Absolute runtime directory path
   */
  static getDefaultRuntimeDir(host?: ProxyHostService): string {
    const resolvedHost = requireProxyHost(host);
    return resolvedHost.path.join(resolvedHost.homeDirectory(), '.mcp-proxy', RUNTIME_DIR_NAME);
  }

  /**
   * Build runtime state file path for a given server ID.
   * @param serverId - Target mcp-proxy server identifier
   * @returns Absolute runtime file path
   */
  private getRecordPath(serverId: string): string {
    return requireProxyHost(this.host).path.join(this.runtimeDir, `${serverId}${RUNTIME_FILE_SUFFIX}`);
  }

  /**
   * Persist a runtime state record.
   * @param record - Runtime metadata to persist
   * @returns Promise that resolves when write completes
   */
  async write(record: RuntimeStateRecord): Promise<void> {
    // The record carries `shutdownToken`, so both the directory and the file are
    // owner-only; a world-readable record would let any local user stop the runtime.
    const host = requireProxyHost(this.host);
    await mkdirOwnerOnly(host.fs, this.runtimeDir);
    const filePath = this.getRecordPath(record.serverId);
    await host.fs.writeFile(filePath, JSON.stringify(record, null, 2), { encoding: 'utf-8', mode: 0o600 });
  }

  /**
   * Read a runtime state record by server ID.
   * @param serverId - Target mcp-proxy server identifier
   * @returns Matching runtime record, or null when no record exists
   */
  async read(serverId: string): Promise<RuntimeStateRecord | null> {
    const filePath = this.getRecordPath(serverId);

    try {
      const content = await requireProxyHost(this.host).fs.readFile(filePath, 'utf-8');
      const parsed = JSON.parse(content) as unknown;
      return isRuntimeStateRecord(parsed) ? parsed : null;
    } catch (error) {
      if (isObject(error) && 'code' in error && error.code === 'ENOENT') {
        return null;
      }

      throw new Error(
        `Failed to read runtime state for server '${serverId}' from '${filePath}': ${toErrorMessage(error)}`,
      );
    }
  }

  /**
   * List all persisted runtime records.
   * @returns Array of runtime records
   */
  async list(): Promise<RuntimeStateRecord[]> {
    try {
      const host = requireProxyHost(this.host);
      const entries = await host.fs.readdir(this.runtimeDir, { withFileTypes: true });
      const files = entries.filter((entry) => entry.isFile() && entry.name.endsWith(RUNTIME_FILE_SUFFIX));

      const records = await Promise.all(
        files.map(async (file): Promise<RuntimeStateRecord | null> => {
          try {
            const content = await host.fs.readFile(host.path.join(this.runtimeDir, file.name), 'utf-8');
            const parsed = JSON.parse(content) as unknown;
            return isRuntimeStateRecord(parsed) ? parsed : null;
          } catch (error) {
            this.logger.debug(`Skipping unreadable runtime state file ${file.name}`, error);
            return null;
          }
        }),
      );

      return records.filter((record): record is RuntimeStateRecord => record !== null);
    } catch (error) {
      if (isObject(error) && 'code' in error && error.code === 'ENOENT') {
        return [];
      }

      throw new Error(`Failed to list runtime states from '${this.runtimeDir}': ${toErrorMessage(error)}`);
    }
  }

  /**
   * List runtime records whose server ID is not present in the supplied active set.
   * Used to find runtime files that are no longer backed by a live process-registry
   * entry (orphans or stale leftovers).
   * @param activeServerIds - Server IDs currently tracked as live
   * @returns Runtime records not in the active set
   */
  async listOrphans(activeServerIds: Set<string>): Promise<RuntimeStateRecord[]> {
    const records = await this.list();
    return records.filter((record) => !activeServerIds.has(record.serverId));
  }

  /**
   * Remove runtime records whose owning process is no longer alive.
   * @returns Removed runtime records
   */
  async pruneStale(): Promise<RuntimeStateRecord[]> {
    const records = await this.list();
    const staleRecords = records.filter((record) => !isProcessAlive(record.pid, this.host));

    await Promise.all(staleRecords.map(async (record) => this.remove(record.serverId)));

    return staleRecords;
  }

  /**
   * Remove a runtime state record by server ID.
   * @param serverId - Target mcp-proxy server identifier
   * @returns Promise that resolves when delete completes
   */
  async remove(serverId: string): Promise<void> {
    await requireProxyHost(this.host).fs.rm(this.getRecordPath(serverId), { force: true });
  }
}
