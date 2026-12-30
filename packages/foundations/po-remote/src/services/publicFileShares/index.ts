import {
  MAX_SESSION_FILE_BYTES,
  SESSION_FILE_CONTENT_TYPES,
  SESSION_FILE_DEFAULT_CONTENT_TYPE,
} from '@agimon-ai/po-contract/sessionFiles';
import {
  PO_SHARE_FILE_REMOTE_OFF_MESSAGE,
  type PoOpenedRegisteredFile,
  type PoRegisteredFile,
  type PoSharedFile,
} from '@agimon-ai/po-core/packageApi';
import { sessionAttachmentRoot } from '@agimon-ai/po-session/attachments';
import type { Path } from 'effect';
import { Base64Url } from 'effect/encoding';

import { utf8 } from '../remoteBytes';

/**
 * Short-lived public links to one session file, so a remote MCP server can fetch
 * what the model was asked to hand it.
 *
 * The link is the only credential, so only its hash is kept, and every way a
 * link can fail answers the same 404. A file is pinned by identity when the
 * link is minted and reopened when it is served: a path that now names another
 * file, or reaches it through a new symlink, is refused rather than followed.
 */

/** Public tunnel path prefix; the token is the only segment after it. */
export const PUBLIC_FILE_SHARE_PREFIX = '/mcp-file/';

const TOKEN_BYTES = 32;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
const SHARE_TTL_MS = 10 * 60 * 1000;
const SHARE_DOWNLOADS = 3;
const MAX_LIVE_SHARES_PER_SESSION = 16;

export interface PublicFileShareRequest {
  sessionId: string;
  cwd: string;
  /** Relative to cwd, or absolute. */
  path: string;
  /** Who the file is for, for the host's notice. */
  label: string;
}

export interface PublicFileShares {
  mint(request: PublicFileShareRequest): Promise<PoSharedFile>;
  mintRegistered(sessionId: string, file: PoRegisteredFile): Promise<PoSharedFile>;
  serve(token: string, method: string): Promise<Response>;
}

export interface PublicFileShareStat {
  isFile(): boolean;
  readonly dev: number | bigint;
  readonly ino: number | bigint;
  readonly size: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
}

export interface PublicFileShareHandle {
  stat(): Promise<PublicFileShareStat>;
  close(): Promise<void>;
  /** Bounded web stream `[0, size - 1]` that closes the handle when it ends, fails, or is cancelled. */
  stream(size: number): ReadableStream<Uint8Array>;
}

export interface PublicFileShareFileSystem {
  realpath(filePath: string): Promise<string>;
  lstat(filePath: string): Promise<{ readonly dev: number | bigint; readonly ino: number | bigint }>;
  /** Opens a regular file read-only without following a final symlink (`O_RDONLY | O_NOFOLLOW`). */
  openReadOnlyNoFollow(filePath: string): Promise<PublicFileShareHandle>;
}

export interface PublicFileSharesOptions {
  readonly path: Path.Path;
  openPinned(filePath: string): Promise<PoOpenedRegisteredFile | undefined>;
  resolveShareable(
    path: Path.Path,
    request: PublicFileShareRequest,
    homeDirectory: string,
    environment: Readonly<Record<string, string | undefined>>,
  ): Promise<string>;
  publicOrigin(): string | undefined;
  /** Bumped whenever the tunnel goes away; a link minted under another revision is dead. */
  publicOriginRevision(): number;
  /** Never receives a token or a link. */
  onNotice(message: string): void;
  /** Locates the attachment root; only host-admitted values are used. */
  homeDirectory: string;
  environment?: Readonly<Record<string, string | undefined>>;
}

interface Share {
  sessionId: string;
  filePath: string;
  registered?: PoRegisteredFile;
  fileName: string;
  identity: string;
  size: number;
  revision: number;
  expiresAt: number;
  downloadsLeft: number;
  revoked: boolean;
}

async function tokenDigest(token: string): Promise<string> {
  return Base64Url.encode(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8.encode(token))));
}

function notFound(): Response {
  return Response.json({ error: 'Not found.' }, { status: 404 });
}

/** RFC 8187 value for `filename*`: encodeURIComponent leaves a few characters the grammar forbids. */
function contentDispositionName(fileName: string): string {
  return encodeURIComponent(fileName).replace(
    /['()*]/gu,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/** True when filePath sits strictly below the real root with no segment that starts with a dot. */
async function containedIn(
  fs: Pick<PublicFileShareFileSystem, 'realpath'>,
  path: Path.Path,
  root: string,
  filePath: string,
): Promise<boolean> {
  let realRoot: string;
  try {
    realRoot = await fs.realpath(root);
  } catch {
    return false;
  }
  const relative = path.relative(realRoot, filePath);
  return (
    relative !== '' &&
    !path.isAbsolute(relative) &&
    relative.split(path.sep).every((segment) => !segment.startsWith('.'))
  );
}

/** The real path of a shareable file: inside the session cwd or its attachment root, never through a dot segment. */
export async function resolveShareable(
  path: Path.Path,
  request: PublicFileShareRequest,
  homeDirectory: string,
  environment: Readonly<Record<string, string | undefined>>,
  fs?: Pick<PublicFileShareFileSystem, 'realpath'>,
): Promise<string> {
  if (fs === undefined) throw new Error('Public file sharing requires options.publicFileShareFs.');
  const refused = new Error(`"${request.path}" is not a file in this session's working directory or attachments.`);
  if (
    request.path === '' ||
    request.path.includes('\0') ||
    request.path.split(/[\\/]/u).some((segment) => segment === '.' || segment === '..')
  )
    throw refused;
  let filePath: string;
  try {
    filePath = await fs.realpath(path.resolve(request.cwd, request.path));
  } catch {
    throw refused;
  }
  const roots = [request.cwd];
  try {
    roots.push(sessionAttachmentRoot(request.sessionId, { environment, homeDirectory, path }));
  } catch {
    // An id that cannot hold attachments only has its working directory.
  }
  for (const root of roots) if (await containedIn(fs, path, root, filePath)) return filePath;
  throw refused;
}

/**
 * Opens a regular file without following a final symlink, then proves the handle is
 * still the file at that real path: a parent swapped for a symlink changes the real
 * path, and a replaced file changes the identity. Resolves undefined, with nothing
 * left open, when either check fails.
 */
export async function openPinned(
  filePath: string,
  fs?: PublicFileShareFileSystem,
): Promise<PoOpenedRegisteredFile | undefined> {
  if (fs === undefined) return undefined;
  let handle: PublicFileShareHandle;
  try {
    handle = await fs.openReadOnlyNoFollow(filePath);
  } catch {
    return undefined;
  }
  try {
    const stat = await handle.stat();
    const named = await fs.lstat(filePath);
    if (stat.isFile() && named.dev === stat.dev && named.ino === stat.ino && (await fs.realpath(filePath)) === filePath)
      return {
        identity: [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':'),
        size: stat.size,
        close: () => handle.close(),
        stream: () => handle.stream(stat.size),
      };
  } catch {
    // Treated like a mismatch below.
  }
  await handle.close();
  return undefined;
}

export function createPublicFileShares(options: PublicFileSharesOptions): PublicFileShares {
  const { path } = options;
  const environment = options.environment ?? {};
  const shares = new Map<string, Share>();

  const authorized = (share: Share): boolean =>
    !share.revoked &&
    Date.now() < share.expiresAt &&
    share.revision === options.publicOriginRevision() &&
    options.publicOrigin() !== undefined;
  const live = (share: Share): boolean => authorized(share) && share.downloadsLeft > 0;

  const mint = async (request: PublicFileShareRequest, registered?: PoRegisteredFile): Promise<PoSharedFile> => {
    const origin = options.publicOrigin();
    const revision = options.publicOriginRevision();
    if (origin === undefined) throw new Error(PO_SHARE_FILE_REMOTE_OFF_MESSAGE);
    const filePath =
      registered === undefined ? await options.resolveShareable(path, request, options.homeDirectory, environment) : '';
    const opened = registered === undefined ? await options.openPinned(filePath) : await registered.open();
    if (opened === undefined) throw new Error(`"${request.path}" is not a regular file Po can share.`);
    const { size, identity } = opened;
    await opened.close();
    if (registered === undefined && size > MAX_SESSION_FILE_BYTES)
      throw new Error(`"${request.path}" is larger than the 25 MB file sharing limit.`);
    const token = Base64Url.encode(crypto.getRandomValues(new Uint8Array(TOKEN_BYTES)));
    const key = await tokenDigest(token);
    for (const [key, share] of shares) if (!live(share)) shares.delete(key);
    if (
      [...shares.values()].filter((share) => share.sessionId === request.sessionId).length >=
      MAX_LIVE_SHARES_PER_SESSION
    )
      throw new Error(
        `This session already shares ${String(MAX_LIVE_SHARES_PER_SESSION)} files. Retry after a tool call finishes.`,
      );
    const fileName = registered?.fileName ?? path.basename(filePath);
    if (
      typeof identity !== 'string' ||
      !identity ||
      !Number.isSafeInteger(size) ||
      size < 0 ||
      fileName
        .split('')
        .some(
          (character) =>
            character === '/' || character === '\\' || character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
        ) ||
      !fileName
    )
      throw new Error('Invalid registered file.');
    const share: Share = {
      sessionId: request.sessionId,
      filePath,
      fileName,
      ...(registered === undefined ? {} : { registered }),
      identity,
      size,
      revision,
      expiresAt: Date.now() + SHARE_TTL_MS,
      downloadsLeft: SHARE_DOWNLOADS,
      revoked: false,
    };
    shares.set(key, share);
    options.onNotice(`file share: published "${fileName}" for ${request.label} on the remote-access tunnel.`);
    return {
      url: `${origin}${PUBLIC_FILE_SHARE_PREFIX}${token}`,
      fileName,
      mimeType: SESSION_FILE_CONTENT_TYPES[path.extname(fileName).toLowerCase()] ?? SESSION_FILE_DEFAULT_CONTENT_TYPE,
      size,
      expiresAt: share.expiresAt,
      maxDownloads: SHARE_DOWNLOADS,
      revoke: () => {
        share.revoked = true;
        shares.delete(key);
      },
    };
  };

  return {
    mint: (request) => mint(request),
    mintRegistered: (sessionId, registered) =>
      mint({ sessionId, cwd: '', path: '', label: 'explicit download' }, registered),
    async serve(token, method) {
      if ((method !== 'GET' && method !== 'HEAD') || !TOKEN_PATTERN.test(token)) return notFound();
      const key = await tokenDigest(token);
      const share = shares.get(key);
      if (share === undefined) return notFound();
      if (!live(share)) {
        shares.delete(key);
        return notFound();
      }
      // No await between lookup and reservation, so concurrent downloads cannot outrun the limit.
      if (method === 'GET') {
        share.downloadsLeft -= 1;
        if (share.downloadsLeft === 0) shares.delete(key);
      }
      const opened = await (
        share.registered === undefined ? options.openPinned(share.filePath) : share.registered.open()
      ).catch(() => undefined);
      if (opened === undefined || opened.identity !== share.identity || opened.size !== share.size) {
        await opened?.close();
        shares.delete(key);
        options.onNotice(`file share: refused "${share.fileName}" because the file changed after it was shared.`);
        return notFound();
      }
      // Opening a file yields to revocation and tunnel changes. The download already
      // reserved its allowance, so this check must not reject the final permitted GET.
      if (!authorized(share)) {
        await opened.close();
        shares.delete(key);
        return notFound();
      }
      const headers = {
        'content-type': 'application/octet-stream',
        'content-length': String(share.size),
        'content-disposition': `attachment; filename*=UTF-8''${contentDispositionName(share.fileName)}`,
        'x-content-type-options': 'nosniff',
        'content-security-policy': "sandbox; default-src 'none'",
        'cross-origin-resource-policy': 'same-origin',
        'cache-control': 'no-store, private',
        'referrer-policy': 'no-referrer',
        'accept-ranges': 'none',
        'x-robots-tag': 'noindex',
      };
      if (method === 'HEAD' || share.size === 0) {
        await opened.close();
        return new Response(method === 'HEAD' ? null : new Uint8Array(), { headers });
      }
      // The stream closes the handle when it ends, fails, or is cancelled. Bounded to the
      // pinned size, so bytes appended after the identity check are never sent.
      try {
        return new Response(opened.stream(), { headers });
      } catch {
        await opened.close();
        return notFound();
      }
    },
  };
}
