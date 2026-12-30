import type { ArtifactWorkflowVisibility } from '@agimon-ai/po-artifact';
import { ArtifactAccessError, openArtifact } from '@agimon-ai/po-artifact/artifactFiles';
import { BACKGROUND_CONTEXT, getOrThrow, type FileSystem, type PoGuardedFiles } from '@agimon-ai/po-core/platform';
import { Cause, Effect, type Path } from 'effect';
import { FetchHttpClient } from 'effect/http';

import { VideoEditorError } from '../../dataTypes/VideoEditorError';
import type { VideoAssetKind } from '../../types/videoEditor';
import type { AssetSourceLocation, NodeFileGuard, NoFollowStat, StudioLauncher, StudioProcess } from './type';

type GuardedReadHandle = Awaited<ReturnType<NonNullable<PoGuardedFiles['openContainedRead']>>>;

/** Every opt-out HyperFrames 0.9.74 documents. Complete suppression is not verified. */
export const STUDIO_TELEMETRY_ENV = {
  HYPERFRAMES_NO_TELEMETRY: '1',
  HF_CLI_TELEMETRY_DISABLED: '1',
  DO_NOT_TRACK: '1',
} as const;

/** Only runtime/tool variables Studio needs. Never forward ambient credentials or secrets. */
const ALLOWED_ENV_KEYS = [
  'PATH',
  'HOME',
  'TMPDIR',
  'TEMP',
  'TMP',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'USER',
  'LOGNAME',
  'XDG_CACHE_HOME',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_RUNTIME_DIR',
  'CHROME_PATH',
  'CHROMIUM_PATH',
  'PUPPETEER_EXECUTABLE_PATH',
  'PLAYWRIGHT_BROWSERS_PATH',
  'FFMPEG_PATH',
  'FFPROBE_PATH',
  'SYSTEMROOT',
  'COMSPEC',
  'LOCALAPPDATA',
  'APPDATA',
  'USERPROFILE',
] as const;

function inside(path: Path.Path, root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel !== '' && !rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel);
}

function hyperframesCli(path: Path.Path, moduleLoader: StudioModuleLoader): string {
  const pkgPath = moduleLoader.resolve('hyperframes/package.json', new URL(import.meta.url));
  return path.join(path.dirname(pkgPath), 'bin', 'hyperframes.mjs');
}

export function buildStudioEnvironment(options: {
  environment?: Readonly<Record<string, string | undefined>>;
  homeDirectory?: string;
}): Record<string, string> {
  const env: Record<string, string> = {};
  const source = options.environment ?? {};
  for (const key of ALLOWED_ENV_KEYS) {
    const value = source[key];
    if (typeof value === 'string' && value.length > 0) env[key] = value;
  }
  if (env.HOME === undefined && options.homeDirectory && options.homeDirectory.length > 0) {
    env.HOME = options.homeDirectory;
  }
  return {
    ...env,
    ...STUDIO_TELEMETRY_ENV,
    ELECTRON_RUN_AS_NODE: '1',
  };
}

/**
 * Host-capability adapter for po-video-editor: spawning HyperFrames Studio, allocating
 * a loopback port, resolving the pinned CLI binary, and guarded filesystem checks via DI.
 */
export interface StudioHostProcess {
  readonly platform: string;
  readonly execPath?: string;
}

export interface StudioHostNetwork {
  allocateLoopbackPort?(): Promise<number>;
}

export interface StudioHostTerminal {
  emitWarning?(message: string, code?: string): void;
}

export interface StudioModuleLoader {
  resolve(specifier: string, parent: URL): string;
}

export interface StudioSpawnedProcess {
  readonly exitCode: number | null;
  readonly signalCode: string | null;
  readonly stdout: { on(event: 'data', listener: (chunk: Uint8Array) => void): unknown } | null;
  readonly stderr: { on(event: 'data', listener: (chunk: Uint8Array) => void): unknown } | null;
  kill(signal?: StudioProcess['signalCode'] extends infer S ? Exclude<S, null> : never): boolean;
  once(event: 'error', listener: (error: Error) => void): unknown;
  once(event: 'exit', listener: (code: number | null, signal: string | null) => void): unknown;
}

export interface StudioHostRuntime {
  spawnExtendedProcess?(
    executable: string,
    argv: readonly string[],
    options: {
      readonly cwd?: string;
      readonly env: Readonly<Record<string, string | undefined>>;
      readonly stdio?: readonly ['ignore', 'pipe', 'pipe'];
    },
  ): StudioSpawnedProcess;
}

export function createStudioProcessLauncher(options: {
  path: Path.Path;
  hostProcess: StudioHostProcess;
  hostNetwork: StudioHostNetwork;
  hostRuntime?: StudioHostRuntime;
  moduleLoader?: StudioModuleLoader;
  environment?: Readonly<Record<string, string | undefined>>;
  homeDirectory?: string;
  fetch?: typeof fetch;
}): StudioLauncher {
  const { path, hostProcess, hostNetwork, hostRuntime, moduleLoader } = options;
  const childEnv = buildStudioEnvironment(options);
  return {
    spawn(dir: string, port: number): StudioProcess {
      const execPath = hostProcess.execPath;
      if (!execPath) {
        throw new Error('Host process executable path is unavailable.');
      }
      if (!hostRuntime?.spawnExtendedProcess) {
        throw new Error('Host subprocess launcher is unavailable.');
      }
      if (!moduleLoader) {
        throw new Error('Host module loader is unavailable.');
      }
      const child = hostRuntime.spawnExtendedProcess(
        execPath,
        [
          hyperframesCli(path, moduleLoader),
          'preview',
          dir,
          `--port=${port}`,
          '--no-open',
          '--foreground',
          '--force-new',
        ],
        {
          cwd: dir,
          env: childEnv,
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      return {
        get exitCode() {
          return child.exitCode;
        },
        get signalCode() {
          return child.signalCode as StudioProcess['signalCode'];
        },
        onOutput(listener) {
          const stdoutDecoder = new TextDecoder('utf-8');
          const stderrDecoder = new TextDecoder('utf-8');
          child.stdout?.on('data', (chunk: Uint8Array) => listener(stdoutDecoder.decode(chunk, { stream: true })));
          child.stderr?.on('data', (chunk: Uint8Array) => listener(stderrDecoder.decode(chunk, { stream: true })));
        },
        onError(listener) {
          child.once('error', listener);
        },
        onExit(listener) {
          child.once('exit', (code, signal) => listener(code, signal as StudioProcess['signalCode']));
        },
        kill(signal = 'SIGTERM') {
          if (child.exitCode === null && child.signalCode === null) child.kill(signal);
        },
      };
    },
    async freePort() {
      if (!hostNetwork.allocateLoopbackPort) {
        throw new Error('Host loopback port allocator is unavailable.');
      }
      const port = await hostNetwork.allocateLoopbackPort();
      if (port <= 0) throw new Error('No free loopback port.');
      return port;
    },
    fetch: options.fetch ?? ((input, init) => FetchHttpClient.Fetch.defaultValue()(input, init)),
  };
}

async function inspectNoFollow(fs: FileSystem, filePath: string): Promise<NoFollowStat> {
  const result = await fs.fileInfo(filePath, BACKGROUND_CONTEXT);
  if (result.ok) {
    const info = result.value;
    return {
      exists: true,
      isSymlink: info.kind === 'symlink',
      isFile: info.kind === 'file',
      isDirectory: info.kind === 'directory',
      size: info.size,
    };
  }
  if (result.error.code === 'not_found') {
    return { exists: false, isSymlink: false, isFile: false, isDirectory: false, size: 0 };
  }
  if (result.error.code === 'invalid') {
    return { exists: true, isSymlink: false, isFile: false, isDirectory: false, size: 0 };
  }
  throw result.error;
}

export const MAX_ASSET_BYTES = 128 * 1024 * 1024;
const MAX_SOURCE_HTML_BYTES = 5_000_000;
const DEFAULT_MAX_LIST_ENTRIES = 200;
const MAX_CONFLICT_SUFFIX = 50;
const SAFE_FILENAME = /^[^\\/\0\r\n]+$/u;
const MEDIA_EXTENSIONS: Readonly<Record<string, VideoAssetKind>> = {
  '.png': 'image',
  '.jpg': 'image',
  '.jpeg': 'image',
  '.webp': 'image',
  '.gif': 'image',
  '.mp4': 'video',
  '.webm': 'video',
  '.mov': 'video',
  '.mp3': 'audio',
  '.wav': 'audio',
  '.m4a': 'audio',
  '.ogg': 'audio',
};

function codeOf(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error ? String(error.code) : undefined;
}

function extnameOf(path: Path.Path, fileName: string): string {
  return path.extname(fileName).toLowerCase();
}

export function mediaKindForExtension(path: Path.Path, fileName: string): VideoAssetKind | undefined {
  return MEDIA_EXTENSIONS[extnameOf(path, fileName)];
}

function assertValidTargetName(path: Path.Path, targetName: string): { ext: string; kind: VideoAssetKind } {
  if (
    targetName.length === 0 ||
    targetName.length > 200 ||
    targetName.startsWith('.') ||
    targetName === '..' ||
    !SAFE_FILENAME.test(targetName)
  ) {
    throw new VideoEditorError({ status: 400, message: 'targetName must be a single valid file name.' });
  }
  const ext = extnameOf(path, targetName);
  const kind = MEDIA_EXTENSIONS[ext];
  if (kind === undefined) {
    throw new VideoEditorError({
      status: 415,
      message:
        'Unsupported media type. Only PNG, JPEG, WebP, GIF, MP4, WebM, MOV, MP3, WAV, M4A, and OGG files are allowed.',
      code: 'unsupported_media',
    });
  }
  return { ext, kind };
}

function matchesMagicBytes(ext: string, buf: Uint8Array): boolean {
  const len = buf.byteLength;
  switch (ext) {
    case '.png':
      return (
        len >= 8 &&
        buf[0] === 0x89 &&
        buf[1] === 0x50 &&
        buf[2] === 0x4e &&
        buf[3] === 0x47 &&
        buf[4] === 0x0d &&
        buf[5] === 0x0a &&
        buf[6] === 0x1a &&
        buf[7] === 0x0a
      );
    case '.jpg':
    case '.jpeg':
      return len >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
    case '.webp':
      return (
        len >= 12 &&
        buf[0] === 0x52 &&
        buf[1] === 0x49 &&
        buf[2] === 0x46 &&
        buf[3] === 0x46 &&
        buf[8] === 0x57 &&
        buf[9] === 0x45 &&
        buf[10] === 0x42 &&
        buf[11] === 0x50
      );
    case '.gif':
      return (
        len >= 6 &&
        buf[0] === 0x47 &&
        buf[1] === 0x49 &&
        buf[2] === 0x46 &&
        buf[3] === 0x38 &&
        (buf[4] === 0x37 || buf[4] === 0x39) &&
        buf[5] === 0x61
      );
    case '.mp4':
    case '.m4a':
      return len >= 8 && buf[4] === 0x66 && buf[5] === 0x74 && buf[6] === 0x79 && buf[7] === 0x70;
    case '.mov': {
      if (len < 8) return false;
      const box = String.fromCharCode(buf[4]!, buf[5]!, buf[6]!, buf[7]!);
      return (
        box === 'ftyp' ||
        box === 'moov' ||
        box === 'mdat' ||
        box === 'wide' ||
        box === 'free' ||
        box === 'skip' ||
        box === 'pnot'
      );
    }
    case '.webm':
      return len >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3;
    case '.mp3':
      return (
        (len >= 3 && buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) ||
        (len >= 2 &&
          buf[0] === 0xff &&
          (buf[1]! & 0xe0) === 0xe0 &&
          (buf[1]! & 0x18) !== 0x08 &&
          (buf[1]! & 0x06) !== 0x00)
      );
    case '.wav':
      return (
        len >= 12 &&
        buf[0] === 0x52 &&
        buf[1] === 0x49 &&
        buf[2] === 0x46 &&
        buf[3] === 0x46 &&
        buf[8] === 0x57 &&
        buf[9] === 0x41 &&
        buf[10] === 0x56 &&
        buf[11] === 0x45
      );
    case '.ogg':
      return len >= 4 && buf[0] === 0x4f && buf[1] === 0x67 && buf[2] === 0x67 && buf[3] === 0x53;
    default:
      return false;
  }
}

function splitRelativeSegments(rel: string): string[] {
  const parts = rel.split('/');
  if (parts.length === 0 || parts.some((part) => part === '' || part === '.' || part === '..' || part.includes('\0'))) {
    throw new VideoEditorError({ status: 400, message: 'Path must be a clean relative path.' });
  }
  return parts;
}

function candidateConflictName(path: Path.Path, targetName: string, index: number): string {
  const ext = path.extname(targetName);
  const stem = targetName.slice(0, targetName.length - ext.length);
  return `${stem}-${index}${ext}`;
}

async function openContainedWorkspaceRead(
  guardedFiles: PoGuardedFiles | undefined,
  root: string,
  segments: readonly string[],
  platform: string,
): Promise<GuardedReadHandle> {
  if (platform !== 'darwin' && platform !== 'linux') {
    throw new VideoEditorError({
      status: 403,
      message: 'Secure file access requires macOS or Linux.',
      code: 'not_available',
    });
  }
  if (!guardedFiles?.openContainedRead) {
    throw new VideoEditorError({
      status: 403,
      message: 'Secure file access is unavailable on this host.',
      code: 'not_available',
    });
  }
  try {
    return await guardedFiles.openContainedRead(root, segments);
  } catch (error) {
    const code = codeOf(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new VideoEditorError({ status: 404, message: 'File not found.', code: 'not_found' });
    }
    if (code === 'ELOOP' || code === 'EACCES' || code === 'EPERM' || code === 'ENOTSUP') {
      throw new VideoEditorError({
        status: 403,
        message: error instanceof Error ? error.message : 'Refusing to follow a symlink or restricted file.',
        code: 'not_available',
      });
    }
    throw error;
  }
}

async function openSourceHandle(
  path: Path.Path,
  fs: FileSystem,
  guardedFiles: PoGuardedFiles | undefined,
  source: AssetSourceLocation,
  platform: string,
  hostTerminal?: StudioHostTerminal,
): Promise<{ handle: GuardedReadHandle; size: number }> {
  if (source.scope === 'artifact') {
    try {
      const opened = await openArtifact(path, source.root, source.relative, source.workflowVisible, fs);
      return { handle: opened.handle, size: opened.stat.size };
    } catch (error) {
      if (!(error instanceof ArtifactAccessError)) throw error;
      if (error.status === 404) throw new VideoEditorError({ status: 404, message: error.message, code: 'not_found' });
      if (error.status === 400) throw new VideoEditorError({ status: 400, message: error.message });
      throw new VideoEditorError({ status: 403, message: error.message, code: 'not_available' });
    }
  }
  const segments = splitRelativeSegments(source.relative);
  const handle = await openContainedWorkspaceRead(guardedFiles, source.root, segments, platform);
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      throw new VideoEditorError({ status: 400, message: 'Source must be a regular file.' });
    }
    return { handle, size: info.size };
  } catch (error) {
    await cleanUpAsset(handle.close(), 'close source handle', hostTerminal);
    throw error;
  }
}

async function cleanUpAsset(work: Promise<void>, action: string, hostTerminal?: StudioHostTerminal): Promise<void> {
  try {
    await work;
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return;
    hostTerminal?.emitWarning?.(
      `Video editor asset cleanup could not ${action} (${codeOf(error) ?? 'unknown error'}).`,
      'PO_VIDEO_ASSET_CLEANUP',
    );
  }
}

async function readAndValidateHeader(
  handle: GuardedReadHandle,
  ext: string,
  declaredSize: number,
  maxBytes: number,
): Promise<{ header: Uint8Array; bytesRead: number }> {
  if (declaredSize > maxBytes) {
    throw new VideoEditorError({
      status: 413,
      message: 'File exceeds the 128 MiB asset limit.',
      code: 'asset_too_large',
    });
  }
  const buf = new Uint8Array(64);
  const { bytesRead } = await handle.read(buf, 0, buf.byteLength, 0);
  const header = buf.subarray(0, bytesRead);
  if (bytesRead === 0 || !matchesMagicBytes(ext, header)) {
    throw new VideoEditorError({
      status: 415,
      message: 'File content does not match an allowed image, video, or audio format.',
      code: 'unsupported_media',
    });
  }
  return { header, bytesRead };
}

const listDirMedia = Effect.fnUntraced(function* (
  path: Path.Path,
  fs: FileSystem,
  root: string,
  dir: string,
  subdir: 'assets' | 'renders',
  maxEntries: number,
  hostTerminal?: StudioHostTerminal,
) {
  const targetDir = path.join(dir, subdir);
  const stat = yield* Effect.tryPromise({
    try: () => inspectNoFollow(fs, targetDir),
    catch: (error) => new Cause.UnknownError(error),
  });
  if (!stat.exists) return { assets: [], renders: [], truncated: false };
  if (stat.isSymlink || !stat.isDirectory) return { assets: [], renders: [], truncated: false };
  const canonical = yield* Effect.tryPromise({
    try: async () => getOrThrow(await fs.canonicalPath(targetDir, BACKGROUND_CONTEXT)),
    catch: (error) => new Cause.UnknownError(error),
  });
  if (!inside(path, root, canonical)) return { assets: [], renders: [], truncated: false };
  const listed = yield* Effect.tryPromise({
    try: () => fs.listDir(canonical, BACKGROUND_CONTEXT),
    catch: (error) => new Cause.UnknownError(error),
  });
  if (!listed.ok) {
    hostTerminal?.emitWarning?.(
      `Video editor skipped unreadable media directory (${listed.error.code}).`,
      'PO_VIDEO_ASSET_LIST',
    );
    return { assets: [], renders: [], truncated: false };
  }
  const entries: { name: string; size: number; mtimeMs: number; updatedAt: string; kind?: VideoAssetKind }[] = [];
  for (const info of listed.value) {
    if (info.name.startsWith('.')) continue;
    if (info.kind !== 'file') continue;
    let kind: VideoAssetKind | undefined;
    if (subdir === 'assets') {
      kind = mediaKindForExtension(path, info.name);
      if (kind === undefined) continue;
    } else if (extnameOf(path, info.name) !== '.mp4') {
      continue;
    }
    entries.push({
      name: info.name,
      size: info.size,
      mtimeMs: info.mtimeMs,
      updatedAt: new Date(info.mtimeMs).toISOString(),
      ...(kind ? { kind } : {}),
    });
  }
  entries.sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name));
  const truncated = entries.length > maxEntries;
  const sliced = entries.slice(0, maxEntries);
  if (subdir === 'assets') {
    return {
      assets: sliced.map((entry) => ({
        name: entry.name,
        kind: entry.kind!,
        size: entry.size,
        updatedAt: entry.updatedAt,
      })),
      renders: [],
      truncated,
    };
  }
  return {
    assets: [],
    renders: sliced.map((entry) => ({
      name: entry.name,
      size: entry.size,
      updatedAt: entry.updatedAt,
    })),
    truncated,
  };
});

export function createNodeFileGuard(options: {
  path: Path.Path;
  fs: FileSystem;
  platform: string;
  guardedFiles?: PoGuardedFiles;
  hostTerminal?: StudioHostTerminal;
  maxAssetBytes?: number;
}): NodeFileGuard {
  const { path, fs, platform, guardedFiles, hostTerminal } = options;
  const maxAssetBytes = options.maxAssetBytes ?? MAX_ASSET_BYTES;
  return {
    inspectNoFollow: (filePath: string) => inspectNoFollow(fs, filePath),
    async ensureSafeSubdir(root: string, parentDir: string, subdirName: string): Promise<string> {
      const targetDir = path.join(parentDir, subdirName);
      const stat = await inspectNoFollow(fs, targetDir);
      if (stat.exists) {
        if (stat.isSymlink || !stat.isDirectory) {
          throw new VideoEditorError({
            status: 400,
            message: `${subdirName} must be a regular directory inside the workspace.`,
          });
        }
      } else {
        getOrThrow(await fs.createDir(targetDir, { recursive: false }, BACKGROUND_CONTEXT));
      }
      const canonical = getOrThrow(await fs.canonicalPath(targetDir, BACKGROUND_CONTEXT));
      if (!inside(path, root, canonical)) {
        throw new VideoEditorError({ status: 400, message: `${subdirName} must stay inside the session workspace.` });
      }
      return canonical;
    },
    async writeFileNoFollow(filePath: string, data: Uint8Array | string): Promise<void> {
      const stat = await inspectNoFollow(fs, filePath);
      if (stat.exists && (stat.isSymlink || !stat.isFile)) {
        throw new VideoEditorError({ status: 400, message: 'Refusing to write to a symlink or non-file target.' });
      }
      if (!guardedFiles?.writeNoFollow) {
        throw new VideoEditorError({
          status: 403,
          message: 'Secure file writes are unavailable on this host.',
          code: 'not_available',
        });
      }
      try {
        await guardedFiles.writeNoFollow(filePath, data);
      } catch (error) {
        if (codeOf(error) === 'ELOOP') {
          throw new VideoEditorError({ status: 400, message: 'Refusing to follow a symlink on write.' });
        }
        throw error;
      }
    },
    async inspectArtifact(
      root: string,
      relativePath: string,
      workflowVisible?: ArtifactWorkflowVisibility,
    ): Promise<{ size: number }> {
      try {
        const file = await openArtifact(path, root, relativePath, workflowVisible, fs);
        await file.handle.close();
        return { size: file.stat.size };
      } catch (error) {
        if (!(error instanceof ArtifactAccessError)) throw error;
        if (error.status === 404)
          throw new VideoEditorError({ status: 404, message: error.message, code: 'not_found' });
        if (error.status === 400) throw new VideoEditorError({ status: 400, message: error.message });
        throw new VideoEditorError({ status: 403, message: error.message, code: 'not_available' });
      }
    },
    listProjectMedia({ root, dir, compositionFile, maxEntries = DEFAULT_MAX_LIST_ENTRIES }) {
      return Effect.gen(function* () {
        if (!guardedFiles?.hashHandle) {
          return yield* Effect.fail(
            new VideoEditorError({
              status: 403,
              message: 'Secure file hashing is unavailable on this host.',
              code: 'not_available',
            }),
          );
        }
        const relDir = path.relative(root, dir);
        const dirSegments = relDir === '' ? [] : relDir.split(path.sep).filter(Boolean);
        const sourceSha256 = yield* Effect.acquireUseRelease(
          Effect.tryPromise({
            try: () => openContainedWorkspaceRead(guardedFiles, root, [...dirSegments, compositionFile], platform),
            catch: (error) => new Cause.UnknownError(error),
          }),
          (handle) =>
            Effect.gen(function* () {
              const info = yield* Effect.tryPromise({
                try: () => handle.stat(),
                catch: (error) => new Cause.UnknownError(error),
              });
              if (!info.isFile() || info.size > MAX_SOURCE_HTML_BYTES)
                return yield* Effect.fail(
                  new VideoEditorError({ status: 422, message: 'Composition file is invalid or too large.' }),
                );
              const hashed = yield* Effect.tryPromise({
                try: async (signal) => {
                  try {
                    return await guardedFiles.hashHandle!(handle, MAX_SOURCE_HTML_BYTES, signal);
                  } catch (error) {
                    if (codeOf(error) === 'EFBIG') {
                      throw new VideoEditorError({ status: 422, message: 'Composition file is invalid or too large.' });
                    }
                    throw error;
                  }
                },
                catch: (error) => (error instanceof VideoEditorError ? error : new Cause.UnknownError(error)),
              });
              return hashed.sha256;
            }),
          (handle) => Effect.promise(() => handle.close()),
        );
        // Two directories, at most four concurrent metadata reads per directory.
        const [assetsList, rendersList] = yield* Effect.all(
          [
            listDirMedia(path, fs, root, dir, 'assets', maxEntries, hostTerminal),
            listDirMedia(path, fs, root, dir, 'renders', maxEntries, hostTerminal),
          ],
          { concurrency: 2 },
        );
        return {
          sourceSha256,
          assets: assetsList.assets,
          assetsTruncated: assetsList.truncated,
          renders: rendersList.renders,
          rendersTruncated: rendersList.truncated,
        };
      }).pipe(
        Effect.mapError((error) =>
          Cause.isUnknownError(error) && error.cause instanceof VideoEditorError ? error.cause : error,
        ),
      );
    },
    async validateMediaSource(source: AssetSourceLocation): Promise<{ kind: VideoAssetKind; size: number }> {
      if (platform !== 'darwin' && platform !== 'linux') {
        throw new VideoEditorError({
          status: 403,
          message: 'Secure asset import requires macOS or Linux.',
          code: 'not_available',
        });
      }
      const sourceExt = extnameOf(path, path.basename(source.relative));
      const kind = MEDIA_EXTENSIONS[sourceExt];
      if (kind === undefined) {
        throw new VideoEditorError({
          status: 415,
          message:
            'Unsupported media type. Only PNG, JPEG, WebP, GIF, MP4, WebM, MOV, MP3, WAV, M4A, and OGG files are allowed.',
          code: 'unsupported_media',
        });
      }
      const { handle, size } = await openSourceHandle(path, fs, guardedFiles, source, platform, hostTerminal);
      try {
        await readAndValidateHeader(handle, sourceExt, size, maxAssetBytes);
        return { kind, size };
      } finally {
        await handle.close();
      }
    },
    async importAssetFile({ source, destRoot, destParentSegments, targetName, signal }) {
      if (platform !== 'darwin' && platform !== 'linux') {
        throw new VideoEditorError({
          status: 403,
          message: 'Secure asset import requires macOS or Linux.',
          code: 'not_available',
        });
      }
      if (!guardedFiles?.copyExclusiveStream) {
        throw new VideoEditorError({
          status: 403,
          message: 'Secure asset import is unavailable on this host.',
          code: 'not_available',
        });
      }
      signal?.throwIfAborted();
      const sourceExt = extnameOf(path, path.basename(source.relative));
      const sourceKind = MEDIA_EXTENSIONS[sourceExt];
      if (sourceKind === undefined) {
        throw new VideoEditorError({
          status: 415,
          message:
            'Unsupported media type. Only PNG, JPEG, WebP, GIF, MP4, WebM, MOV, MP3, WAV, M4A, and OGG files are allowed.',
          code: 'unsupported_media',
        });
      }
      const target = assertValidTargetName(path, targetName);
      if (target.kind !== sourceKind) {
        throw new VideoEditorError({
          status: 415,
          message: `Target file extension ${target.ext} does not match the source ${sourceKind} format.`,
          code: 'unsupported_media',
        });
      }

      const { handle: sourceHandle, size: declaredSize } = await openSourceHandle(
        path,
        fs,
        guardedFiles,
        source,
        platform,
        hostTerminal,
      );
      try {
        const { header } = await readAndValidateHeader(sourceHandle, sourceExt, declaredSize, maxAssetBytes);
        signal?.throwIfAborted();
        const result = await guardedFiles.copyExclusiveStream({
          sourceHandle,
          header,
          destRoot,
          destParentSegments,
          subdir: 'assets',
          targetName,
          maxBytes: maxAssetBytes,
          maxConflictSuffix: MAX_CONFLICT_SUFFIX,
          candidateName: (index) => candidateConflictName(path, targetName, index),
          signal,
          onCleanupWarning: (action, code) => {
            hostTerminal?.emitWarning?.(
              `Video editor asset cleanup could not ${action} (${code ?? 'unknown error'}).`,
              'PO_VIDEO_ASSET_CLEANUP',
            );
          },
        });
        if (result.status === 'conflict') {
          throw new VideoEditorError({
            status: 409,
            message: `assets/${targetName} already exists with different content.`,
            code: 'asset_conflict',
            suggestedName: result.suggestedName,
          });
        }
        return { status: result.status, kind: sourceKind, size: result.size };
      } catch (error) {
        if (error instanceof VideoEditorError) throw error;
        const code = codeOf(error);
        if (code === 'EFBIG') {
          throw new VideoEditorError({
            status: 413,
            message: 'File exceeds the 128 MiB asset limit.',
            code: 'asset_too_large',
          });
        }
        if (
          code === 'ENOTSUP' ||
          code === 'ELOOP' ||
          code === 'EACCES' ||
          code === 'EPERM' ||
          code === 'ENOTDIR' ||
          code === 'EISDIR'
        ) {
          throw new VideoEditorError({
            status: 403,
            message: error instanceof Error ? error.message : 'Destination folder is not a plain directory.',
            code: 'not_available',
            cause: error,
          });
        }
        throw error;
      } finally {
        await sourceHandle.close();
      }
    },
  };
}
