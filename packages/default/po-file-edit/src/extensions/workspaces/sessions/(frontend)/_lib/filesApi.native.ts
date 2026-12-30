import { t } from '@agimon-ai/po-core/native';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/native';

import { api } from '../../../../../../generated/client.native';
import {
  type FileEditsDetailView,
  type FileEditsPreviewView,
  PATH_QUERY_PARAM,
} from '../../../../../types/fileEditsApi';

/**
 * The page's half of this package's session API: one file's history, the
 * manual save, and the deletion.
 *
 * These are adapters now, not a transport. The generated client owns the URL
 * and the sealed transport with it, so nothing here spells a route or reaches
 * for `fetch`. What stays is this package's own vocabulary: which refusals the
 * reader is shown, and the stale-save contract the editor depends on.
 *
 * Sealing still matters and still happens, one layer down. What travels here is
 * file contents in both directions, which is the worst thing in the cockpit to
 * hand a tunnel's relay in the clear.
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Where a file's raw bytes are served from, for the ones the page shows rather
 * than edits.
 *
 * This is the host's route, not this package's, which is why the route table
 * marks it `host: true` and it lands beside the session rather than under
 * `/plugins`. The cockpit already serves any file under a session's working
 * directory, and that route carries the traversal guard, the size cap and the
 * content-type mapping. A second one here would duplicate a security boundary
 * to avoid duplicating a URL, which is the wrong way round.
 */
export function sessionFileUrl(sessionId: string, relPath: string): string {
  return api.session(sessionId).file.url({ query: { [PATH_QUERY_PARAM]: relPath } });
}

/** The message a reader is shown: the route's own words, or why there were none. */
function messageOf(result: { status: number; error: string }): string {
  if (result.status === 0) return t('fileEdit.error.unreachable', 'The session is unreachable.');
  return result.error === ''
    ? t('fileEdit.error.status', 'The session answered {status}.', { status: result.status })
    : result.error;
}

export type FetchDetailResult = { ok: true; detail: FileEditsDetailView } | { ok: false; error: string };

export async function fetchFileDetail(sessionId: string, filePath: string): Promise<FetchDetailResult> {
  const result = await api.session(sessionId).detail({ query: { [PATH_QUERY_PARAM]: filePath } });
  if (!result.ok) return { ok: false, error: messageOf(result) };
  if (!isRecord(result.data))
    return { ok: false, error: t('fileEdit.error.noDetail', 'The session answered with no detail.') };
  return { ok: true, detail: result.data };
}

/** `status` 403 is a permission limit the person can read about, not a failure to retry. */
export type FetchPreviewResult =
  | { ok: true; preview: FileEditsPreviewView }
  | { ok: false; error: string; status?: number };

/** One file the session never changed, read only; the route bounds it to the working directory. */
export async function fetchFilePreview(sessionId: string, filePath: string): Promise<FetchPreviewResult> {
  const result = await api.session(sessionId).preview({ query: { [PATH_QUERY_PARAM]: filePath } });
  if (!result.ok) return { ok: false, error: messageOf(result), status: result.status };
  if (!isRecord(result.data))
    return { ok: false, error: t('fileEdit.error.noFile', 'The session answered with no file.') };
  return { ok: true, preview: result.data };
}

export type SaveResult =
  | { ok: true; hash: string }
  /** The file moved under the editor; `hash` is what it holds now. */
  | { ok: false; stale: true; error: string; hash?: string }
  | { ok: false; stale: false; error: string };

export async function saveFileContent(
  sessionId: string,
  filePath: string,
  expectedHash: string,
  content: string,
): Promise<SaveResult> {
  const result = await api.session(sessionId).save({ body: { path: filePath, expectedHash, content } });
  // The agent runs in the same working directory, so it can rewrite the file
  // while a reader is still editing it. A moved hash is the one refusal the
  // editor recovers from, so it is read before the generic failure.
  if (result.status === 409) {
    const data = result.ok ? undefined : result.data;
    const hash = isRecord(data) && typeof data.hash === 'string' ? data.hash : undefined;
    return {
      ok: false,
      stale: true,
      error: result.ok ? t('fileEdit.error.changed', 'The file changed since it was opened.') : messageOf(result),
      ...(hash === undefined ? {} : { hash }),
    };
  }
  if (!result.ok) return { ok: false, stale: false, error: messageOf(result) };
  return { ok: true, hash: isRecord(result.data) && typeof result.data.hash === 'string' ? result.data.hash : '' };
}

/** What a bounded read of a file's first byte says about whether it exists. */
export type FileProbe = 'exists' | 'missing';

const PROBES_IN_FLIGHT = 20;
const PROBES_PER_SESSION = 200;

const probeCache = new Map<string, Map<string, FileProbe | 'pending'>>();
const probeQueue: (() => Promise<void>)[] = [];
const probeListeners = new Set<() => void>();
const probeVersions = new Map<string, number>();
const probeRunning = { count: 0 };

/**
 * Asks the host's file route for one byte of a file, which answers whether it
 * exists without reading it. HEAD is refused there, so this is a ranged GET.
 * 200, 206 and 416 mean the file is there; anything else, a 403 or 404 or an
 * unreachable session, leaves the reference as plain text.
 */
export async function probeSessionFile(sessionId: string, relPath: string): Promise<FileProbe> {
  try {
    const result = await api.session(sessionId).file({
      query: { [PATH_QUERY_PARAM]: relPath },
      headers: { Range: 'bytes=0-0' },
    });
    void result.response?.body?.cancel().catch(() => undefined);
    return result.status === 200 || result.status === 206 || result.status === 416 ? 'exists' : 'missing';
  } catch {
    return 'missing';
  }
}

function pumpProbes(): void {
  while (probeRunning.count < PROBES_IN_FLIGHT && probeQueue.length > 0) {
    const next = probeQueue.shift()!;
    probeRunning.count += 1;
    void next().finally(() => {
      probeRunning.count -= 1;
      pumpProbes();
    });
  }
}

/**
 * The cached answer for one path, starting a probe when there is none yet.
 * Undefined while it runs or once the session has spent its probe budget.
 */
export function cachedFileProbe(sessionId: string, relPath: string): FileProbe | undefined {
  let session = probeCache.get(sessionId);
  const known = session?.get(relPath);
  if (known !== undefined) return known === 'pending' ? undefined : known;
  if (session === undefined) {
    session = new Map();
    probeCache.set(sessionId, session);
  }
  if (session.size >= PROBES_PER_SESSION) return undefined;
  const entries = session;
  entries.set(relPath, 'pending');
  probeQueue.push(async () => {
    const answer = await probeSessionFile(sessionId, relPath);
    if (probeCache.get(sessionId) !== entries) return;
    entries.set(relPath, answer);
    probeVersions.set(sessionId, (probeVersions.get(sessionId) ?? 0) + 1);
    for (const listener of Array.from(probeListeners)) listener();
  });
  pumpProbes();
  return undefined;
}

/** Bumped each time a probe for the session settles, for a fingerprint to fold in. */
export function fileProbeVersion(sessionId: string): number {
  return probeVersions.get(sessionId) ?? 0;
}

export function subscribeFileProbes(listener: () => void): () => void {
  probeListeners.add(listener);
  return () => probeListeners.delete(listener);
}

/** Forgets every cached answer; tests and a host reset use it. */
export function resetFileProbes(): void {
  probeCache.clear();
  probeVersions.clear();
  probeQueue.length = 0;
}

export type DeleteResult = { ok: true } | { ok: false; error: string };

/**
 * Removes the file from disk.
 *
 * The route takes only a path, with no hash to prove the reader saw what is
 * there now: a deletion discards the file whatever it holds, so a staleness
 * check would guard nothing. The confirmation in front of it is the guard.
 */
export async function deleteFile(sessionId: string, filePath: string): Promise<DeleteResult> {
  const result = await api.session(sessionId).remove({ query: { [PATH_QUERY_PARAM]: filePath } });
  return result.ok ? { ok: true } : { ok: false, error: messageOf(result) };
}

/** Binds a save to this package's guarded sealed route and one file version. */
export async function prepareFileSave(
  sessionId: string,
  path: string,
  signal: AbortSignal,
): Promise<Parameters<NonNullable<WebPluginSlotProps['nativeSaveFile']>>[0]> {
  const load = async (headers: Record<string, string>, signal: AbortSignal): Promise<Response> => {
    if (signal.aborted) throw new Error(t('fileEdit.error.cancelled', 'Download cancelled.'));
    const result = await api.session(sessionId).file({ query: { path }, headers, signal });
    if (!result.ok && result.status !== 416)
      throw new Error(result.error || t('fileEdit.error.read', 'File could not be read.'));
    if (!result.response) throw new Error(t('fileEdit.error.read', 'File could not be read.'));
    return result.response;
  };
  const probe = await load({ Range: 'bytes=0-0' }, signal);
  if (signal.aborted) throw new Error(t('fileEdit.error.cancelled', 'Download cancelled.'));
  const range = /^bytes 0-0\/(\d+)$/u.exec(probe.headers.get('content-range') ?? '');
  const empty =
    (probe.status === 416 && probe.headers.get('content-range') === 'bytes */0') ||
    (probe.status === 200 && probe.headers.get('content-length') === '0');
  if (!empty && (probe.status !== 206 || !range))
    throw new Error(t('fileEdit.error.bounded', 'The file does not support bounded downloads.'));
  const size = empty ? 0 : Number(range![1]);
  if (!Number.isSafeInteger(size) || size < 0) throw new Error(t('fileEdit.error.size', 'Invalid file size.'));
  const probeBytes = await probe.arrayBuffer();
  if (probeBytes.byteLength !== (empty ? 0 : 1))
    throw new Error(t('fileEdit.error.response', 'Invalid file response.'));
  const version = probe.headers.get('etag');
  if (!version) throw new Error(t('fileEdit.error.validator', 'The file has no version validator.'));
  return {
    name: path.split(/[\\/]/u).at(-1) ?? '',
    mimeType: probe.headers.get('content-type')?.split(';')[0]?.trim() || 'application/octet-stream',
    size,
    signal,
    read: async (offset, count, signal) => {
      if (
        !Number.isSafeInteger(offset) ||
        !Number.isSafeInteger(count) ||
        offset < 0 ||
        count < 1 ||
        count > 1024 * 1024 ||
        offset + count > size
      )
        throw new Error(t('fileEdit.error.range', 'Invalid download range.'));
      const end = offset + count - 1;
      const response = await load({ Range: `bytes=${offset}-${end}`, 'If-Match': version }, signal);
      if (signal.aborted) throw new Error(t('fileEdit.error.cancelled', 'Download cancelled.'));
      if (
        response.status !== 206 ||
        response.headers.get('etag') !== version ||
        response.headers.get('content-range') !== `bytes ${offset}-${end}/${size}`
      )
        throw new Error(t('fileEdit.error.rangeChanged', 'The file changed or its range response is invalid.'));
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (signal.aborted) throw new Error(t('fileEdit.error.cancelled', 'Download cancelled.'));
      if (bytes.byteLength !== count)
        throw new Error(t('fileEdit.error.incomplete', 'The file response is incomplete.'));
      return bytes;
    },
  };
}
