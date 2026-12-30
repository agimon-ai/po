import type { FileSystem } from '@agimon-ai/po-core/platform';

export type FsBufferEncoding =
  | 'utf8'
  | 'utf-8'
  | 'latin1'
  | 'binary'
  | 'ascii'
  | 'base64'
  | 'base64url'
  | 'hex'
  | 'utf16le'
  | 'ucs2'
  | 'ucs-2'
  | 'utf-16le';

export type CanonicalFsEncoding = 'utf8' | 'latin1' | 'ascii' | 'base64' | 'base64url' | 'hex' | 'utf16le';

export const FS_CONSTANTS = Object.freeze({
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
const TEXT_DECODER = new TextDecoder('utf-8', { fatal: false });
const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export function makeCodedError(
  code: string,
  message: string,
  extra?: { syscall?: string; path?: string; dest?: string; name?: string },
): Error & { code: string; syscall?: string; path?: string; dest?: string } {
  const error = new Error(message) as Error & { code: string; syscall?: string; path?: string; dest?: string };
  if (extra?.name !== undefined) error.name = extra.name;
  error.code = code;
  if (extra?.syscall !== undefined) error.syscall = extra.syscall;
  if (extra?.path !== undefined) error.path = extra.path;
  if (extra?.dest !== undefined) error.dest = extra.dest;
  return error;
}

export function makeTypeError(code: string, message: string): TypeError & { code: string } {
  return Object.assign(new TypeError(message), { code });
}

export function toNodeFsError(
  error: Error & { code?: string; nativeCode?: string; syscall?: string; path?: string; dest?: string },
  syscall: string,
  fallbackPath?: string,
  dest?: string,
): Error & { code: string; syscall?: string; path?: string; dest?: string } {
  const mappedCode =
    error.nativeCode && error.nativeCode !== 'ERR_FS_EISDIR'
      ? error.nativeCode
      : (NODE_ERROR_CODES[error.code ?? ''] ?? error.code ?? 'EIO');
  return makeCodedError(mappedCode, error.message, {
    syscall: error.syscall ?? syscall,
    path: error.path ?? fallbackPath,
    dest: error.dest ?? dest,
    ...(mappedCode === 'ABORT_ERR' ? { name: 'AbortError' } : {}),
  });
}

function isUrlLike(value: unknown): value is URL {
  if (value instanceof URL) return true;
  if (typeof value !== 'object' || value === null) return false;
  if (Object.prototype.toString.call(value) === '[object URL]') return true;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.protocol === 'string' &&
    typeof candidate.pathname === 'string' &&
    typeof candidate.href === 'string' &&
    typeof candidate.hostname === 'string'
  );
}

export function normalizePathLike(
  input: unknown,
  cwd: string,
  resolve: (base: string, target: string) => string,
): string {
  let raw: string;
  if (typeof input === 'string') {
    raw = input;
  } else if (isUrlLike(input)) {
    if (input.protocol !== 'file:') {
      throw makeTypeError('ERR_INVALID_URL_SCHEME', 'The URL must be of scheme file');
    }
    if (input.hostname !== '' && input.hostname !== 'localhost') {
      throw makeTypeError('ERR_INVALID_FILE_URL_HOST', 'File URL host must be "localhost" or empty');
    }
    if (/%2f|%5c/iu.test(input.pathname)) {
      throw makeTypeError('ERR_INVALID_FILE_URL_PATH', 'File URL path must not include encoded path separators');
    }
    raw = decodeURIComponent(input.pathname);
  } else if (input instanceof Uint8Array) {
    raw = TEXT_DECODER.decode(input);
  } else if (ArrayBuffer.isView(input)) {
    raw = TEXT_DECODER.decode(new Uint8Array(input.buffer, input.byteOffset, input.byteLength));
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
  return resolve(cwd, raw);
}

export function normalizeEncoding(encoding: unknown): CanonicalFsEncoding | undefined {
  if (encoding === undefined || encoding === null) return undefined;
  if (typeof encoding !== 'string') {
    throw makeTypeError(
      'ERR_INVALID_ARG_VALUE',
      `Unknown encoding: ${typeof encoding === 'string' ? encoding : typeof encoding}`,
    );
  }
  switch (encoding.toLowerCase()) {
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
    case 'utf-16le':
      return 'utf16le';
    default:
      throw makeTypeError('ERR_INVALID_ARG_VALUE', `Unknown encoding: ${encoding}`);
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!;
    const b = i + 1 < bytes.length ? bytes[i + 1]! : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2]! : 0;
    const triple = (a << 16) | (b << 8) | c;
    out += BASE64_ALPHABET[(triple >> 18) & 63];
    out += BASE64_ALPHABET[(triple >> 12) & 63];
    out += i + 1 < bytes.length ? BASE64_ALPHABET[(triple >> 6) & 63] : '=';
    out += i + 2 < bytes.length ? BASE64_ALPHABET[triple & 63] : '=';
  }
  return out;
}

function base64ToBytes(input: string): Uint8Array {
  const cleaned = input
    .replace(/-/gu, '+')
    .replace(/_/gu, '/')
    .replace(/[^A-Za-z0-9+/=]/gu, '');
  const trimmed = cleaned.replace(/=+$/u, '');
  const out = new Uint8Array(Math.floor((trimmed.length * 3) / 4));
  let offset = 0;
  for (let i = 0; i < trimmed.length; i += 4) {
    const c0 = BASE64_ALPHABET.indexOf(trimmed[i]!);
    const c1 = i + 1 < trimmed.length ? BASE64_ALPHABET.indexOf(trimmed[i + 1]!) : 0;
    const c2 = i + 2 < trimmed.length ? BASE64_ALPHABET.indexOf(trimmed[i + 2]!) : 0;
    const c3 = i + 3 < trimmed.length ? BASE64_ALPHABET.indexOf(trimmed[i + 3]!) : 0;
    const triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    if (offset < out.length) out[offset++] = (triple >> 16) & 0xff;
    if (offset < out.length && i + 2 < trimmed.length) out[offset++] = (triple >> 8) & 0xff;
    if (offset < out.length && i + 3 < trimmed.length) out[offset++] = triple & 0xff;
  }
  return out;
}

export function decodeBytes(bytes: Uint8Array, encoding: CanonicalFsEncoding): string {
  switch (encoding) {
    case 'utf8':
      return TEXT_DECODER.decode(bytes);
    case 'latin1': {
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
      return bytesToBase64(bytes);
    case 'base64url':
      return bytesToBase64(bytes).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '');
    case 'utf16le': {
      let out = '';
      const limit = bytes.length - (bytes.length % 2);
      for (let i = 0; i < limit; i += 2) {
        out += String.fromCharCode(bytes[i]! | (bytes[i + 1]! << 8));
      }
      return out;
    }
  }
}

export function encodeString(text: string, encoding: CanonicalFsEncoding): Uint8Array {
  switch (encoding) {
    case 'utf8':
      return TEXT_ENCODER.encode(text);
    case 'latin1':
    case 'ascii': {
      const out = new Uint8Array(text.length);
      for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff;
      return out;
    }
    case 'hex': {
      const pairs = Math.floor(text.length / 2);
      const out: number[] = [];
      for (let i = 0; i < pairs * 2; i += 2) {
        const parsed = Number.parseInt(text.slice(i, i + 2), 16);
        if (Number.isNaN(parsed)) break;
        out.push(parsed);
      }
      return new Uint8Array(out);
    }
    case 'base64':
    case 'base64url':
      return base64ToBytes(text);
    case 'utf16le': {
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

export function parseModeOption(mode: unknown, argName = 'mode'): number | undefined {
  if (mode === undefined || mode === null) return undefined;
  if (typeof mode === 'number') {
    if (!Number.isInteger(mode) || mode < 0) {
      throw makeTypeError('ERR_INVALID_ARG_VALUE', `The argument "${argName}" must be a non-negative integer.`);
    }
    return mode;
  }
  if (typeof mode === 'string' && /^[0-7]+$/u.test(mode)) {
    return Number.parseInt(mode, 8);
  }
  throw makeTypeError('ERR_INVALID_ARG_VALUE', `The argument "${argName}" must be a valid file mode.`);
}

export function validateAbortSignal(signal: unknown): AbortSignal | undefined {
  if (signal === undefined || signal === null) return undefined;
  if (typeof signal !== 'object' || typeof (signal as AbortSignal).aborted !== 'boolean') {
    throw makeTypeError('ERR_INVALID_ARG_TYPE', 'The "options.signal" property must be an instance of AbortSignal.');
  }
  return signal as AbortSignal;
}

export function combineSignals(runSignal: AbortSignal, callerSignal?: AbortSignal): AbortSignal {
  if (callerSignal === undefined) return runSignal;
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([runSignal, callerSignal]);
  return callerSignal.aborted ? callerSignal : runSignal;
}

export function toAbortError(signal: AbortSignal): Error {
  const reason = signal.reason;
  if (reason instanceof Error && typeof (reason as { code?: unknown }).code === 'string') {
    return reason;
  }
  return makeCodedError('ABORT_ERR', reason instanceof Error ? reason.message : 'The operation was aborted', {
    name: 'AbortError',
  });
}

type FileInfo = Extract<Awaited<ReturnType<FileSystem['fileInfo']>>, { ok: true }>['value'];

export function toStats(info: FileInfo) {
  return {
    name: info.name,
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

export function toDirent(info: FileInfo, parentPath: string, name: string | Uint8Array = info.name) {
  return {
    name,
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
