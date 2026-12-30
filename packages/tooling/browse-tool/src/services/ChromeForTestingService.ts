/**
 * ChromeForTestingService
 *
 * DESIGN PATTERNS:
 * - Service pattern for Chrome for Testing lifecycle management
 * - Downloads and caches Chrome for Testing binary
 * - Provides executable path for extension mode
 *
 * CODING STANDARDS:
 * - Use async/await for I/O operations
 * - Proper error handling with try-catch
 * - Clear responsibility: manage Chrome for Testing lifecycle
 *
 * AVOID:
 * - Synchronous blocking operations
 * - Mixing concerns with browser launching
 */

import { Cause, Effect, Exit, Option, type Path, Semaphore, Stream } from 'effect';
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http';

import chromeForTestingConfig from '../config/chrome-for-testing.json';
import { ChromeForTestingOperationError } from '../dataTypes/ChromeForTestingOperationError.js';
import { type ExecutableCacheService, makeExecutableCache } from './ExecutableCache.js';

/** Chrome for Testing version info from API */
interface CftVersionInfo {
  version: string;
  revision: string;
  downloads: {
    chrome: Array<{
      platform: string;
      url: string;
    }>;
  };
}

/** Chrome for Testing API response */
interface CftApiResponse {
  timestamp: string;
  versions: CftVersionInfo[];
}

export const PINNED_CHROME_FOR_TESTING_VERSION = chromeForTestingConfig.version;
export const CHROME_FOR_TESTING_VERSION_ENV_VAR = 'BROWSE_TOOL_CHROME_FOR_TESTING_VERSION';
export const CHROME_FOR_TESTING_PATH_ENV_VAR = 'BROWSE_TOOL_CHROME_FOR_TESTING_PATH';
export const RECORDER_PAGE_CLEANUP_SAFE_MIN_VERSION = '147.0.7727.3';

function compareChromeVersionParts(left: string, right: string): number {
  const leftParts = left.split('.').map((part) => Number.parseInt(part, 10) || 0);
  const rightParts = right.split('.').map((part) => Number.parseInt(part, 10) || 0);
  const maxLength = Math.max(leftParts.length, rightParts.length);

  for (let index = 0; index < maxLength; index += 1) {
    const leftPart = leftParts[index] ?? 0;
    const rightPart = rightParts[index] ?? 0;
    if (leftPart !== rightPart) {
      return leftPart > rightPart ? 1 : -1;
    }
  }

  return 0;
}

export function getRequestedChromeForTestingVersion(configured?: string): string {
  const override = configured?.trim();
  return override && override.length > 0 ? override : PINNED_CHROME_FOR_TESTING_VERSION;
}

export function isRecorderPageCleanupSafeChromeVersion(version: string): boolean {
  return compareChromeVersionParts(version, RECORDER_PAGE_CLEANUP_SAFE_MIN_VERSION) >= 0;
}

export function shouldCleanupRecorderPageAfterStop(configuredVersion?: string): boolean {
  return isRecorderPageCleanupSafeChromeVersion(getRequestedChromeForTestingVersion(configuredVersion));
}

export interface ChromeForTestingOptions {
  /** A local binary to use instead of the managed download. */
  executablePath?: string;
  /** Version to download instead of the pinned one. */
  version?: string;
}

export interface ChromeForTestingHost {
  homedir(): string;
  platform(): string;
  arch(): string;
  access(path: string, mode?: 'exists' | 'executable'): Promise<void>;
  stat(path: string): Promise<{ isFile(): boolean }>;
  readFile(path: string, encoding: 'utf-8'): Promise<string>;
  writeFile(path: string, content: string, encoding: 'utf-8'): Promise<void>;
  mkdir(path: string, options?: { recursive?: boolean }): Promise<unknown>;
  rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>;
  chmod(path: string, mode: number): Promise<void>;
  rename(oldPath: string, newPath: string): Promise<void>;
  writeStream(path: string, stream: ReadableStream<Uint8Array>): Promise<void>;
  runCommand(command: string, args: readonly string[]): Promise<number | null>;
}

export interface IChromeForTestingService {
  /** Get the path to Chrome for Testing executable, downloading if necessary */
  getExecutablePath(strictVersion?: boolean): Promise<string>;
  /** Check if Chrome for Testing is installed */
  isInstalled(): Promise<boolean>;
  /** Get the installed version */
  getInstalledVersion(): Promise<string | null>;
  /** Force re-download of Chrome for Testing */
  update(): Promise<string>;
}

async function runChromeOperation<A, E>(effect: Effect.Effect<A, E>): Promise<A> {
  const exit = await Effect.runPromiseExit(effect);
  if (Exit.isSuccess(exit)) return exit.value;
  const error = Cause.squash(exit.cause);
  throw error instanceof ChromeForTestingOperationError ? error.cause : error;
}

export class ChromeForTestingService implements IChromeForTestingService {
  private static readonly API_URL =
    'https://googlechromelabs.github.io/chrome-for-testing/known-good-versions-with-downloads.json';

  /** Cache directory for Chrome for Testing */
  private readonly cacheDir: string;
  // Strict and fallback lookups share the same archive and extraction directory.
  private readonly installation = Semaphore.makeUnsafe(1);
  private updating?: Promise<string>;
  private readonly executableCache: ExecutableCacheService<CftVersionInfo, ChromeForTestingOperationError>;

  constructor(
    private readonly options: ChromeForTestingOptions = {},
    private readonly paths: Pick<Path.Path, 'join'>,
    private readonly host: ChromeForTestingHost,
  ) {
    this.cacheDir = this.paths.join(this.host.homedir(), '.cache', 'chrome-for-testing');
    this.executableCache = Effect.runSync(
      makeExecutableCache<CftVersionInfo, ChromeForTestingOperationError>({
        resolveExecutable: (key) =>
          this.installation.withPermits(1)(
            Effect.tryPromise({
              try: () => this.resolveManagedExecutablePath(key.strictVersion),
              catch: (cause) => new ChromeForTestingOperationError({ cause }),
            }),
          ),
        resolveMetadata: (requestedVersion) =>
          Effect.tryPromise({
            try: () => this.loadVersionInfo(requestedVersion),
            catch: (cause) => new ChromeForTestingOperationError({ cause }),
          }),
        validateExecutable: (executablePath) => Effect.promise(() => this.isExecutableAccessible(executablePath)),
      }),
    );
  }

  /**
   * Get the path to Chrome for Testing executable.
   * Refreshes to the pinned known-good build when the cache is stale.
   */
  async getExecutablePath(strictVersion?: boolean): Promise<string> {
    const configuredPath = this.options.executablePath?.trim() || undefined;
    if (configuredPath) {
      return this.validateConfiguredExecutablePath(configuredPath);
    }

    if (this.updating) return this.updating;
    return runChromeOperation(
      this.executableCache.getExecutable({
        cacheDir: this.cacheDir,
        platform: this.getPlatformKey(),
        version: this.getRequestedVersion(),
        strictVersion: Boolean(strictVersion),
      }),
    );
  }

  private async resolveManagedExecutablePath(strictVersion?: boolean): Promise<string> {
    const execPath = this.getExpectedExecutablePath();
    const installedVersion = await this.getInstalledVersion();

    const requestedVersion = this.getRequestedVersion();
    try {
      const pinnedVersion = await this.fetchVersionInfo(requestedVersion);
      const isCurrentInstall =
        (await this.host.access(execPath).then(
          () => true,
          () => false,
        )) && installedVersion === requestedVersion;
      if (isCurrentInstall) {
        return execPath;
      }

      return await this.download(pinnedVersion);
    } catch (error) {
      if (strictVersion && installedVersion !== requestedVersion) throw error;
      if (
        await this.host.access(execPath).then(
          () => true,
          () => false,
        )
      ) {
        return execPath;
      }

      throw error;
    }
  }

  /**
   * Check if Chrome for Testing is installed
   */
  async isInstalled(): Promise<boolean> {
    return this.host.access(this.getExpectedExecutablePath()).then(
      () => true,
      () => false,
    );
  }

  /**
   * Get the installed version from the version file
   */
  async getInstalledVersion(): Promise<string | null> {
    const versionFile = this.paths.join(this.cacheDir, 'version.txt');
    try {
      const version = await this.host.readFile(versionFile, 'utf-8');
      return version.trim();
    } catch {
      return null;
    }
  }

  /**
   * Force re-download of Chrome for Testing
   */
  update(): Promise<string> {
    return (this.updating ??= runChromeOperation(
      this.installation.withPermits(1)(
        Effect.tryPromise({
          try: () => this.refreshInstallation(),
          catch: (cause) =>
            new ChromeForTestingOperationError({ cause: cause instanceof Error ? cause : new Error(String(cause)) }),
        }),
      ),
    ).finally(() => {
      this.updating = undefined;
    }));
  }

  private async refreshInstallation(): Promise<string> {
    const requestedVersion = this.getRequestedVersion();
    await Effect.runPromise(this.executableCache.invalidateCacheDir(this.cacheDir));
    await Effect.runPromise(this.executableCache.invalidateMetadata(requestedVersion));
    const chromeDir = this.paths.join(this.cacheDir, 'chrome');
    await this.host.rm(chromeDir, { recursive: true, force: true });
    return this.download(await this.fetchVersionInfo(requestedVersion));
  }

  /**
   * Download Chrome for Testing
   */
  private async download(versionInfo: CftVersionInfo): Promise<string> {
    await this.host.mkdir(this.cacheDir, { recursive: true });
    const downloadUrl = this.getDownloadUrl(versionInfo);

    if (!downloadUrl) {
      throw new Error(`No Chrome for Testing download available for ${this.getPlatformKey()}`);
    }

    const zipPath = this.paths.join(this.cacheDir, 'chrome.zip');
    const extractDir = this.paths.join(this.cacheDir, 'chrome');

    await this.downloadFile(downloadUrl, zipPath);
    await this.extractZip(zipPath, extractDir);
    await this.host.rm(zipPath, { force: true });
    await this.host.writeFile(this.paths.join(this.cacheDir, 'version.txt'), versionInfo.version, 'utf-8');

    const execPath = this.getExpectedExecutablePath();
    if (
      !(await this.host.access(execPath).then(
        () => true,
        () => false,
      ))
    ) {
      throw new Error(`Chrome for Testing executable not found at expected path: ${execPath}`);
    }

    if (this.host.platform() !== 'win32') {
      await this.host.chmod(execPath, 0o755);
    }

    return execPath;
  }

  /**
   * Fetch version info from Chrome for Testing API
   */
  private async fetchVersionInfo(requestedVersion: string): Promise<CftVersionInfo> {
    return runChromeOperation(this.executableCache.getMetadata(requestedVersion));
  }

  private async loadVersionInfo(requestedVersion: string): Promise<CftVersionInfo> {
    const response = await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* HttpClient.HttpClient;
        const res = yield* client.execute(HttpClientRequest.get(ChromeForTestingService.API_URL));
        return Option.getOrUndefined(HttpClientResponse.toWeb(res));
      }).pipe(Effect.provide(FetchHttpClient.layer), Effect.provideService(HttpClient.TracerPropagationEnabled, false)),
    );
    if (!response || !response.ok) {
      throw new Error(`Failed to fetch Chrome for Testing info: ${response?.statusText ?? 'Unknown error'}`);
    }
    const data = (await response.json()) as CftApiResponse;
    const versionInfo = data.versions.find((entry) => entry.version === requestedVersion);
    if (!versionInfo) {
      throw new Error(`Chrome for Testing version ${requestedVersion} not found in feed`);
    }
    return versionInfo;
  }

  private async isExecutableAccessible(execPath: string): Promise<boolean> {
    try {
      await this.host.access(execPath, this.host.platform() !== 'win32' ? 'executable' : 'exists');
      return true;
    } catch {
      return false;
    }
  }

  private getRequestedVersion(): string {
    return getRequestedChromeForTestingVersion(this.options.version);
  }

  private async validateConfiguredExecutablePath(execPath: string): Promise<string> {
    try {
      const stats = await this.host.stat(execPath);
      if (!stats.isFile()) {
        throw new Error('configured path is not a file');
      }

      if (this.host.platform() !== 'win32') {
        await this.host.access(execPath, 'executable');
      }

      return execPath;
    } catch (error) {
      throw new Error(
        `Chrome for Testing executable configured by ${CHROME_FOR_TESTING_PATH_ENV_VAR} was not found or is not executable: ${execPath}`,
        { cause: error },
      );
    }
  }

  /**
   * Get the download URL for current platform
   */
  private getDownloadUrl(versionInfo: CftVersionInfo): string | undefined {
    const platformKey = this.getPlatformKey();
    const download = versionInfo.downloads.chrome.find((d) => d.platform === platformKey);
    return download?.url;
  }

  /**
   * Get platform key for Chrome for Testing API
   */
  private getPlatformKey(): string {
    const os = this.host.platform();
    const architecture = this.host.arch();

    if (os === 'darwin') {
      return architecture === 'arm64' ? 'mac-arm64' : 'mac-x64';
    }
    if (os === 'linux') {
      return 'linux64';
    }
    if (os === 'win32') {
      return architecture === 'x64' ? 'win64' : 'win32';
    }
    throw new Error(`Unsupported platform: ${os}`);
  }

  /**
   * Get the expected executable path based on platform
   */
  private getExpectedExecutablePath(): string {
    const os = this.host.platform();
    const chromeDir = this.paths.join(this.cacheDir, 'chrome');

    if (os === 'darwin') {
      const archSuffix = this.host.arch() === 'arm64' ? 'arm64' : 'x64';
      return this.paths.join(
        chromeDir,
        `chrome-mac-${archSuffix}`,
        'Google Chrome for Testing.app',
        'Contents',
        'MacOS',
        'Google Chrome for Testing',
      );
    }
    if (os === 'linux') {
      return this.paths.join(chromeDir, 'chrome-linux64', 'chrome');
    }
    if (os === 'win32') {
      const archSuffix = this.host.arch() === 'x64' ? '64' : '32';
      return this.paths.join(chromeDir, `chrome-win${archSuffix}`, 'chrome.exe');
    }
    throw new Error(`Unsupported platform: ${os}`);
  }

  /**
   * Download a file from URL to local path
   */
  private async downloadFile(url: string, destPath: string): Promise<void> {
    const tempPath = `${destPath}.tmp`;
    const stream = await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* HttpClient.HttpClient;
        const response = yield* client.execute(HttpClientRequest.get(url));
        if (response.status < 200 || response.status >= 300) {
          throw new Error(`Failed to download: HTTP ${response.status}`);
        }
        return yield* Stream.toReadableStreamEffect(response.stream);
      }).pipe(Effect.provide(FetchHttpClient.layer), Effect.provideService(HttpClient.TracerPropagationEnabled, false)),
    );
    await this.host.writeStream(tempPath, stream);
    await this.host.rename(tempPath, destPath);
  }

  /**
   * Extract a zip file to destination directory
   */
  private async extractZip(zipPath: string, destDir: string): Promise<void> {
    const os = this.host.platform();
    if (os !== 'win32') await this.host.mkdir(destDir, { recursive: true });

    const [command, args] =
      os === 'win32'
        ? [
            'powershell',
            ['-NoProfile', '-Command', `Expand-Archive -Path "${zipPath}" -DestinationPath "${destDir}" -Force`],
          ]
        : ['unzip', ['-o', '-q', zipPath, '-d', destDir]];

    let code: number | null;
    try {
      code = await this.host.runCommand(command, args);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`Failed to spawn extraction process: ${message}`);
    }

    if (code !== 0) {
      throw new Error(`Failed to extract zip (exit code: ${code})`);
    }
  }
}
