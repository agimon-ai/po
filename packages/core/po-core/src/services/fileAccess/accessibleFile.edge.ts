import { BACKGROUND_CONTEXT, withAbortSignal } from '@agimon-ai/po-contract/context';

import { INVALID_PATH, isInside, NOT_FOUND, OUTSIDE_ROOTS, planAccessibleRead, refusal, served } from './core';
import type { ReadAccessibleFileInput } from './type';

/**
 * Reads one file under an open folder through the session's file system, which is the only file system an
 * edge host has. It serves what the Node reader serves: the folders a session may open, byte ranges, a pinned
 * version, the size limit and 412 when the file moves under the read. Both the file and each root are
 * canonicalized first, so a link inside an open folder cannot reach outside it.
 *
 * The version is the file's size and modification time: this file system reports no inode or change time.
 * A cancelled request ends the read with the signal's reason, which the API dispatcher answers with 499.
 */
export async function readAccessibleFile(input: ReadAccessibleFileInput): Promise<Response> {
  const { hostPath: path, filesystem, signal, range, expectedVersion } = input;
  if (!filesystem) throw new Error('Reading session files on this host needs the session file system.');
  if (!input.path || input.path.includes('\0')) return refusal(400, INVALID_PATH);
  const context = signal ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT;
  const target = await filesystem.canonicalPath(path.resolve(input.cwd, input.path), context);
  if (!target.ok) {
    signal?.throwIfAborted();
    return refusal(404, NOT_FOUND);
  }
  const filePath = target.value;
  // A root that no longer exists opens nothing.
  const roots = await Promise.all(
    input.roots.map(async (root) => {
      const canonical = await filesystem.canonicalPath(root, context);
      return canonical.ok ? canonical.value : undefined;
    }),
  );
  signal?.throwIfAborted();
  if (!roots.some((root) => root !== undefined && isInside(root, filePath, path))) return refusal(403, OUTSIDE_ROOTS);
  const opened = await filesystem.openBinaryReader(filePath, undefined, context);
  if (!opened.ok) {
    signal?.throwIfAborted();
    return refusal(404, NOT_FOUND);
  }
  const reader = opened.value;
  try {
    const info = await reader.info(context);
    if (!info.ok) {
      signal?.throwIfAborted();
      return refusal(404, NOT_FOUND);
    }
    if (info.value.kind !== 'file') return refusal(404, NOT_FOUND);
    const plan = planAccessibleRead({
      path,
      filePath,
      size: info.value.size,
      version: `"${info.value.size}-${info.value.mtimeMs}"`,
      ...(range === undefined ? {} : { range }),
      ...(expectedVersion === undefined ? {} : { expectedVersion }),
    });
    if (plan.refusal) return plan.refusal;
    let bytes: Uint8Array = new Uint8Array(0);
    if (plan.length > 0) {
      const part = await reader.read(plan.start, plan.length, context);
      if (!part.ok) {
        signal?.throwIfAborted();
        throw part.error;
      }
      // Fewer bytes than the file's size promised: it shrank after it was opened.
      if (part.value.byteLength !== plan.length) return new Response(null, { status: 412, headers: plan.headers });
      bytes = part.value;
    }
    // An open reader may hold the bytes it opened with, so ask the file system what the path names now.
    const after = await filesystem.fileInfo(filePath, context);
    if (!after.ok) {
      signal?.throwIfAborted();
      return new Response(null, { status: 412, headers: plan.headers });
    }
    if (after.value.size !== info.value.size || after.value.mtimeMs !== info.value.mtimeMs)
      return new Response(null, { status: 412, headers: plan.headers });
    return served(plan, bytes);
  } finally {
    await reader.close(BACKGROUND_CONTEXT);
  }
}
