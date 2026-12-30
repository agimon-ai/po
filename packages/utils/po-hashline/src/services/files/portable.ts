// The parts of the file helpers that behave the same on every host, so the Node and edge modules cannot drift.
const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/gu;

export function decodeUtf8(bytes: Uint8Array, path: string): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (error) {
    throw new Error(`Cannot use hashline tools on ${path}: the file is not valid UTF-8.`, { cause: error });
  }
}

/** Normalize an input path the way Pi's tools do: Unicode spaces become spaces and one leading `@` is dropped. */
export function normalizeInputPath(input: string): string {
  const path = input.replace(UNICODE_SPACES, ' ');
  return path.startsWith('@') ? path.slice(1) : path;
}

/** Lexical subset shared by the host Effect Path and file display helpers. */
export interface FilePaths {
  readonly sep: string;
  readonly relative: (from: string, to: string) => string;
  readonly isAbsolute: (path: string) => boolean;
  readonly resolve: (...paths: string[]) => string;
}

/** Structural subset of HostCrypto needed for synchronous SHA-256 file tags. */
export interface FileTagCrypto {
  readonly sha256Sync?: (data: Uint8Array) => Uint8Array;
}

/** Structural subset of a host FileSystem access result. */
export interface FileAccessResult {
  readonly ok: boolean;
  readonly error?: { readonly code?: string };
}

/** Structural probe for file accessibility (`mode = 0` for F_OK, `mode = 2` for W_OK). */
export type FileAccessCheck = (path: string, mode?: number) => Promise<FileAccessResult | boolean>;

/** Structural subset of HostRuntime needed to expand leading `~` paths. */
export interface ResolveInputPathOptions {
  readonly homeDirectory?: string;
}

/** Structural capabilities needed to resolve read paths including look-alike filename fallbacks. */
export interface ResolveReadInputPathOptions extends ResolveInputPathOptions {
  readonly exists?: (path: string) => Promise<boolean>;
}

/** Eight base64url characters encode the first six SHA-256 digest bytes exactly. */
export function encodeFileTagFromDigest(digest: Uint8Array): string {
  let prefix = '';
  for (let i = 0; i < 6; i += 1) prefix += String.fromCharCode(digest[i]!);
  return btoa(prefix).replaceAll('+', '-').replaceAll('/', '_');
}

/** Convert a `file://` URL into a POSIX or Windows local/UNC path using Web URL parsing. */
export function fileUrlToPath(input: string, windows: boolean): string {
  const url = new URL(input);
  if (url.protocol !== 'file:') throw new TypeError('The URL must be of scheme file.');
  if (windows) {
    if (/%2f|%5c/iu.test(url.pathname)) {
      throw new TypeError('File URL path must not include encoded \\ or / characters.');
    }
    const pathname = decodeURIComponent(url.pathname).replaceAll('/', '\\');
    if (url.hostname !== '') return `\\\\${url.hostname}${pathname}`;
    if (!/^\\[a-zA-Z]:/u.test(pathname)) throw new TypeError('File URL path must be absolute.');
    return pathname.slice(1);
  }
  if (url.hostname !== '') throw new TypeError('Invalid local file URL.');
  if (/%2f/iu.test(url.pathname)) throw new TypeError('File URL path must not include encoded / characters.');
  return decodeURIComponent(url.pathname);
}

export function formatDisplayPath(absolutePath: string, cwd: string, { relative, isAbsolute, sep }: FilePaths): string {
  const path = relative(cwd, absolutePath);
  const display =
    path !== '' && path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path) ? path : absolutePath;
  const portable = display.split(sep).join('/');
  return portable === '~' || portable.startsWith('~/') ? `./${portable}` : portable;
}
