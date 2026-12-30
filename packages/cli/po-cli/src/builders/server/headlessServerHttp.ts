import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import type { FileInfo, FileSystem } from '@agimon-ai/po-contract/env';
import type {
  HeadlessHubSession,
  HeadlessSessionProfile,
  HeadlessWorkspaceAdmission,
} from '@agimon-ai/po-core/headlessHub';
import type { OpenSessionRecord } from '@agimon-ai/po-core/history';
import {
  PO_API_CALLER_HEADERS,
  PO_API_PEER_ADDRESS_HEADER,
  poApiCallerFrom,
  type PoApiSocket,
  type PoSessionStarter,
  poSessionStarterFrom,
} from '@agimon-ai/po-core/packageApi';
import type { TranscriptPageRequest } from '@agimon-ai/po-core/sessionProtocol';
import type { WebSocket } from 'ws';

import {
  cliHost,
  path,
  type CliHeadlessHttpService,
  type CliIncomingRequest,
  type CliServerResponse,
} from '../../bin/hostBootstrap';
import { RequestBodyTooLargeError } from '../../dataTypes/headlessServerErrors';
import {
  DIRECTORY_CHILDREN_LIMIT,
  DIRECTORY_SUGGESTION_LIMIT,
  EXTENSION_ORIGIN_PREFIX,
  FORWARDED_MARKERS,
  HOME_PREFIX,
  LOOPBACK_HOST,
  LOOPBACK_PEERS,
  MAX_BODY_BYTES,
  WORKSPACE_INSTRUCTIONS_MAX_LENGTH,
  WORKSPACE_NAME_MAX_LENGTH,
  WORKSPACE_NAME_PATTERN,
} from './headlessServerOptions';

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { ignoreBOM: true });

function concatBytes(chunks: readonly Uint8Array[], totalLength?: number): Uint8Array {
  const length = totalLength ?? chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const combined = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

function socketBytes(data: Uint8Array | ArrayBuffer | readonly Uint8Array[]): Uint8Array {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return concatBytes(data);
}

export function sessionView(session: HeadlessHubSession): Record<string, unknown> {
  let nativeComposition: Omit<NonNullable<HeadlessHubSession['nativeComposition']>, 'uiEntry'> | undefined;
  if (session.nativeComposition !== undefined) {
    const { uiEntry: _uiEntry, ...rest } = session.nativeComposition;
    nativeComposition = rest;
  }
  return {
    id: session.id,
    workspaceId: session.workspaceId,
    webComposition: session.webComposition,
    nativeComposition,
    name: session.name,
    cwd: session.cwd,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt ?? session.createdAt,
    phase: session.phase ?? 'idle',
    phaseSince: session.phaseSince ?? session.createdAt,
    attach: 'attached',
    pendingMessageCount: session.pendingMessageCount ?? 0,
    everPrompted: session.everPrompted ?? false,
    awaitingInput: session.awaitingInput ?? false,
    ...(session.lastSettledAt === undefined ? {} : { lastSettledAt: session.lastSettledAt }),
    ...(session.backgroundWorkActive === undefined ? {} : { backgroundWorkActive: session.backgroundWorkActive }),
    ...(session.backgroundJobs === undefined ? {} : { backgroundJobs: [...session.backgroundJobs] }),
    ...(session.git === undefined ? {} : { git: { ...session.git } }),
    ...(session.profile === undefined ? {} : { profile: { ...session.profile } }),
    ...(session.parentSessionId === undefined ? {} : { parentSessionId: session.parentSessionId }),
    ...(session.sessionProvenance === undefined ? {} : { sessionProvenance: session.sessionProvenance }),
    ...(session.workflowStep === undefined ? {} : { workflowStep: session.workflowStep }),
    ...(session.interaction === undefined ? {} : { interaction: session.interaction }),
    ...(session.groups === undefined || session.groups.length === 0 ? {} : { groups: [...session.groups] }),
    ...(session.bot === undefined ? {} : { bot: { ...session.bot }, botRevision: session.botRevision ?? 0 }),
    ...(session.pendingSetups === undefined ? {} : { pendingSetups: session.pendingSetups }),
    ...(session.activity === undefined ? {} : { activity: { ...session.activity } }),
    ...(session.workflows === undefined ? {} : { workflows: session.workflows.map((run) => ({ ...run })) }),
    ...(session.identity === undefined ? {} : { identity: session.identity }),
    ...(session.pendingApprovalCount === undefined ? {} : { pendingApprovalCount: session.pendingApprovalCount }),
    ...(session.pendingAsks === undefined ? {} : { pendingAsks: { ...session.pendingAsks } }),
  };
}

/** The dormant counterpart of `sessionView`; same shape, no runtime behind it. */
export function dormantView(
  record: OpenSessionRecord,
  pendingApprovalCount?: number,
  profile?: HeadlessSessionProfile,
  identity?: HeadlessHubSession['identity'],
  pendingAsks?: Readonly<Record<string, number>>,
): Record<string, unknown> {
  return {
    id: record.sessionId,
    workspaceId: record.workspaceId,
    name: record.name,
    cwd: record.cwd,
    createdAt: record.createdAt,
    updatedAt: record.createdAt,
    phase: 'idle',
    phaseSince: record.createdAt,
    attach: 'detached',
    pendingMessageCount: 0,
    everPrompted: false,
    awaitingInput: false,
    dormant: true,
    ...(identity === undefined ? {} : { identity }),
    ...(pendingApprovalCount === undefined ? {} : { pendingApprovalCount }),
    ...(pendingAsks === undefined ? {} : { pendingAsks: { ...pendingAsks } }),
    ...(record.parentSessionId === undefined ? {} : { parentSessionId: record.parentSessionId }),
    ...(record.sessionProvenance === undefined ? {} : { sessionProvenance: record.sessionProvenance }),
    ...(record.workflowStep === undefined ? {} : { workflowStep: record.workflowStep }),
    ...(record.interaction === undefined ? {} : { interaction: record.interaction }),
    ...(record.groups === undefined || record.groups.length === 0 ? {} : { groups: [...record.groups] }),
    ...(record.bot === undefined ? {} : { bot: { ...record.bot }, botRevision: record.botRevision ?? 0 }),
    ...(profile === undefined ? {} : { profile: { ...profile } }),
  };
}

export function json(response: CliServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': utf8Encoder.encode(body).byteLength,
  });
  response.end(body);
}

export const tokenDigest = (value: string): Uint8Array => {
  const digest = cliHost.hostCrypto.sha256Sync?.(utf8Encoder.encode(value));
  if (!digest) throw new Error('SHA-256 is unavailable.');
  return new Uint8Array(digest);
};

/** Compares fixed-length digests, so neither the length nor the content of the token leaks through timing. */
export function tokenMatches(candidate: string | null | undefined, token: string): boolean {
  return (
    typeof candidate === 'string' && cliHost.hostCrypto.timingSafeEqual(tokenDigest(candidate), tokenDigest(token))
  );
}

export function hostControlAuthorized(request: CliIncomingRequest, token: string | undefined): boolean {
  const value = request.headers['x-po-host-control'];
  return (
    !!token &&
    typeof value === 'string' &&
    request.socket.localAddress === '127.0.0.1' &&
    publicRefusal(request) === undefined &&
    tokenMatches(value, token)
  );
}
/** Registry credentials are never accepted alongside browser, attach or proxy credentials. */
export function registryAuthorized(request: CliIncomingRequest, token: string | undefined): boolean {
  return (
    request.headers['x-po-csrf'] === '1' &&
    request.headers.authorization === undefined &&
    request.headers.origin === undefined &&
    request.headers['x-real-ip'] === undefined &&
    !Object.keys(request.headers).some((name) => name.startsWith('x-forwarded-') || name.startsWith('x-po-api-')) &&
    hostControlAuthorized(request, token)
  );
}

export function authorized(request: CliIncomingRequest, token: string | undefined): boolean {
  if (token === undefined) return true;
  const authorization = request.headers.authorization;
  if (authorization?.startsWith('Bearer ') && tokenMatches(authorization.slice('Bearer '.length), token)) return true;
  const header = request.headers['x-po-token'];
  if (typeof header === 'string' && tokenMatches(header, token)) return true;
  try {
    return tokenMatches(new URL(request.url ?? '/', 'http://po.local').searchParams.get('token'), token);
  } catch {
    return false;
  }
}

/**
 * The verified person behind a create, read only from the token-holding proxy that stamps callers.
 * Anything else, a browser included, starts an unattributed session.
 */
export function sessionStarter(request: CliIncomingRequest, token: string | undefined): PoSessionStarter | undefined {
  if (token === undefined || !authorized(request, token)) return undefined;
  const headers = new Headers();
  for (const name of PO_API_CALLER_HEADERS) {
    const value = request.headers[name];
    if (typeof value === 'string') headers.set(name, value);
  }
  return poSessionStarterFrom(poApiCallerFrom(headers));
}

/** Why a public route refuses a request before authentication: 404 when forwarded, 403 when not local. */
export function publicRefusal(request: CliIncomingRequest): 403 | 404 | undefined {
  if (FORWARDED_MARKERS.some((name) => request.headers[name] !== undefined)) return 404;
  const origin = request.headers.origin;
  if (
    !LOOPBACK_HOST.test(request.headers.host ?? '') ||
    !LOOPBACK_PEERS.has(request.socket.remoteAddress ?? '') ||
    (origin !== undefined && !origin.startsWith(EXTENSION_ORIGIN_PREFIX))
  )
    return 403;
  return undefined;
}

/** Headers a public route sees: never Host, and never the host token or caller stamps. */
export function publicHeaders(request: CliIncomingRequest, token: string | undefined): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (value === undefined || name === 'host') continue;
    const joined = Array.isArray(value) ? value.join(', ') : value;
    if (
      name === 'authorization' &&
      token !== undefined &&
      joined.startsWith('Bearer ') &&
      tokenMatches(joined.slice('Bearer '.length), token)
    )
      continue;
    headers.set(name, joined);
  }
  headers.set(PO_API_PEER_ADDRESS_HEADER, request.socket.remoteAddress ?? '');
  return headers;
}

/** Adapts an accepted `ws` socket. Its default binary type delivers every frame as one Uint8Array. */
export function apiSocket(client: WebSocket): PoApiSocket {
  return {
    get isOpen() {
      return client.readyState === client.OPEN;
    },
    send(data) {
      if (client.readyState !== client.OPEN) return;
      const size = typeof data === 'string' ? utf8Encoder.encode(data).byteLength : data.byteLength;
      if (client.bufferedAmount + size > 8 * 1024 * 1024) {
        client.close(1008, 'slow consumer');
        return;
      }
      client.send(data);
    },
    close: (code, reason) => client.close(code, reason),
    onMessage: (listener) => {
      client.on('message', (data, isBinary) => {
        const bytes = socketBytes(data);
        listener(isBinary ? bytes : utf8Decoder.decode(bytes));
      });
    },
    onClose: (listener) => {
      client.on('close', (code, reason) => listener(code, utf8Decoder.decode(reason)));
    },
  };
}

export function requestPath(request: CliIncomingRequest): URL {
  return new URL(request.url ?? '/', 'http://po.local');
}

export function parseTranscriptRequest(
  url: URL,
): TranscriptPageRequest & { format?: 'grouped-v1' | 'items-v1' | 'activity-run-v1'; items?: number } {
  const request: TranscriptPageRequest & { format?: 'grouped-v1' | 'items-v1' | 'activity-run-v1'; items?: number } =
    {};
  const cursor = url.searchParams.get('cursor');
  const direction = url.searchParams.get('direction');
  const limit = url.searchParams.get('limit');
  if (cursor !== null) request.cursor = cursor;
  if (direction !== null) {
    if (direction !== 'older' && direction !== 'newer') throw new Error('Invalid transcript direction');
    request.direction = direction;
  }
  if (limit !== null) {
    if (!/^\d+$/u.test(limit)) throw new Error('Invalid transcript page limit');
    const parsed = Number(limit);
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 100) throw new Error('Invalid transcript page limit');
    request.limit = parsed;
  }
  const entry = url.searchParams.get('entry');
  if (entry !== null) request.entryId = entry;
  const format = url.searchParams.get('format');
  if (format !== null) {
    if (format !== 'grouped-v1' && format !== 'items-v1' && format !== 'activity-run-v1')
      throw new Error('Invalid transcript format');
    if (request.entryId !== undefined) throw new Error('Grouped transcript format does not support entryId');
    request.format = format;
  }
  const items = url.searchParams.get('items');
  if (items !== null) {
    if (request.format !== 'items-v1') throw new Error('Transcript items require format=items-v1');
    if (!/^\d+$/u.test(items)) throw new Error('Invalid transcript item count');
    const parsed = Number(items);
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 50) throw new Error('Invalid transcript item count');
    request.items = parsed;
  }
  // An activity run's omitted middle is paged by its "gap.groupCursor", passed as the cursor.
  if (request.format === 'activity-run-v1' && request.cursor === undefined)
    throw new Error('Activity run format requires a cursor');
  return request;
}

/** The admitted host filesystem the folder pickers browse; its `cwd` is the directory the server was launched from. */
export interface HeadlessDirectories {
  files: Pick<FileSystem, 'cwd' | 'listDir' | 'exists'>;
  homeDirectory: string;
}

/** Expands a leading `~` the way a shell would, so typed paths match what the user sees in a terminal. */
export function expandHome(value: string, homeDirectory: string): string {
  if (value === HOME_PREFIX) return homeDirectory;
  return value.startsWith(`${HOME_PREFIX}${path.sep}`) ? path.join(homeDirectory, value.slice(2)) : value;
}

/** Child directories of one folder; undefined when it is missing or unreadable. Symbolic links are not followed. */
async function childDirectories(files: HeadlessDirectories['files'], parent: string): Promise<FileInfo[] | undefined> {
  const listed = await files.listDir(parent, BACKGROUND_CONTEXT);
  return listed.ok ? listed.value.filter((entry) => entry.kind === 'directory') : undefined;
}

/**
 * Validates an add-workspace request. A name alone asks for a new default folder,
 * so it must be safe to use as one folder name.
 */
export function parseWorkspaceAdmission(
  body: unknown,
  homeDirectory: string | undefined,
): HeadlessWorkspaceAdmission | { error: string } {
  if (typeof body !== 'object' || body === null) return { error: 'A workspace root or name is required.' };
  const record = body as Record<string, unknown>;
  if ('kind' in record) return { error: 'Workspace kind is managed by Po.' };
  if (record.root !== undefined && typeof record.root !== 'string')
    return { error: 'The workspace root must be text.' };
  if (record.name !== undefined && typeof record.name !== 'string')
    return { error: 'The workspace name must be text.' };
  if (record.declaration !== undefined && typeof record.declaration !== 'string')
    return { error: 'The workspace declaration must be text.' };
  if (
    record.instructions !== undefined &&
    (typeof record.instructions !== 'string' || record.instructions.length > WORKSPACE_INSTRUCTIONS_MAX_LENGTH)
  )
    return {
      error: `Workspace instructions must be text up to ${String(WORKSPACE_INSTRUCTIONS_MAX_LENGTH)} characters.`,
    };
  const declaration = typeof record.declaration === 'string' ? record.declaration.trim() : undefined;
  // Without an admitted home a `~` path stays relative and is refused below.
  const root =
    typeof record.root === 'string' && record.root.trim() !== ''
      ? homeDirectory === undefined
        ? record.root.trim()
        : expandHome(record.root.trim(), homeDirectory)
      : undefined;
  const name = typeof record.name === 'string' && record.name.trim() !== '' ? record.name.trim() : undefined;
  if (root === undefined && name === undefined) return { error: 'A workspace root or name is required.' };
  if (root !== undefined && !path.isAbsolute(root))
    return { error: `Use a full folder path, such as ~/${root}, or pick a suggestion.` };
  if (
    [name, declaration].some(
      (value) =>
        value !== undefined &&
        (value.length > WORKSPACE_NAME_MAX_LENGTH || !WORKSPACE_NAME_PATTERN.test(value) || value.includes('..')),
    )
  )
    return {
      error: `Workspace names use letters, numbers, spaces, dots, dashes, or underscores (up to ${String(WORKSPACE_NAME_MAX_LENGTH)} characters).`,
    };
  return {
    ...(root === undefined ? {} : { root }),
    ...(name === undefined ? {} : { name }),
    ...(declaration === undefined ? {} : { declaration }),
    ...(typeof record.instructions === 'string' ? { instructions: record.instructions } : {}),
  };
}

export async function directorySuggestions(
  query: string,
  sessions: readonly HeadlessHubSession[],
  { files, homeDirectory }: HeadlessDirectories,
): Promise<string[]> {
  const typed = expandHome(query.trim(), homeDirectory);
  if (typed === '') return [];
  const matches = (value: string): boolean => value.toLowerCase().includes(typed.toLowerCase());
  const known = [...new Set([files.cwd, ...sessions.map((session) => session.cwd)])].filter(matches);
  const candidates = path.isAbsolute(typed)
    ? [typed]
    : typed.includes(path.sep)
      ? [path.resolve(files.cwd, typed)]
      : [path.join(path.dirname(files.cwd), typed), path.join(files.cwd, typed)];
  const completed: string[] = [];
  for (const candidate of candidates) {
    const drilling = typed.endsWith(path.sep);
    const parent = drilling ? candidate : path.dirname(candidate);
    const partial = drilling ? '' : path.basename(candidate).toLowerCase();
    // A missing or unreadable parent simply has no completions.
    const entries = (await childDirectories(files, parent)) ?? [];
    completed.push(
      ...entries
        .filter((entry) => entry.name.toLowerCase().includes(partial))
        .map((entry) => path.join(parent, entry.name)),
    );
  }
  return [...new Set([...known, ...completed.sort((left, right) => left.localeCompare(right))])].slice(
    0,
    DIRECTORY_SUGGESTION_LIMIT,
  );
}

/**
 * Lists the visible child directories of one folder for the workspace folder browser.
 * Resolves undefined for a relative, missing, or unreadable path.
 */
export async function directoryChildren(
  requested: string | null,
  { files, homeDirectory }: HeadlessDirectories,
): Promise<{ path: string; parent?: string; directories: string[] } | undefined> {
  const directory =
    requested === null || requested.trim() === '' ? homeDirectory : expandHome(requested.trim(), homeDirectory);
  if (!path.isAbsolute(directory)) return undefined;
  const resolved = path.resolve(directory);
  const entries = await childDirectories(files, resolved);
  if (entries === undefined) return undefined;
  const directories = entries
    .filter((entry) => !entry.name.startsWith('.'))
    .map((entry) => path.join(resolved, entry.name))
    .sort((left, right) => left.localeCompare(right))
    .slice(0, DIRECTORY_CHILDREN_LIMIT);
  const parent = path.dirname(resolved);
  return { path: resolved, ...(parent === resolved ? {} : { parent }), directories };
}

export const PO_FOLDER_SCAN_DEPTH = 3;
export const PO_FOLDER_SCAN_VISIT_LIMIT = 2000;
export const PO_FOLDER_LIMIT = 20;
export const PO_FOLDER_SKIP = new Set(['node_modules', 'Library']);

/**
 * Folders under home that already hold a `.po` folder, for first-run onboarding.
 * Home itself is skipped: its `.po` is Po's own home, not a workspace.
 */
export async function poFolders({ files, homeDirectory }: HeadlessDirectories): Promise<string[]> {
  // ponytail: a bounded breadth-first walk (depth, visits, results); a deeper or
  // indexed search can replace it if people keep projects further down.
  const found: string[] = [];
  let level = [homeDirectory];
  let visited = 0;
  for (let depth = 1; depth <= PO_FOLDER_SCAN_DEPTH && level.length > 0; depth++) {
    const next: string[] = [];
    for (const parent of level) {
      if (visited++ >= PO_FOLDER_SCAN_VISIT_LIMIT || found.length >= PO_FOLDER_LIMIT) return found;
      // An unreadable folder simply has nothing to offer.
      const entries = (await childDirectories(files, parent)) ?? [];
      for (const entry of entries) {
        if (entry.name.startsWith('.') || PO_FOLDER_SKIP.has(entry.name)) continue;
        const child = path.join(parent, entry.name);
        const marker = await files.exists(path.join(child, '.po'), BACKGROUND_CONTEXT);
        if (marker.ok && marker.value) found.push(child);
        else next.push(child);
      }
    }
    level = next;
  }
  return found.slice(0, PO_FOLDER_LIMIT);
}

export async function readBody(request: CliIncomingRequest, limit = MAX_BODY_BYTES): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes =
      chunk instanceof Uint8Array
        ? chunk
        : typeof chunk === 'string'
          ? utf8Encoder.encode(chunk)
          : ArrayBuffer.isView(chunk)
            ? new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
            : chunk instanceof ArrayBuffer
              ? new Uint8Array(chunk)
              : utf8Encoder.encode(String(chunk));
    size += bytes.byteLength;
    if (size > limit) throw new RequestBodyTooLargeError();
    chunks.push(bytes);
  }
  return concatBytes(chunks, size);
}

export function parseJson(body: Uint8Array): unknown {
  if (body.byteLength === 0) return {};
  return JSON.parse(utf8Decoder.decode(body)) as unknown;
}

const callerSignals = new WeakMap<CliServerResponse, AbortSignal>();

/** All forwarded requests share the HTTP caller's lifetime, including while waiting for dispatch. */
export function callerSignal(response: CliServerResponse): AbortSignal {
  const existing = callerSignals.get(response);
  if (existing) return existing;
  const controller = new AbortController();
  callerSignals.set(response, controller.signal);
  const disconnect = () => {
    if (!response.writableEnded) controller.abort();
  };
  if (response.destroyed) disconnect();
  else response.once('close', disconnect);
  return controller.signal;
}

/** Do not confuse upstream failures with the caller cancelling its own request. */
export function isCallerDisconnect(response: CliServerResponse, error: unknown): boolean {
  if (!response.destroyed || response.errored !== null) return false;
  const signal = callerSignals.get(response);
  if (signal?.aborted && error === signal.reason) return true;
  return error instanceof Error && 'code' in error && error.code === 'ERR_STREAM_PREMATURE_CLOSE';
}

export function webRequest(
  request: CliIncomingRequest,
  url: URL,
  signal?: AbortSignal,
  headlessHttp: CliHeadlessHttpService = cliHost.headlessHttp,
): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
  }
  return new Request(url, {
    method: request.method,
    headers,
    signal,
    ...(request.method === 'GET' || request.method === 'HEAD'
      ? {}
      : {
          body: headlessHttp.requestBodyToWeb(request) as never,
          duplex: 'half' as const,
        }),
  });
}

export async function writeResponse(
  response: CliServerResponse,
  result: Response,
  onChunk?: (bytes: number) => void,
  headlessHttp: CliHeadlessHttpService = cliHost.headlessHttp,
): Promise<void> {
  // Fetch can settle after disconnect or shutdown, before a pipeline owns the body.
  // Do not pipe into that closed destination; cancel the unconsumed web body instead.
  if (response.destroyed || response.writableEnded) {
    await result.body?.cancel();
    return;
  }
  response.writeHead(result.status, Object.fromEntries(result.headers.entries()));
  if (result.body === null) {
    response.end();
    return;
  }
  await headlessHttp.writeWebBody(result.body, response, onChunk);
}
