import { withAbortSignal, type Context } from '@agimon-ai/po-contract/context';
import type { FileError, FileInfo, FileSystem, Result } from '@agimon-ai/po-contract/env';

import type {
  StandardBufferEncoding,
  StandardDirent,
  StandardFileSystem,
  StandardFileSystemOptions,
  StandardFsConstants,
  StandardPathLike,
  StandardReaddirOptions,
  StandardReadFileOptions,
  StandardStats,
  StandardWriteFileOptions,
} from './type';

export const STANDARD_FS_CONSTANTS: StandardFsConstants = Object.freeze({
  F_OK: 0,
  R_OK: 4,
  W_OK: 2,
  X_OK: 1,
  COPYFILE_EXCL: 1,
  COPYFILE_FICLONE: 2,
  COPYFILE_FICLONE_FORCE: 4,
});

const NODE_ERROR_CODES: Readonly<Record<string, string>> = {
  aborted: 'ABORT_ERR',
  not_found: 'ENOENT',
  permission_denied: 'EACCES',
  already_exists: 'EEXIST',
  not_directory: 'ENOTDIR',
  is_directory: 'EISDIR',
  not_empty: 'ENOTEMPTY',
  loop: 'ELOOP',
  invalid: 'EINVAL',
  not_supported: 'ENOTSUP',
};

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder('utf-8', { ignoreBOM: true });

export function makeCodedError(
  code: string,
  message: string,
  extra?: { syscall?: string; path?: string; dest?: string },
): Error & { code: string; syscall?: string; path?: string; dest?: string } {
  const error = new Error(message) as Error & { code: string; syscall?: string; path?: string; dest?: string };
  error.code = code;
  if (extra?.syscall !== undefined) error.syscall = extra.syscall;
  if (extra?.path !== undefined) error.path = extra.path;
  if (extra?.dest !== undefined) error.dest = extra.dest;
  return error;
}

export function makeTypeError(code: string, message: string): TypeError & { code: string } {
  return Object.assign(new TypeError(message), { code });
}

export function toStandardFsError(
  error: FileError,
  syscall: string,
  fallbackPath?: string,
  dest?: string,
): Error & { code: string; syscall?: string; path?: string; dest?: string } {
  const code =
    error.nativeCode && error.nativeCode !== 'ERR_FS_EISDIR'
      ? error.nativeCode
      : (NODE_ERROR_CODES[error.code] ?? 'EIO');
  return makeCodedError(code, error.message, {
    syscall: error.syscall ?? syscall,
    path: error.path ?? fallbackPath,
    dest: error.dest ?? dest,
  });
}

function defaultResolvePosix(cwd: string, target: string): string {
  const raw = target.startsWith('/') ? target : `${cwd.replace(/\/+$/u, '')}/${target}`;
  const parts: string[] = [];
  for (const segment of raw.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      parts.pop();
    } else {
      parts.push(segment);
    }
  }
  return `/${parts.join('/')}`;
}

export function normalizeStandardPath(
  input: unknown,
  cwd: string,
  resolvePath: (base: string, target: string) => string = defaultResolvePosix,
): string {
  let raw: string;
  if (typeof input === 'string') {
    raw = input;
  } else if (input instanceof URL) {
    if (input.protocol !== 'file:') {
      throw makeTypeError('ERR_INVALID_URL_SCHEME', 'The URL must be of scheme file');
    }
    if (input.hostname !== '' && input.hostname !== 'localhost') {
      throw makeTypeError('ERR_INVALID_FILE_URL_HOST', 'File URL host must be "localhost" or empty');
    }
    raw = decodeURIComponent(input.pathname);
    if (/%2f|%5c/iu.test(input.pathname)) {
      throw makeTypeError('ERR_INVALID_FILE_URL_PATH', 'File URL path must not include encoded path separators');
    }
  } else if (input instanceof Uint8Array) {
    raw = TEXT_DECODER.decode(input);
  } else {
    throw makeTypeError(
      'ERR_INVALID_ARG_TYPE',
      'The "path" argument must be of type string or an instance of Buffer or URL.',
    );
  }
  if (raw.includes('\0')) {
    throw makeTypeError(
      'ERR_INVALID_ARG_VALUE',
      'The argument "path" must be a string, Uint8Array, or URL without null bytes.',
    );
  }
  if (raw === '') {
    throw makeCodedError('ENOENT', 'ENOENT: no such file or directory', { path: '' });
  }
  return resolvePath(cwd, raw);
}

export function normalizeStandardEncoding(encoding: unknown, allowBuffer?: false): StandardBufferEncoding | undefined;
export function normalizeStandardEncoding(
  encoding: unknown,
  allowBuffer: boolean,
): StandardBufferEncoding | 'buffer' | undefined;
export function normalizeStandardEncoding(
  encoding: unknown,
  allowBuffer = false,
): StandardBufferEncoding | 'buffer' | undefined {
  if (encoding === undefined || encoding === null) return undefined;
  if (typeof encoding !== 'string') {
    throw makeTypeError(
      'ERR_INVALID_ARG_VALUE',
      `Unknown encoding: ${typeof encoding === 'string' ? encoding : typeof encoding}`,
    );
  }
  const lowered = encoding.toLowerCase();
  if (allowBuffer && lowered === 'buffer') return 'buffer';
  switch (lowered) {
    case 'utf8':
    case 'utf-8':
      return 'utf8';
    case 'latin1':
    case 'binary':
      return 'latin1';
    case 'ascii':
      return 'ascii';
    case 'base64':
      return 'base64';
    case 'base64url':
      return 'base64url';
    case 'hex':
      return 'hex';
    case 'utf16le':
    case 'ucs2':
    case 'ucs-2':
      return 'utf16le';
    default:
      throw makeTypeError('ERR_INVALID_ARG_VALUE', `Unknown encoding: ${encoding}`);
  }
}

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function bytesToBase64(bytes: Uint8Array, urlSafe: boolean): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const has1 = i + 1 < bytes.length;
    const has2 = i + 2 < bytes.length;
    const b1 = has1 ? bytes[i + 1]! : 0;
    const b2 = has2 ? bytes[i + 2]! : 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    out += BASE64_ALPHABET[(triple >> 18) & 0x3f];
    out += BASE64_ALPHABET[(triple >> 12) & 0x3f];
    out += has1 ? BASE64_ALPHABET[(triple >> 6) & 0x3f] : '=';
    out += has2 ? BASE64_ALPHABET[triple & 0x3f] : '=';
  }
  if (!urlSafe) return out;
  return out.replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '');
}

function base64ToBytes(text: string): Uint8Array {
  const normalized = text
    .replace(/-/gu, '+')
    .replace(/_/gu, '/')
    .replace(/[^A-Za-z0-9+/=]/gu, '');
  const padding = normalized.indexOf('=');
  const clean = padding < 0 ? normalized : normalized.slice(0, padding);
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let pos = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const c0 = BASE64_ALPHABET.indexOf(clean[i] ?? 'A');
    const c1 = BASE64_ALPHABET.indexOf(clean[i + 1] ?? 'A');
    const c2 = i + 2 < clean.length ? BASE64_ALPHABET.indexOf(clean[i + 2]!) : -1;
    const c3 = i + 3 < clean.length ? BASE64_ALPHABET.indexOf(clean[i + 3]!) : -1;
    const triple = (c0 << 18) | (c1 << 12) | ((c2 >= 0 ? c2 : 0) << 6) | (c3 >= 0 ? c3 : 0);
    if (pos < out.length) out[pos++] = (triple >> 16) & 0xff;
    if (c2 >= 0 && pos < out.length) out[pos++] = (triple >> 8) & 0xff;
    if (c3 >= 0 && pos < out.length) out[pos++] = triple & 0xff;
  }
  return out.subarray(0, pos);
}

export function decodeStandardBytes(bytes: Uint8Array, encoding: StandardBufferEncoding): string {
  switch (encoding) {
    case 'utf8':
    case 'utf-8':
      return TEXT_DECODER.decode(bytes);
    case 'latin1':
    case 'binary': {
      let out = '';
      for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]!);
      return out;
    }
    case 'ascii': {
      let out = '';
      for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]! & 0x7f);
      return out;
    }
    case 'hex': {
      let out = '';
      for (let i = 0; i < bytes.length; i++) out += bytes[i]!.toString(16).padStart(2, '0');
      return out;
    }
    case 'base64':
      return bytesToBase64(bytes, false);
    case 'base64url':
      return bytesToBase64(bytes, true);
    case 'utf16le':
    case 'ucs2':
    case 'ucs-2': {
      const pairCount = Math.floor(bytes.length / 2);
      let out = '';
      for (let i = 0; i < pairCount; i++) {
        out += String.fromCharCode(bytes[i * 2]! | (bytes[i * 2 + 1]! << 8));
      }
      return out;
    }
  }
}

export function encodeStandardString(text: string, encoding: StandardBufferEncoding): Uint8Array {
  switch (encoding) {
    case 'utf8':
    case 'utf-8':
      return TEXT_ENCODER.encode(text);
    case 'latin1':
    case 'binary': {
      const out = new Uint8Array(text.length);
      for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff;
      return out;
    }
    case 'ascii': {
      const out = new Uint8Array(text.length);
      for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff;
      return out;
    }
    case 'hex': {
      const pairs = Math.floor(text.length / 2);
      const out = new Uint8Array(pairs);
      let written = 0;
      for (let i = 0; i < pairs; i++) {
        const hi = Number.parseInt(text[i * 2]!, 16);
        const lo = Number.parseInt(text[i * 2 + 1]!, 16);
        if (Number.isNaN(hi) || Number.isNaN(lo)) break;
        out[written++] = (hi << 4) | lo;
      }
      return out.subarray(0, written);
    }
    case 'base64':
    case 'base64url':
      return base64ToBytes(text);
    case 'utf16le':
    case 'ucs2':
    case 'ucs-2': {
      const out = new Uint8Array(text.length * 2);
      for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        out[i * 2] = code & 0xff;
        out[i * 2 + 1] = (code >> 8) & 0xff;
      }
      return out;
    }
  }
}

/** Read the Date internal slot across realms without invoking script-defined getters. */
export function normalizeFileTime(value: unknown, name: 'atime' | 'mtime'): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value < 0 ? Date.now() / 1000 : value;
  if (typeof value === 'string' && Number.isFinite(Number(value))) return Number(value);
  if (typeof value === 'object' && value !== null) {
    try {
      const ms = Date.prototype.getTime.call(value);
      if (Number.isFinite(ms)) return ms / 1000;
    } catch {
      // Not a Date, even if its prototype or toStringTag suggests otherwise.
    }
  }
  throw makeTypeError('ERR_INVALID_ARG_TYPE', `The "${name}" argument must be a Date or a time in seconds.`);
}

export function toStandardStats(info: Pick<FileInfo, 'kind' | 'size' | 'mtimeMs' | 'atimeMs'>): StandardStats {
  return {
    size: info.size,
    ...(info.atimeMs === undefined ? {} : { atimeMs: info.atimeMs, atime: new Date(info.atimeMs) }),
    mtimeMs: info.mtimeMs,
    mtime: new Date(info.mtimeMs),
    isFile: () => info.kind === 'file',
    isDirectory: () => info.kind === 'directory',
    isSymbolicLink: () => info.kind === 'symlink',
    isBlockDevice: () => false,
    isCharacterDevice: () => false,
    isFIFO: () => false,
    isSocket: () => false,
  };
}

export function toStandardDirent(info: Pick<FileInfo, 'name' | 'kind'>, parentPath: string): StandardDirent {
  return {
    name: info.name,
    parentPath,
    path: parentPath,
    isFile: () => info.kind === 'file',
    isDirectory: () => info.kind === 'directory',
    isSymbolicLink: () => info.kind === 'symlink',
    isBlockDevice: () => false,
    isCharacterDevice: () => false,
    isFIFO: () => false,
    isSocket: () => false,
  };
}

function combineContext(base: Context, signal: AbortSignal | undefined): Context {
  const active = base.abortSignal?.aborted ? base.abortSignal : signal;
  if (active?.aborted) {
    throw Object.assign(new Error('The operation was aborted', { cause: active.reason }), {
      name: 'AbortError',
      code: 'ABORT_ERR',
    });
  }
  if (!signal) return base;
  if (!base.abortSignal) return withAbortSignal(signal, base);
  if (typeof AbortSignal.any === 'function') {
    return withAbortSignal(AbortSignal.any([base.abortSignal, signal]), base);
  }
  return base;
}

function unwrapResult<T>(result: Result<T, FileError>, syscall: string, path?: string, dest?: string): T {
  if (result.ok) return result.value;
  throw toStandardFsError(result.error, syscall, path, dest);
}

function parseModeOption(mode: unknown): number | undefined {
  if (mode === undefined) return undefined;
  if (typeof mode === 'number' && Number.isInteger(mode) && mode >= 0) return mode;
  if (typeof mode === 'string' && /^[0-7]+$/u.test(mode)) return Number.parseInt(mode, 8);
  throw makeTypeError('ERR_INVALID_ARG_VALUE', 'The "mode" option must be a valid integer or octal string.');
}

const WINDOWS_UNC_EXT_ROOT_RE = /^[\\/]{2}\?[\\/]UNC[\\/][^\\/]+[\\/][^\\/]+[\\/]?/iu;
const WINDOWS_EXT_DRIVE_ROOT_RE = /^[\\/]{2}\?[\\/][A-Za-z]:[\\/]/u;
const WINDOWS_DRIVE_ROOT_RE = /^[A-Za-z]:[\\/]/u;
const WINDOWS_UNC_ROOT_RE = /^[\\/]{2}[^\\/]+[\\/][^\\/]+[\\/]?/u;

function windowsRootOf(target: string): string | undefined {
  const uncExt = WINDOWS_UNC_EXT_ROOT_RE.exec(target);
  if (uncExt) return uncExt[0];
  const extDrive = WINDOWS_EXT_DRIVE_ROOT_RE.exec(target);
  if (extDrive) return extDrive[0];
  const drive = WINDOWS_DRIVE_ROOT_RE.exec(target);
  if (drive) return drive[0];
  const unc = WINDOWS_UNC_ROOT_RE.exec(target);
  if (unc) return unc[0];
  return undefined;
}

function stripTrailingSeparators(target: string, root: string, isWindows: boolean): string {
  if (target === root) return root;
  const rest = target.slice(root.length).replace(isWindows ? /[\\/]+$/u : /\/+$/u, '');
  return rest === '' ? root : `${root}${rest}`;
}

function parentPathOf(target: string): string {
  const winRoot = windowsRootOf(target);
  if (winRoot !== undefined) {
    const rest = target.slice(winRoot.length).replace(/[\\/]+$/u, '');
    if (rest === '') return winRoot;
    const idx = Math.max(rest.lastIndexOf('\\'), rest.lastIndexOf('/'));
    if (idx < 0) return winRoot;
    return `${winRoot}${rest.slice(0, idx)}`;
  }
  const trimmed = target.replace(/\/+$/u, '');
  const idx = trimmed.lastIndexOf('/');
  if (idx <= 0) return '/';
  return trimmed.slice(0, idx);
}

export function createStandardFileSystem(
  fs: FileSystem,
  context: Context,
  options?: StandardFileSystemOptions,
): StandardFileSystem {
  const cwd = options?.cwd ?? fs.cwd;
  const resolvePath = options?.resolvePath ?? defaultResolvePosix;
  const resolve = (input: StandardPathLike) => normalizeStandardPath(input, cwd, resolvePath);

  const readFile = async (
    path: StandardPathLike,
    opts?: StandardBufferEncoding | StandardReadFileOptions | null,
  ): Promise<string | Uint8Array> => {
    const resolved = resolve(path);
    const encoding =
      typeof opts === 'string'
        ? normalizeStandardEncoding(opts)
        : opts && typeof opts === 'object'
          ? normalizeStandardEncoding(opts.encoding)
          : undefined;
    const flag = opts && typeof opts === 'object' ? opts.flag : undefined;
    if (flag !== undefined && flag !== 'r') {
      throw makeCodedError('ENOTSUP', `Unsupported readFile flag "${flag}"`, { syscall: 'open', path: resolved });
    }
    const callContext = combineContext(context, opts && typeof opts === 'object' ? opts.signal : undefined);
    const bytes = unwrapResult(await fs.readBinaryFile(resolved, callContext), 'open', resolved);
    return encoding ? decodeStandardBytes(bytes, encoding) : bytes;
  };

  const writeOrAppend = async (
    kind: 'writeFile' | 'appendFile',
    path: StandardPathLike,
    data: string | ArrayBufferView,
    opts?: StandardBufferEncoding | StandardWriteFileOptions | null,
  ): Promise<void> => {
    const resolved = resolve(path);
    const encoding =
      typeof opts === 'string'
        ? (normalizeStandardEncoding(opts) ?? 'utf8')
        : opts && typeof opts === 'object'
          ? (normalizeStandardEncoding(opts.encoding) ?? 'utf8')
          : 'utf8';
    const flag =
      opts && typeof opts === 'object' && opts.flag !== undefined ? opts.flag : kind === 'appendFile' ? 'a' : 'w';
    if (opts && typeof opts === 'object' && opts.flush !== undefined) {
      if (typeof opts.flush !== 'boolean') throw makeTypeError('ERR_INVALID_ARG_TYPE', 'flush must be a boolean.');
      if (opts.flush)
        throw makeCodedError('ENOTSUP', 'The filesystem cannot guarantee flush.', { syscall: 'write', path: resolved });
    }
    const mode = opts && typeof opts === 'object' ? parseModeOption(opts.mode) : undefined;
    const callContext = combineContext(context, opts && typeof opts === 'object' ? opts.signal : undefined);

    let bytes: Uint8Array;
    if (typeof data === 'string') {
      bytes = encodeStandardString(data, encoding as StandardBufferEncoding);
    } else if (data instanceof Uint8Array) {
      bytes = data;
    } else if (ArrayBuffer.isView(data)) {
      bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    } else {
      throw makeTypeError('ERR_INVALID_ARG_TYPE', `The "data" argument must be a string or ArrayBufferView.`);
    }

    if (fs.writeFileWithOptions) {
      unwrapResult(
        await fs.writeFileWithOptions(resolved, bytes, { flag, mode, createParentDirs: false }, callContext),
        'open',
        resolved,
      );
      return;
    }
    if (mode !== undefined || (kind === 'writeFile' && flag !== 'w') || (kind === 'appendFile' && flag !== 'a')) {
      throw makeCodedError(
        'ENOTSUP',
        `Unsupported ${kind} options (flag="${flag}", mode=${typeof mode === 'number' ? mode : typeof mode})`,
        {
          syscall: 'open',
          path: resolved,
        },
      );
    }
    unwrapResult(await fs[kind](resolved, bytes, callContext), 'open', resolved);
  };

  const readdir = async (
    path: StandardPathLike,
    opts?: StandardBufferEncoding | 'buffer' | StandardReaddirOptions | null,
  ): Promise<string[] | StandardDirent[]> => {
    const resolved = resolve(path);
    const withFileTypes = Boolean(opts && typeof opts === 'object' && opts.withFileTypes);
    const recursive = Boolean(opts && typeof opts === 'object' && opts.recursive);
    const encoding =
      typeof opts === 'string'
        ? normalizeStandardEncoding(opts, true)
        : opts && typeof opts === 'object'
          ? normalizeStandardEncoding(opts.encoding, true)
          : undefined;
    if (encoding === 'buffer') {
      throw makeCodedError('ENOTSUP', 'readdir with encoding "buffer" is not supported', {
        syscall: 'scandir',
        path: resolved,
      });
    }

    const encodeName = (name: string) =>
      encoding && encoding !== 'utf8' ? decodeStandardBytes(TEXT_ENCODER.encode(name), encoding) : name;

    if (!recursive) {
      const entries = unwrapResult(await fs.listDir(resolved, context), 'scandir', resolved);
      return withFileTypes
        ? entries.map((entry) => toStandardDirent({ ...entry, name: encodeName(entry.name) }, resolved))
        : entries.map((entry) => encodeName(entry.name));
    }

    const names: string[] = [];
    const dirents: StandardDirent[] = [];
    const relSep = windowsRootOf(resolved) !== undefined ? '\\' : '/';
    const walk = async (dirPath: string, relPrefix: string): Promise<void> => {
      context.abortSignal?.throwIfAborted();
      const entries = unwrapResult(await fs.listDir(dirPath, context), 'scandir', dirPath);
      for (const entry of entries) {
        context.abortSignal?.throwIfAborted();
        const rel = relPrefix === '' ? entry.name : `${relPrefix}${relSep}${entry.name}`;
        if (withFileTypes) {
          dirents.push(toStandardDirent({ ...entry, name: encodeName(entry.name) }, dirPath));
        } else {
          names.push(encodeName(rel));
        }
        if (entry.kind === 'directory') {
          await walk(entry.path, rel);
        }
      }
    };
    await walk(resolved, '');
    return withFileTypes ? dirents : names;
  };

  return {
    constants: STANDARD_FS_CONSTANTS,
    readFile,
    writeFile: (path, data, opts) => writeOrAppend('writeFile', path, data, opts),
    appendFile: (path, data, opts) => writeOrAppend('appendFile', path, data, opts),
    readdir,
    stat: async (path) => {
      const resolved = resolve(path);
      if (fs.statInfo) {
        return toStandardStats(unwrapResult(await fs.statInfo(resolved, context), 'stat', resolved));
      }
      return toStandardStats(unwrapResult(await fs.fileInfo(resolved, context), 'stat', resolved));
    },
    lstat: async (path) => {
      const resolved = resolve(path);
      return toStandardStats(unwrapResult(await fs.fileInfo(resolved, context), 'lstat', resolved));
    },
    mkdir: async (path, opts) => {
      const resolved = resolve(path);
      const recursive = typeof opts === 'object' && opts !== null ? opts.recursive === true : false;
      const mode =
        typeof opts === 'number'
          ? parseModeOption(opts)
          : typeof opts === 'object' && opts !== null
            ? parseModeOption(opts.mode)
            : undefined;
      let firstCreated: string | undefined;
      if (recursive) {
        const winRoot = windowsRootOf(resolved);
        const root = winRoot ?? '/';
        const missing: string[] = [];
        let cursor = stripTrailingSeparators(resolved, root, winRoot !== undefined);
        while (cursor !== root) {
          const existsResult = await fs.exists(cursor, context);
          if (!existsResult.ok) {
            const failure = toStandardFsError(existsResult.error, 'mkdir', cursor);
            failure.syscall = 'mkdir';
            throw failure;
          }
          if (existsResult.value) break;
          missing.unshift(cursor);
          const next = parentPathOf(cursor);
          if (next === cursor) break;
          cursor = next;
        }
        firstCreated = missing[0];
      }
      unwrapResult(await fs.createDir(resolved, { recursive, mode }, context), 'mkdir', resolved);
      return recursive ? firstCreated : undefined;
    },
    rm: async (path, opts) => {
      const resolved = resolve(path);
      if (opts !== undefined && (!opts || typeof opts !== 'object')) {
        throw makeTypeError('ERR_INVALID_ARG_TYPE', 'rm options must be an object.');
      }
      for (const key of ['recursive', 'force'] as const) {
        if (opts?.[key] !== undefined && typeof opts[key] !== 'boolean') {
          throw makeTypeError('ERR_INVALID_ARG_TYPE', `${key} must be a boolean.`);
        }
      }
      for (const key of ['maxRetries', 'retryDelay'] as const) {
        const value = opts?.[key];
        if (value === undefined) continue;
        if (typeof value !== 'number') throw makeTypeError('ERR_INVALID_ARG_TYPE', `${key} must be a number.`);
        if (!Number.isInteger(value) || value < 0)
          throw makeTypeError('ERR_OUT_OF_RANGE', `${key} must be a non-negative integer.`);
      }
      if (opts?.recursive && opts.maxRetries) {
        throw makeCodedError('ENOTSUP', 'The filesystem cannot retry rm.', { syscall: 'rm', path: resolved });
      }
      unwrapResult(
        await fs.remove(resolved, { recursive: opts?.recursive === true, force: opts?.force === true }, context),
        'rm',
        resolved,
      );
    },
    utimes: async (path, atime, mtime) => {
      const resolved = resolve(path);
      const access = normalizeFileTime(atime, 'atime');
      const modified = normalizeFileTime(mtime, 'mtime');
      if (!fs.utimes)
        throw makeCodedError('ENOTSUP', 'The filesystem cannot set timestamps.', { syscall: 'utime', path: resolved });
      unwrapResult(await fs.utimes(resolved, access, modified, context), 'utime', resolved);
    },
    unlink: async (path) => {
      const resolved = resolve(path);
      const info = unwrapResult(await fs.fileInfo(resolved, context), 'unlink', resolved);
      if (info.kind === 'directory') {
        throw makeCodedError('EISDIR', `EISDIR: illegal operation on a directory, unlink '${resolved}'`, {
          syscall: 'unlink',
          path: resolved,
        });
      }
      unwrapResult(await fs.remove(resolved, { recursive: false, force: false }, context), 'unlink', resolved);
    },
    rename: async (from, to) => {
      const src = resolve(from);
      const dst = resolve(to);
      unwrapResult(await fs.renameFile(src, dst, context), 'rename', src, dst);
    },
    copyFile: async (from, to, mode = 0) => {
      const src = resolve(from);
      const dst = resolve(to);
      if (typeof mode !== 'number' || !Number.isInteger(mode) || mode < 0) {
        throw makeTypeError('ERR_INVALID_ARG_VALUE', 'The "mode" argument must be a non-negative integer.');
      }
      if (fs.copyFile) {
        unwrapResult(await fs.copyFile(src, dst, { mode }, context), 'copyfile', src, dst);
        return;
      }
      if (mode !== 0) {
        throw makeCodedError('ENOTSUP', 'copyFile mode flags are not supported on this filesystem', {
          syscall: 'copyfile',
          path: src,
          dest: dst,
        });
      }
      const bytes = unwrapResult(await fs.readBinaryFile(src, context), 'copyfile', src, dst);
      unwrapResult(await fs.writeFile(dst, bytes, context), 'copyfile', src, dst);
    },
    realpath: async (path) => {
      const resolved = resolve(path);
      return unwrapResult(await fs.canonicalPath(resolved, context), 'realpath', resolved);
    },
    access: async (path, mode = STANDARD_FS_CONSTANTS.F_OK) => {
      const resolved = resolve(path);
      if (typeof mode !== 'number' || !Number.isInteger(mode) || mode < 0) {
        throw makeTypeError('ERR_INVALID_ARG_VALUE', 'The "mode" argument must be a non-negative integer.');
      }
      if (fs.access) {
        unwrapResult(await fs.access(resolved, mode, context), 'access', resolved);
        return;
      }
      if (mode !== STANDARD_FS_CONSTANTS.F_OK) {
        throw makeCodedError('ENOTSUP', 'Permission mode checks are not supported on this filesystem', {
          syscall: 'access',
          path: resolved,
        });
      }
      const present = unwrapResult(await fs.exists(resolved, context), 'access', resolved);
      if (!present) {
        throw makeCodedError('ENOENT', `ENOENT: no such file or directory, access '${resolved}'`, {
          syscall: 'access',
          path: resolved,
        });
      }
    },
  };
}
