import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { PO_GUARDED_FILES_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect, Option, Path, Result } from 'effect';
import { Base64 } from 'effect/encoding';

import { IMAGE_ARTIFACT_CHUNK_BYTES, MAX_REFERENCE_BYTES, PNG_SIGNATURE } from '../../constants/imagegen';
import { ImageArtifactError } from '../../dataTypes/imageArtifactErrors';
import { ImageIoError } from '../../dataTypes/imageIoErrors';
import type { ImageArtifactChunkRequest, ImageArtifactMetadata } from '../../types/imageArtifacts';
import { fileContext, fileIo, imageFs, imageIo, imageSha256 } from '../imageIo';

const sanitize = Effect.fnUntraced(function* (value: string) {
  const safe = value.replace(/[^A-Za-z0-9_-]/gu, '_') || 'generated_image';
  return safe.length <= 128
    ? safe
    : `${safe.slice(0, 96)}_${(yield* imageSha256(new TextEncoder().encode(value))).slice(0, 24)}`;
});
const MAX_DIRECTORY_ENTRIES = 10000;
const DIR_PAGE_SIZE = 256;

export function imageArtifactIdForCall(toolCallId: string) {
  return sanitize(toolCallId);
}

const sessionDirectory = Effect.fnUntraced(
  function* (home: string, sessionId: string, temporaryDirectory?: string) {
    if (!/^[A-Za-z0-9_-]+$/u.test(sessionId))
      return yield* Effect.fail(new ImageArtifactError({ message: 'Invalid session identity.' }));
    const paths = yield* Path.Path;
    const fs = yield* imageFs;
    const context = fileContext();
    const root = temporaryDirectory
      ? paths.resolve(temporaryDirectory)
      : paths.resolve(yield* fileIo(() => fs.canonicalPath(home, context)), 'generated_images');
    const directory = temporaryDirectory ? paths.join(root, 'images') : paths.join(root, sessionId);
    for (const path of [root, directory]) {
      const info = yield* fileIo(() => fs.fileInfo(path, context));
      if (info.kind !== 'directory' || (yield* fileIo(() => fs.canonicalPath(path, context))) !== path)
        return yield* Effect.fail(new ImageArtifactError({ message: 'Unsafe image directory.' }));
    }
    return directory;
  },
  Effect.catchIf(isMissing, () => Effect.succeed(null)),
);
function isMissing(error: Error) {
  return 'code' in error && (error.code === 'ENOENT' || error.code === 'not_found');
}
const inspectArtifact = Effect.fnUntraced(function* (
  directory: string,
  id: string,
  includeData: boolean,
  signal?: AbortSignal,
) {
  if (signal?.aborted) return yield* Effect.fail(new ImageIoError({ message: 'Image operation cancelled.' }));
  if (!/^[A-Za-z0-9_-]{1,128}$/u.test(id))
    return yield* Effect.fail(new ImageArtifactError({ message: 'Invalid image identity.' }));
  const path = (yield* Path.Path).join(directory, id + '.png');
  const fs = yield* imageFs;
  const context = fileContext(signal);
  const info = yield* fileIo(() => fs.fileInfo(path, context));
  if (info.kind !== 'file')
    return yield* Effect.fail(new ImageArtifactError({ message: 'Image is not a regular file.' }));
  const guardedFiles = yield* Effect.serviceOption(PO_GUARDED_FILES_CONTRACT);
  if (Option.isSome(guardedFiles)) {
    const file = yield* Effect.acquireRelease(
      imageIo(() => guardedFiles.value.open(path)),
      (file) => Effect.promise(() => file.close()),
    );
    const stat = yield* imageIo(() => file.stat());
    if (!stat.isFile() || (yield* fileIo(() => fs.canonicalPath(path, context))) !== path)
      return yield* Effect.fail(new ImageArtifactError({ message: 'Image changed during access.' }));
    if (stat.size < PNG_SIGNATURE.length || stat.size > MAX_REFERENCE_BYTES)
      return yield* Effect.fail(new ImageArtifactError({ message: 'Image exceeds the size limit or is empty.' }));
    const signature = new Uint8Array(PNG_SIGNATURE.length);
    yield* imageIo(() => file.read(signature, 0, signature.length, 0));
    if (!PNG_SIGNATURE.every((byte, index) => signature[index] === byte))
      return yield* Effect.fail(new ImageArtifactError({ message: 'Image is not a PNG.' }));
    const metadata: ImageArtifactMetadata = {
      id,
      createdAt: new Date(stat.mtimeMs).toISOString(),
      byteLength: stat.size,
    };
    if (!includeData) return { metadata, path, data: undefined };
    // Read only the admitted length, even if another process grows the file.
    const data = new Uint8Array(stat.size);
    let offset = 0;
    while (offset < data.length) {
      if (signal?.aborted) return yield* Effect.fail(new ImageIoError({ message: 'Image operation cancelled.' }));
      const read = yield* imageIo(() => file.read(data, offset, data.length - offset, offset));
      if (!read.bytesRead)
        return yield* Effect.fail(new ImageArtifactError({ message: 'Image changed during access.' }));
      offset += read.bytesRead;
    }
    const after = yield* imageIo(() => file.stat());
    if (
      after.size !== stat.size ||
      after.mtimeMs !== stat.mtimeMs ||
      !PNG_SIGNATURE.every((byte, index) => data[index] === byte)
    )
      return yield* Effect.fail(new ImageArtifactError({ message: 'Image changed during access.' }));
    return { metadata, path, data };
  }
  const file = yield* Effect.acquireRelease(
    fileIo(() => fs.openBinaryReader(path, { noFollow: true }, context)),
    (file) => Effect.promise(() => file.close(BACKGROUND_CONTEXT)),
  );
  const stat = yield* fileIo(() => file.info(context));
  if (stat.kind !== 'file' || (yield* fileIo(() => fs.canonicalPath(path, context))) !== path)
    return yield* Effect.fail(new ImageArtifactError({ message: 'Image changed during access.' }));
  if (stat.size < PNG_SIGNATURE.length || stat.size > MAX_REFERENCE_BYTES)
    return yield* Effect.fail(new ImageArtifactError({ message: 'Image exceeds the size limit or is empty.' }));
  const signature = yield* fileIo(() => file.read(0, PNG_SIGNATURE.length, context));
  if (signature.byteLength < PNG_SIGNATURE.length || !PNG_SIGNATURE.every((byte, index) => signature[index] === byte))
    return yield* Effect.fail(new ImageArtifactError({ message: 'Image is not a PNG.' }));
  const metadata: ImageArtifactMetadata = {
    id,
    createdAt: new Date(stat.mtimeMs).toISOString(),
    byteLength: stat.size,
  };
  if (!includeData) return { metadata, path, data: undefined };
  // Read only the admitted length, even if another process grows the file.
  const data = new Uint8Array(stat.size);
  let offset = 0;
  while (offset < data.length) {
    if (signal?.aborted) return yield* Effect.fail(new ImageIoError({ message: 'Image operation cancelled.' }));
    const chunk = yield* fileIo(() => file.read(offset, data.length - offset, context));
    if (!chunk.byteLength)
      return yield* Effect.fail(new ImageArtifactError({ message: 'Image changed during access.' }));
    data.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const after = yield* fileIo(() => file.info(context));
  if (
    after.size !== stat.size ||
    after.mtimeMs !== stat.mtimeMs ||
    !PNG_SIGNATURE.every((byte, index) => data[index] === byte)
  )
    return yield* Effect.fail(new ImageArtifactError({ message: 'Image changed during access.' }));
  return { metadata, path, data };
}, Effect.scoped);

export const listImageArtifacts = Effect.fnUntraced(function* (
  home: string,
  sessionId: string,
  limit = 6,
  cursor = 0,
  signal?: AbortSignal,
  temporaryDirectory?: string,
) {
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 24 ||
    !Number.isInteger(cursor) ||
    cursor < 0 ||
    cursor > MAX_DIRECTORY_ENTRIES
  )
    return yield* Effect.fail(new ImageArtifactError({ message: 'Invalid image page.' }));
  const fs = yield* imageFs;
  const context = fileContext(signal);
  const directories = temporaryDirectory
    ? [yield* sessionDirectory(home, sessionId, temporaryDirectory), yield* sessionDirectory(home, sessionId)]
    : [yield* sessionDirectory(home, sessionId)];
  const items: ImageArtifactMetadata[] = [];
  const seen = new Set<string>();
  let count = 0;
  for (const directory of directories) {
    if (!directory) continue;
    const reader = yield* Effect.acquireRelease(
      fileIo(() => fs.openDirReader(directory, context)),
      (dir) => Effect.promise(() => dir.close(BACKGROUND_CONTEXT)),
    );
    const ids: string[] = [];
    while (true) {
      const page = yield* fileIo(() => reader.next(DIR_PAGE_SIZE, context));
      for (const entry of page.entries) {
        if (++count > MAX_DIRECTORY_ENTRIES)
          return yield* Effect.fail(new ImageArtifactError({ message: 'Image directory exceeds the listing limit.' }));
        if (entry.kind === 'file' && /^[A-Za-z0-9_-]{1,128}\.png$/u.test(entry.name)) ids.push(entry.name.slice(0, -4));
      }
      if (page.done) break;
    }
    // Keep each descriptor scoped to one inspection, not the whole page.
    const inspected = yield* Effect.forEach(
      ids,
      (id) =>
        inspectArtifact(directory, id, false, signal).pipe(
          Effect.catchIf(
            (error) => error instanceof ImageArtifactError || isMissing(error),
            () => Effect.undefined,
          ),
        ),
      { concurrency: 8 },
    );
    for (const item of inspected) {
      if (!item || seen.has(item.metadata.id)) continue;
      seen.add(item.metadata.id);
      items.push(item.metadata);
    }
  }
  items.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
  return {
    sessionId,
    items: items.slice(cursor, cursor + limit),
    nextCursor: cursor + limit < items.length ? String(cursor + limit) : null,
  };
}, Effect.scoped);

export const readImageArtifact = Effect.fnUntraced(function* (
  home: string,
  sessionId: string,
  id: string,
  signal?: AbortSignal,
  temporaryDirectory?: string,
  chunk?: ImageArtifactChunkRequest,
) {
  for (const base of temporaryDirectory ? [temporaryDirectory, undefined] : [undefined]) {
    const directory = yield* sessionDirectory(home, sessionId, base);
    if (!directory) continue;
    const artifact = yield* inspectArtifact(directory, id, true, signal).pipe(
      Effect.catchIf(isMissing, () => Effect.undefined),
    );
    if (!artifact) continue;
    const { metadata, path, data } = artifact;
    if (!data) return yield* Effect.fail(new ImageArtifactError({ message: 'Image data unavailable.' }));
    const sourceSha256 = yield* imageSha256(data);
    if (
      chunk &&
      (!Number.isSafeInteger(chunk.offset) ||
        chunk.offset < 0 ||
        chunk.offset >= data.length ||
        chunk.offset % 3 !== 0 ||
        !Number.isSafeInteger(chunk.count) ||
        chunk.count < 3 ||
        chunk.count > IMAGE_ARTIFACT_CHUNK_BYTES ||
        chunk.count % 3 !== 0 ||
        (chunk.offset > 0 && !chunk.sourceSha256) ||
        (chunk.sourceSha256 !== undefined && chunk.sourceSha256 !== sourceSha256))
    )
      return yield* Effect.fail(new ImageArtifactError({ message: 'Invalid image chunk or changed image version.' }));
    if (signal?.aborted) return yield* Effect.fail(new ImageIoError({ message: 'Image operation cancelled.' }));
    // ponytail: each chunk re-verifies the entire admitted <=20 MiB file. Upgrade to
    // descriptor-backed ranges if this bounded repeated verification becomes costly.
    const bytes = chunk ? data.subarray(chunk.offset, chunk.offset + chunk.count) : data;
    return {
      ...metadata,
      sessionId,
      originalPath: path,
      sourceSha256,
      ...(chunk ? { offset: chunk.offset } : {}),
      data: Base64.encode(bytes),
      mimeType: 'image/png' as const,
    };
  }
  return yield* Effect.fail(new ImageArtifactError({ message: 'Image not found.' }));
});

/** Where a session's generated images are written: its temp folder when it has one, else under the Po home. */
export const imageArtifactDirectory = Effect.fnUntraced(function* (
  paths: Path.Path,
  home: string,
  sessionId: string,
  temporaryDirectory?: string,
) {
  return temporaryDirectory
    ? paths.join(temporaryDirectory, 'images')
    : paths.join(home, 'generated_images', yield* sanitize(sessionId));
});
/** Short readable slug of a prompt, used to name the artifact copy. */
export function imageArtifactLabel(prompt: string): string {
  return prompt
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 48)
    .replace(/-+$/u, '');
}

export const saveImageArtifact = Effect.fnUntraced(function* (
  home: string,
  sessionId: string,
  callId: string,
  data: string,
  signal?: AbortSignal,
  temporaryDirectory?: string,
  prompt?: string,
) {
  if (signal?.aborted) return yield* Effect.fail(new ImageIoError({ message: 'Image operation cancelled.' }));
  const safeSessionId = yield* sanitize(sessionId);
  const safeCallId = yield* imageArtifactIdForCall(callId);
  const paths = yield* Path.Path;
  const fs = yield* imageFs;
  const context = fileContext(signal);
  if (!fs.writeFileWithOptions)
    return yield* Effect.fail(
      new ImageIoError({ message: 'Host file system does not support exclusive image creation.' }),
    );
  const directory = yield* imageArtifactDirectory(paths, home, safeSessionId, temporaryDirectory);
  const path = paths.join(directory, `${safeCallId}.png`);
  yield* fileIo(() => fs.createDir(directory, { recursive: true, mode: 0o700 }, context));
  yield* sessionDirectory(home, safeSessionId, temporaryDirectory);
  if (signal?.aborted) return yield* Effect.fail(new ImageIoError({ message: 'Image operation cancelled.' }));
  const bytes = Result.getOrThrow(Base64.decode(data));
  const written = yield* Effect.result(
    Effect.uninterruptible(fileIo(() => fs.writeFileWithOptions!(path, bytes, { flag: 'wx', mode: 0o600 }, context))),
  );
  if (Result.isFailure(written)) {
    if (written.failure.code !== 'EEXIST')
      yield* Effect.ignore(fileIo(() => fs.remove(path, { force: true }, BACKGROUND_CONTEXT)));
    return yield* Effect.fail(written.failure);
  }
  const label = prompt ? imageArtifactLabel(prompt) : '';
  // Optional naming hint for the artifact copy; promotion falls back to `image` without it.
  if (label)
    yield* Effect.ignore(
      fileIo(() =>
        fs.writeFileWithOptions!(paths.join(directory, `${safeCallId}.txt`), label, { mode: 0o600 }, context),
      ),
    );
  return path;
});
