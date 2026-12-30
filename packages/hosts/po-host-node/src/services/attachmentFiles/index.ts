import { randomUUID } from 'node:crypto';
import type { Dirent } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import type { PoAttachmentFiles, PoAttachmentReadResult } from '@agimon-ai/po-contract';
import { Context, Effect, References } from 'effect';

/** Owner-only because an attachment is whatever the user dropped in. */
const PRIVATE_DIRECTORY_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;

/** A concurrent sweep may already have removed it; anything else is worth seeing. */

function warnSweepFailure(attachmentLogContext: Context.Context<never>, target: string, error: unknown): void {
  if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return;
  Effect.runSyncWith(attachmentLogContext)(
    Effect.logWarning(`Attachment sweep skipped ${target}; the next write retries it.`).pipe(
      Effect.annotateLogs({ target, error: error instanceof Error ? error.message : String(error) }),
    ),
  );
}

/** Best effort: a sweep that cannot read or remove a directory leaves it for the next write. */
async function sweepExpired(context: Context.Context<never>, root: string, cutoff: number): Promise<void> {
  let sessions: Dirent[];
  try {
    sessions = await fs.readdir(root, { withFileTypes: true });
  } catch (error) {
    warnSweepFailure(context, root, error);
    return;
  }
  for (const session of sessions) {
    if (!session.isDirectory()) continue;
    const sessionDirectory = path.join(root, session.name);
    let uploads: Dirent[];
    try {
      uploads = await fs.readdir(sessionDirectory, { withFileTypes: true });
    } catch (error) {
      warnSweepFailure(context, sessionDirectory, error);
      continue;
    }
    for (const upload of uploads) {
      if (!upload.isDirectory()) continue;
      const uploadDirectory = path.join(sessionDirectory, upload.name);
      try {
        if ((await fs.lstat(uploadDirectory)).mtimeMs < cutoff)
          await fs.rm(uploadDirectory, { recursive: true, force: true });
      } catch (error) {
        warnSweepFailure(context, uploadDirectory, error);
      }
    }
  }
}

/** True when `target` is `root` itself or lies below it. */
function within(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

/** One `bytes=` range resolved against `size`: offsets, 'unsatisfiable', or undefined to read whole. */
function parseRange(
  header: string | undefined,
  size: number,
): { start: number; end: number } | 'unsatisfiable' | undefined {
  const match = header === undefined ? null : /^bytes=(\d*)-(\d*)$/u.exec(header.trim());
  if (match === null) return undefined;
  const [, first = '', last = ''] = match;
  if (first === '' && last === '') return undefined;
  if (first === '') {
    const suffix = Number(last);
    if (suffix === 0) return 'unsatisfiable';
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(first);
  const end = last === '' ? size - 1 : Math.min(Number(last), size - 1);
  if (start >= size || end < start) return 'unsatisfiable';
  return { start, end };
}

/** Missing, expired, escaping or symlinked targets all read as absent so a caller cannot probe the disk. */
async function readContained(
  root: string,
  target: string,
  range: string | undefined,
): Promise<PoAttachmentReadResult | undefined> {
  const lexicalRoot = path.resolve(root);
  const candidate = path.resolve(lexicalRoot, target);
  if (!within(lexicalRoot, candidate)) return undefined;
  let handle: fs.FileHandle | undefined;
  try {
    const link = await fs.lstat(candidate);
    if (!link.isFile()) return undefined;
    const [realRoot, realTarget] = await Promise.all([fs.realpath(lexicalRoot), fs.realpath(candidate)]);
    // A symlinked folder on the way would resolve elsewhere; only the literal path below the real root is served.
    if (!within(realRoot, realTarget) || path.relative(realRoot, realTarget) !== path.relative(lexicalRoot, candidate))
      return undefined;
    handle = await fs.open(realTarget, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const stats = await handle.stat();
    if (!stats.isFile()) return undefined;
    const size = stats.size;
    const requested = parseRange(range, size);
    if (requested === 'unsatisfiable') return { status: 416, bytes: new Uint8Array(), size };
    const start = requested?.start ?? 0;
    const length = requested === undefined ? size : requested.end - requested.start + 1;
    const bytes = new Uint8Array(length);
    let offset = 0;
    while (offset < length) {
      const { bytesRead } = await handle.read(bytes, offset, length - offset, start + offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const served = offset === length ? bytes : bytes.subarray(0, offset);
    return requested === undefined
      ? { status: 200, bytes: served, size }
      : { status: 206, bytes: served, size, range: { start, end: start + served.byteLength - 1 } };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP') return undefined;
    throw error instanceof Error ? error : new Error('The attachment could not be read.', { cause: error });
  } finally {
    await handle?.close();
  }
}

/** This host's disk: one random owner-only folder per upload keeps same-named files apart. */
export const makeNodeAttachmentFiles = (context: Context.Context<never>): PoAttachmentFiles => ({
  async store(root, name, bytes, retentionMs) {
    await fs.mkdir(root, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });
    await sweepExpired(context, path.dirname(root), Date.now() - retentionMs);
    const directory = path.join(root, randomUUID());
    await fs.mkdir(directory, { mode: PRIVATE_DIRECTORY_MODE });
    const target = path.join(directory, name);
    const temporary = path.join(directory, `.${randomUUID()}.tmp`);
    try {
      await fs.writeFile(temporary, bytes, { mode: PRIVATE_FILE_MODE, flag: 'wx' });
      await fs.rename(temporary, target);
    } catch (error) {
      await fs.rm(directory, { recursive: true, force: true });
      throw error instanceof Error ? error : new Error('The attachment could not be stored.', { cause: error });
    }
    return target;
  },
  read: readContained,
});
export const nodeAttachmentFiles = makeNodeAttachmentFiles(Context.make(References.MinimumLogLevel, 'Info'));
