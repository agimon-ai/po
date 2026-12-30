import { BACKGROUND_CONTEXT, getOrThrow, withAbortSignal, type FileSystem } from '@agimon-ai/po-core/platform';
import { Effect, type Path, Schema, Semaphore } from 'effect';

import {
  COMPUTER_USE_ARTIFACT_DIRECTORY,
  COMPUTER_USE_RECORDING_CHUNK_BYTES,
  COMPUTER_USE_RECORDING_MAX_BYTES,
  COMPUTER_USE_TRACE_MAX_BYTES,
  COMPUTER_USE_WINDOW_MAX_BYTES,
} from '../../constants/computerUse';
import { ComputerRefusal } from '../../dataTypes/computerBoundaryFailure';
import { computerIo, runComputer, type ComputerInvocation } from '../computerEffects';
import type { ComputerUseArtifactBinding, ComputerUseRecordingSource } from './type';

const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const JPEG_SIGNATURE = [0xff, 0xd8, 0xff];
const starts = (signature: readonly number[]) => (bytes: Uint8Array) =>
  signature.every((value, i) => bytes[i] === value);
const png = starts([...PNG_SIGNATURE]);
const jpeg = starts(JPEG_SIGNATURE);
const decodeScreenshot = Schema.decodeUnknownOption(Schema.Uint8ArrayFromBase64);
const MAX_SCREENSHOT_BYTES = 8 * 1024 * 1024;
const SAFE_SEGMENT = /^[A-Za-z0-9_-]{1,128}$/u;

interface Target {
  readonly fs: FileSystem;
  readonly context: ReturnType<typeof withAbortSignal>;
  /** Folder below the session artifact root, as an `artifact:` relative path. */
  readonly relative: string;
  readonly directory: string;
  /** Throws once the write was cancelled or the storage binding changed. */
  readonly check: () => void;
  /** Re-checks every folder from the artifact root down, before and after a rename. */
  readonly recheck: Effect.Effect<void, Error>;
}

function stamp(): string {
  return `${new Date().toISOString().replace(/[:.]/gu, '-')}-${crypto.randomUUID().slice(0, 8)}`;
}

/** One queue per session. Callers pass bytes or a host-bound recording, never a filesystem location. */
export function createComputerUseArtifacts(
  { join, resolve, isAbsolute }: Path.Path,
  sessionId: string,
  environment: Readonly<Record<string, string | undefined>>,
  binding: () => ComputerUseArtifactBinding | undefined,
  mountSignal: AbortSignal,
  invocation?: ComputerInvocation,
) {
  const writes = Semaphore.makeUnsafe(1);
  const enqueue = <T>(
    segments: readonly string[],
    write: (target: Target) => Effect.Effect<T, Error>,
    requestSignal?: AbortSignal,
  ): Promise<T> => {
    const active = binding();
    if (!active) return Promise.reject(new Error('Session artifacts are unavailable.'));
    const signal = AbortSignal.any([mountSignal, active.signal, ...(requestSignal ? [requestSignal] : [])]);
    const program = Effect.gen(function* () {
      const context = withAbortSignal(signal, BACKGROUND_CONTEXT);
      const { fs, storage } = active;
      const check = () => {
        signal.throwIfAborted();
        if (binding() !== active) throw new ComputerRefusal({ message: 'Session artifact storage changed.' });
      };
      const safeDirectory = Effect.fnUntraced(function* (path: string) {
        if (!isAbsolute(path))
          return yield* Effect.fail(new ComputerRefusal({ message: 'Unsafe artifact directory.' }));
        const absolute = resolve(path);
        const info = getOrThrow(yield* computerIo(() => fs.fileInfo(absolute, context)));
        if (
          info.kind !== 'directory' ||
          getOrThrow(yield* computerIo(() => fs.canonicalPath(absolute, context))) !== absolute
        )
          return yield* Effect.fail(new ComputerRefusal({ message: 'Unsafe artifact directory.' }));
      });
      check();
      const root = yield* computerIo(() => storage.rootForSession(sessionId, environment));
      check();
      if (!root) throw new ComputerRefusal({ message: 'Session artifacts are unavailable.' });
      yield* safeDirectory(root);
      const folders: string[] = [root];
      for (const segment of [COMPUTER_USE_ARTIFACT_DIRECTORY, ...segments]) {
        const directory = join(folders.at(-1)!, segment);
        const info = yield* computerIo(() => fs.fileInfo(directory, context));
        if (!info.ok && info.error.code === 'not_found')
          getOrThrow(yield* computerIo(() => fs.createDir(directory, undefined, context)));
        else getOrThrow(info);
        yield* safeDirectory(directory);
        folders.push(directory);
      }
      return yield* write({
        fs,
        context,
        relative: [COMPUTER_USE_ARTIFACT_DIRECTORY, ...segments].join('/'),
        directory: folders.at(-1)!,
        check,
        recheck: Effect.forEach(folders, safeDirectory, { discard: true }),
      });
    });
    return runComputer(invocation, writes.withPermits(1)(program), signal);
  };
  const place = Effect.fnUntraced(function* (
    target: Target,
    name: string,
    expectedSize: number,
    fill: (temporary: string) => Effect.Effect<void, Error>,
  ) {
    const { fs, context, directory } = target;
    const temporary = join(directory, '.' + name + '.tmp');
    const destination = join(directory, name);
    // The port has no no-replace rename. Keep the canonical folder checks and exclusive session permit.
    if (
      getOrThrow(yield* computerIo(() => fs.exists(temporary, context))) ||
      getOrThrow(yield* computerIo(() => fs.exists(destination, context)))
    )
      return yield* Effect.fail(new ComputerRefusal({ message: 'Artifact filename is already in use.' }));
    yield* Effect.addFinalizer(() =>
      Effect.promise(() => fs.remove(temporary, { force: true }, BACKGROUND_CONTEXT)).pipe(
        Effect.map((result) => getOrThrow(result)),
      ),
    );
    target.check();
    yield* fill(temporary);
    yield* target.recheck;
    target.check();
    getOrThrow(yield* Effect.uninterruptible(computerIo(() => fs.renameFile(temporary, destination, context))));
    target.check();
    yield* target.recheck;
    if (
      !getOrThrow(yield* computerIo(() => fs.exists(destination, context))) ||
      getOrThrow(yield* computerIo(() => fs.canonicalPath(destination, context))) !== destination
    )
      return yield* Effect.fail(new ComputerRefusal({ message: 'Missing or unsafe artifact destination.' }));
    target.check();
    const info = getOrThrow(yield* computerIo(() => fs.fileInfo(destination, context)));
    target.check();
    if (info.kind !== 'file' || info.path !== destination || info.size !== expectedSize)
      return yield* Effect.fail(new ComputerRefusal({ message: 'Artifact persistence could not be verified.' }));
    return 'artifact:' + target.relative + '/' + name;
  }, Effect.scoped);

  const copy = Effect.fnUntraced(function* (
    target: Target,
    temporary: string,
    source: ComputerUseRecordingSource,
    kind: 'trace' | 'window' | 'recording',
    size: number,
  ) {
    const label = kind === 'recording' ? 'recording' : 'trace file';
    const decoder = kind === 'trace' ? new TextDecoder('utf-8', { fatal: true }) : undefined;
    getOrThrow(
      yield* Effect.uninterruptible(computerIo(() => target.fs.writeFile(temporary, new Uint8Array(), target.context))),
    );
    for (let offset = 0; offset < size; offset += COMPUTER_USE_RECORDING_CHUNK_BYTES) {
      target.check();
      const end = Math.min(offset + COMPUTER_USE_RECORDING_CHUNK_BYTES, size) - 1;
      const response = yield* computerIo(() => source.read('bytes=' + offset + '-' + end));
      const bytes = yield* readRange(response, offset, end, size, label);
      target.check();
      if (kind === 'window' && offset === 0 && !PNG_SIGNATURE.every((value, i) => bytes[i] === value))
        return yield* Effect.fail(new ComputerRefusal({ message: 'The window image is not a PNG.' }));
      decoder?.decode(bytes, { stream: end + 1 < size });
      // Drain each admitted native write before releasing the temporary file on cancellation.
      getOrThrow(
        yield* Effect.uninterruptible(computerIo(() => target.fs.appendFile(temporary, bytes, target.context))),
      );
    }
  });
  return {
    /** Saves one observation screenshot (base64 PNG) under its run folder and returns its `artifact:` path. */
    saveScreenshot(data: string, runId: string, signal?: AbortSignal): Promise<string> {
      if (!SAFE_SEGMENT.test(runId)) return Promise.reject(new Error('The computer-use run id is invalid.'));
      const decoded = data.length <= 4 * Math.ceil(MAX_SCREENSHOT_BYTES / 3) ? decodeScreenshot(data) : undefined;
      const bytes = decoded?._tag === 'Some' ? decoded.value : undefined;
      if (
        !bytes ||
        bytes.length <= PNG_SIGNATURE.length ||
        bytes.length > MAX_SCREENSHOT_BYTES ||
        !(png(bytes) || jpeg(bytes))
      )
        return Promise.reject(new Error('The screenshot is not a PNG or JPEG within the size limit.'));
      const extension = png(bytes) ? 'png' : 'jpg';
      return enqueue(
        [runId],
        (target) =>
          place(target, `screenshot-${stamp()}.${extension}`, bytes.byteLength, (temporary) =>
            Effect.uninterruptible(computerIo(() => target.fs.writeFile(temporary, bytes, target.context))).pipe(
              Effect.map((result) => getOrThrow(result)),
              Effect.asVoid,
            ),
          ),
        signal,
      );
    },
    /** Copies a consented trace file (JSONL or window PNG) beside the recording, in the host store's bounded ranges. */
    saveTraceFile(
      kind: 'trace' | 'window',
      source: ComputerUseRecordingSource,
      recordingStamp: string,
      signal?: AbortSignal,
    ): Promise<string> {
      const size = source.sizeBytes;
      const limit = kind === 'trace' ? COMPUTER_USE_TRACE_MAX_BYTES : COMPUTER_USE_WINDOW_MAX_BYTES;
      if (!SAFE_SEGMENT.test(recordingStamp) || !Number.isSafeInteger(size) || size < 1 || size > limit)
        return Promise.reject(new Error('The trace file exceeds the permitted size.'));
      const name =
        kind === 'trace' ? `trace-${recordingStamp}.jsonl` : `window-${recordingStamp}-${source.sequence ?? 0}.png`;
      return enqueue(
        [],
        (target) => place(target, name, size, (temporary) => copy(target, temporary, source, kind, size)),
        signal,
      );
    },
    /** Copies a finished recording in the host store's own bounded ranges and returns its `artifact:` path. */
    saveRecording(source: ComputerUseRecordingSource, signal?: AbortSignal): Promise<string> {
      const size = source.sizeBytes;
      if (!Number.isSafeInteger(size) || size < 1 || size > COMPUTER_USE_RECORDING_MAX_BYTES)
        return Promise.reject(new Error('The recording exceeds the permitted size.'));
      return enqueue(
        [],
        (target) =>
          place(target, `recording-${stamp()}.mp4`, size, (temporary) =>
            copy(target, temporary, source, 'recording', size),
          ),
        signal,
      );
    },
  };
}

/** Keep at most one range and reject oversized streams without buffering the whole response. */
const readRange = Effect.fnUntraced(function* (
  response: Response,
  offset: number,
  end: number,
  size: number,
  label: string,
) {
  if (!response.body)
    return yield* Effect.fail(new ComputerRefusal({ message: 'The ' + label + ' response is incomplete.' }));
  const body = response.body;
  let done = false;
  const reader = yield* Effect.acquireRelease(
    Effect.sync(() => body.getReader()),
    (reader) =>
      Effect.sync(() => {
        if (!done) void reader.cancel().catch(() => undefined); // Already failed or interrupted; do not wait for an unresponsive body.
        reader.releaseLock();
      }),
  );
  if (response.status !== 206 || response.headers.get('content-range') !== 'bytes ' + offset + '-' + end + '/' + size)
    return yield* Effect.fail(new ComputerRefusal({ message: 'The ' + label + ' is unavailable or changed.' }));
  const bytes = new Uint8Array(end - offset + 1);
  let count = 0;
  while (true) {
    const chunk = yield* computerIo(() => reader.read());
    if (chunk.done) {
      done = true;
      break;
    }
    if (chunk.value.length > bytes.length - count)
      return yield* Effect.fail(new ComputerRefusal({ message: 'The ' + label + ' response exceeds its range.' }));
    bytes.set(chunk.value, count);
    count += chunk.value.length;
  }
  if (count !== bytes.length)
    return yield* Effect.fail(new ComputerRefusal({ message: 'The ' + label + ' response is incomplete.' }));
  return bytes;
}, Effect.scoped);

export type ComputerUseArtifacts = ReturnType<typeof createComputerUseArtifacts>;
