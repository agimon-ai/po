import {
  BACKGROUND_CONTEXT,
  getOrThrow,
  readBoundedFile,
  withAbortSignal,
  type FileSystem,
} from '@agimon-ai/po-core/platform';
import { Effect, Path, Semaphore } from 'effect';

import { MAX_REFERENCE_BYTES, PNG_SIGNATURE } from '../../constants/imagegen';
import { ImageIoError } from '../../dataTypes/imageIoErrors';
import { checked, imageIo, imageSha256 } from '../imageIo';
import type { ImagePromotionBinding } from './type';

/** One queue per mounted owner. HTTP callers can select an image identity, never a filesystem location. */
export function createImagePromotion(
  home: string,
  sessionId: string,
  environment: Readonly<Record<string, string | undefined>>,
  binding: () => ImagePromotionBinding | undefined,
  mountSignal: AbortSignal,
) {
  const gate = Semaphore.makeUnsafe(1);
  return (id: string, requestSignal: AbortSignal) =>
    gate.withPermit(
      Effect.gen(function* () {
        if (!/^[A-Za-z0-9_-]{1,128}$/u.test(id) || !/^[A-Za-z0-9_-]+$/u.test(sessionId))
          return yield* Effect.fail(new ImageIoError({ message: 'Invalid image identity.' }));
        const active = binding();
        if (!active) return yield* Effect.fail(new ImageIoError({ message: 'Image artifact storage is unavailable.' }));
        const signal = AbortSignal.any([requestSignal, mountSignal, active.signal]);
        const context = withAbortSignal(signal, BACKGROUND_CONTEXT);
        const { fs, storage } = active;
        const paths = yield* Path.Path;
        const check = checked(() => {
          signal.throwIfAborted();
          if (binding() !== active) throw new Error('Image artifact storage changed. Retry the image copy.');
        });
        yield* check;
        const root = yield* imageIo(() => storage.rootForSession(sessionId, environment));
        yield* check;
        if (!root) return yield* Effect.fail(new ImageIoError({ message: 'Session artifacts are unavailable.' }));
        const safeDirectory = Effect.fnUntraced(function* (path: string) {
          const absolute = paths.resolve(path);
          const info = yield* imageIo(async () => getOrThrow(await fs.fileInfo(absolute, context)));
          if (
            info.kind !== 'directory' ||
            (yield* imageIo(async () => getOrThrow(await fs.canonicalPath(absolute, context)))) !== absolute
          )
            return yield* Effect.fail(new ImageIoError({ message: 'Unsafe image directory.' }));
          return absolute;
        });
        yield* safeDirectory(root);
        const candidates = environment.PO_SESSION_TEMP_DIR
          ? [paths.join(environment.PO_SESSION_TEMP_DIR, 'images'), paths.join(home, 'generated_images', sessionId)]
          : [paths.join(home, 'generated_images', sessionId)];
        let bytes: Uint8Array | undefined;
        let label = 'image';
        for (const candidate of candidates) {
          const info = yield* imageIo(() => fs.fileInfo(candidate, context));
          if (!info.ok && info.error.code === 'not_found') continue;
          yield* checked(() => getOrThrow(info));
          yield* safeDirectory(candidate);
          const path = paths.join(candidate, `${id}.png`);
          const leaf = yield* imageIo(() => fs.fileInfo(path, context));
          if (!leaf.ok && leaf.error.code === 'not_found') continue;
          yield* checked(() => getOrThrow(leaf));
          bytes = yield* readPng(fs, path, context);
          const labelPath = paths.join(candidate, `${id}.txt`);
          if ((yield* imageIo(() => fs.fileInfo(labelPath, context))).ok) {
            const text = new TextDecoder().decode(yield* imageIo(() => readBoundedFile(fs, labelPath, 64, context)));
            if (/^[a-z0-9-]{1,48}$/u.test(text)) label = text;
          }
          break;
        }
        if (!bytes) return yield* Effect.fail(new ImageIoError({ message: 'Image not found.' }));
        const name = `${label}-${(yield* imageSha256(bytes)).slice(0, 12)}.png`;
        const directory = paths.join(root, 'generated-images');
        yield* check;
        yield* safeDirectory(root);
        const directoryInfo = yield* imageIo(() => fs.fileInfo(directory, context));
        if (!directoryInfo.ok && directoryInfo.error.code === 'not_found')
          yield* Effect.uninterruptible(
            imageIo(async () => getOrThrow(await fs.createDir(directory, undefined, context))),
          );
        else yield* checked(() => getOrThrow(directoryInfo));
        yield* safeDirectory(directory);
        const target = paths.join(directory, name);
        const matchingTarget = Effect.fnUntraced(function* () {
          const info = yield* imageIo(() => fs.fileInfo(target, context));
          if (!info.ok && info.error.code === 'not_found') return false;
          yield* checked(() => getOrThrow(info));
          const existing = yield* readPng(fs, target, context);
          if (existing.length !== bytes.length || bytes.some((byte, index) => byte !== existing[index]))
            return yield* Effect.fail(new ImageIoError({ message: 'Artifact filename is already in use.' }));
          return true;
        });
        const result = { sessionId, path: `artifact:generated-images/${name}` };
        if (yield* matchingTarget()) {
          yield* check;
          return result;
        }
        // ponytail: the port has no no-replace rename; the queue and checks protect HTTP callers, not hostile
        // concurrent host filesystem writers. Upgrade to a no-replace FileSystem capability when available.
        const temporary = paths.join(directory, `.image-promotion-${crypto.randomUUID()}.tmp`);
        if (yield* imageIo(async () => getOrThrow(await fs.exists(temporary, context))))
          return yield* Effect.fail(new ImageIoError({ message: 'Image copy temporary name is in use.' }));
        yield* Effect.addFinalizer(() =>
          imageIo(async () => getOrThrow(await fs.remove(temporary, { force: true }, BACKGROUND_CONTEXT))).pipe(
            Effect.catch(() => Effect.logWarning('Image temporary file cleanup failed.')),
          ),
        );
        yield* check;
        yield* Effect.uninterruptible(imageIo(async () => getOrThrow(await fs.writeFile(temporary, bytes, context))));
        yield* safeDirectory(root);
        yield* safeDirectory(directory);
        yield* check;
        if (!(yield* matchingTarget())) {
          yield* check;
          yield* Effect.uninterruptible(
            imageIo(async () => getOrThrow(await fs.renameFile(temporary, target, context))),
          );
        }
        yield* check;
        return result;
      }).pipe(Effect.scoped),
    );
}

const readPng = Effect.fnUntraced(function* (
  fs: FileSystem,
  path: string,
  context: Parameters<FileSystem['fileInfo']>[1],
) {
  const paths = yield* Path.Path;
  const info = yield* imageIo(async () => getOrThrow(await fs.fileInfo(path, context)));
  if (
    info.kind !== 'file' ||
    (yield* imageIo(async () => getOrThrow(await fs.canonicalPath(path, context)))) !== paths.resolve(path)
  )
    return yield* Effect.fail(new ImageIoError({ message: 'Unsafe image file.' }));
  const reader = yield* Effect.acquireRelease(
    imageIo(async () => getOrThrow(await fs.openBinaryReader(path, { noFollow: true }, context))),
    (reader) =>
      imageIo(() => reader.close(BACKGROUND_CONTEXT)).pipe(
        Effect.catch(() => Effect.logWarning('Image reader cleanup failed.')),
      ),
  );
  const before = yield* imageIo(async () => getOrThrow(await reader.info(context)));
  if (before.size < PNG_SIGNATURE.length || before.size > MAX_REFERENCE_BYTES)
    return yield* Effect.fail(new ImageIoError({ message: 'Image exceeds the size limit or is empty.' }));
  const data = yield* imageIo(async () => getOrThrow(await reader.read(0, before.size, context)));
  const after = yield* imageIo(async () => getOrThrow(await reader.info(context)));
  if (data.length !== before.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs)
    return yield* Effect.fail(new ImageIoError({ message: 'Image changed during access.' }));
  if (!PNG_SIGNATURE.every((byte, index) => data[index] === byte))
    return yield* Effect.fail(new ImageIoError({ message: 'Image is not a PNG.' }));
  return data;
}, Effect.scoped);
