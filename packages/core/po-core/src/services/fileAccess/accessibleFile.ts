import type { PoLocalFileHandle } from '@agimon-ai/po-contract';

import { INVALID_PATH, isInside, NOT_FOUND, OUTSIDE_ROOTS, planAccessibleRead, refusal, served } from './core';
import type { ReadAccessibleFileInput } from './type';

/**
 * Reads one file under an open folder, with byte ranges and a version the reader can pin. A relative
 * path resolves against `cwd`. Both the file and each root are resolved through symlinks first, so a
 * link inside an open folder cannot reach outside it.
 */
export async function readAccessibleFile(input: ReadAccessibleFileInput): Promise<Response> {
  const { hostPath: path, localFiles: fs, range, expectedVersion } = input;
  if (!fs) throw new Error('Reading session files on this host needs its local disk.');
  if (!input.path || input.path.includes('\0')) return refusal(400, INVALID_PATH);
  let filePath: string;
  try {
    filePath = await fs.realpath(path.resolve(input.cwd, input.path));
  } catch {
    return refusal(404, NOT_FOUND);
  }
  // A root that no longer exists opens nothing.
  const roots = await Promise.all(input.roots.map((root) => fs.realpath(root).catch(() => undefined)));
  if (!roots.some((root) => root !== undefined && isInside(root, filePath, path))) return refusal(403, OUTSIDE_ROOTS);
  let handle: PoLocalFileHandle;
  try {
    handle = await fs.open(filePath);
  } catch {
    return refusal(404, NOT_FOUND);
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return refusal(404, NOT_FOUND);
    const plan = planAccessibleRead({
      path,
      filePath,
      size: stat.size,
      version: `"${stat.dev}-${stat.ino}-${stat.size}-${stat.mtimeMs}-${stat.ctimeMs}"`,
      ...(range === undefined ? {} : { range }),
      ...(expectedVersion === undefined ? {} : { expectedVersion }),
    });
    if (plan.refusal) return plan.refusal;
    const bytes = new Uint8Array(plan.length);
    let read = 0;
    while (read < bytes.length) {
      const part = await handle.read(bytes, read, bytes.length - read, plan.start + read);
      if (part.bytesRead === 0) return new Response(null, { status: 412, headers: plan.headers });
      read += part.bytesRead;
    }
    const after = await handle.stat();
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs)
      return new Response(null, { status: 412, headers: plan.headers });
    return served(plan, bytes);
  } finally {
    await handle.close();
  }
}
