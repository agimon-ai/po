/**
 * RecordingSink Unit Tests
 *
 * Tests the standalone Effect 4.2.1 bounded server-side recording sink:
 * - 4-chunk / 16 MiB in-flight bounds and 512 MiB output ceiling
 * - FIFO ordering without dual in-memory retention
 * - Single-flight finalize and abort
 * - No late writes after finalizing, finalized, abort, or failure
 * - Owned temp cleanup on write failure, commit failure, abort, and scope exit
 * - Real temp-dir adapter verification
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { Deferred, Effect, Exit, Fiber } from 'effect';
import { describe, expect, it } from 'vitest';

import { RecordingSinkError } from '../../src/dataTypes/RecordingSinkError.js';
import {
  acquireRecordingSink,
  DEFAULT_MAX_IN_FLIGHT_BYTES,
  DEFAULT_MAX_IN_FLIGHT_CHUNKS,
  DEFAULT_MAX_OUTPUT_BYTES,
  makeRecordingSink,
  RecordingSink,
  recordingSinkLayer,
  type RecordingSinkStorage,
} from '../../src/services/RecordingSink.js';

function createMemoryStorage(overrides?: {
  onAppend?: (tempPath: string, chunk: Uint8Array, callIndex: number) => Effect.Effect<void, RecordingSinkError>;
  onCommit?: (tempPath: string, outputPath: string) => Effect.Effect<void, RecordingSinkError>;
  onRemove?: (tempPath: string) => Effect.Effect<void, RecordingSinkError>;
}) {
  const files = new Map<string, Uint8Array>();
  const appended: Uint8Array[] = [];
  const events: string[] = [];
  let appendCalls = 0;
  let commitCalls = 0;
  let removeCalls = 0;
  const removedPaths: string[] = [];

  const storage: RecordingSinkStorage = {
    append: (tempPath, chunk) =>
      Effect.suspend(() => {
        const index = appendCalls++;
        events.push(`append-start:${index}`);
        const run = overrides?.onAppend ? overrides.onAppend(tempPath, chunk, index) : Effect.void;
        return run.pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              const copy = chunk.slice();
              appended.push(copy);
              const existing = files.get(tempPath) ?? new Uint8Array(0);
              const merged = new Uint8Array(existing.byteLength + copy.byteLength);
              merged.set(existing, 0);
              merged.set(copy, existing.byteLength);
              files.set(tempPath, merged);
              events.push(`append-done:${index}`);
            }),
          ),
        );
      }),
    commit: (tempPath, outputPath) =>
      Effect.suspend(() => {
        commitCalls += 1;
        events.push('commit-start');
        const run = overrides?.onCommit ? overrides.onCommit(tempPath, outputPath) : Effect.void;
        return run.pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              const data = files.get(tempPath);
              if (data) {
                files.set(outputPath, data);
              }
              files.delete(tempPath);
              events.push('commit-done');
            }),
          ),
        );
      }),
    remove: (tempPath) =>
      Effect.suspend(() => {
        removeCalls += 1;
        removedPaths.push(tempPath);
        events.push(`remove:${tempPath}`);
        const run = overrides?.onRemove ? overrides.onRemove(tempPath) : Effect.void;
        return run.pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              files.delete(tempPath);
            }),
          ),
        );
      }),
  };

  return {
    storage,
    files,
    appended,
    events,
    removedPaths,
    get appendCalls() {
      return appendCalls;
    },
    get commitCalls() {
      return commitCalls;
    },
    get removeCalls() {
      return removeCalls;
    },
  };
}

function bytes(...values: number[]): Uint8Array {
  return new Uint8Array(values);
}

describe('RecordingSink', () => {
  describe('configuration and defaults', () => {
    it('exports 4 chunks, 16 MiB in-flight, and 512 MiB output defaults', async () => {
      expect(DEFAULT_MAX_IN_FLIGHT_CHUNKS).toBe(4);
      expect(DEFAULT_MAX_IN_FLIGHT_BYTES).toBe(16 * 1024 * 1024);
      expect(DEFAULT_MAX_OUTPUT_BYTES).toBe(512 * 1024 * 1024);

      const mem = createMemoryStorage();
      const sink = await Effect.runPromise(
        makeRecordingSink({
          tempPath: '/tmp/rec.tmp',
          outputPath: '/tmp/rec.webm',
          storage: mem.storage,
        }),
      );
      const snap = await Effect.runPromise(sink.snapshot);

      expect(snap).toEqual({
        state: 'open',
        tempPath: '/tmp/rec.tmp',
        outputPath: '/tmp/rec.webm',
        inFlightChunks: 0,
        inFlightBytes: 0,
        writtenChunks: 0,
        writtenBytes: 0,
        acceptedBytes: 0,
        maxInFlightChunks: 4,
        maxInFlightBytes: 16 * 1024 * 1024,
        maxOutputBytes: 512 * 1024 * 1024,
      });
    });

    it('rejects invalid numeric limits with RangeError', () => {
      const mem = createMemoryStorage();
      for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(() =>
          makeRecordingSink({
            tempPath: '/tmp/a.tmp',
            outputPath: '/tmp/a.webm',
            storage: mem.storage,
            maxInFlightChunks: bad,
          }),
        ).toThrow(RangeError);
        expect(() =>
          makeRecordingSink({
            tempPath: '/tmp/a.tmp',
            outputPath: '/tmp/a.webm',
            storage: mem.storage,
            maxInFlightBytes: bad,
          }),
        ).toThrow(RangeError);
        expect(() =>
          makeRecordingSink({
            tempPath: '/tmp/a.tmp',
            outputPath: '/tmp/a.webm',
            storage: mem.storage,
            maxOutputBytes: bad,
          }),
        ).toThrow(RangeError);
      }
    });

    it('rejects empty or identical tempPath and outputPath', async () => {
      const mem = createMemoryStorage();
      for (const [tempPath, outputPath] of [
        ['', '/tmp/out.webm'],
        ['/tmp/in.tmp', '  '],
        ['/tmp/same.webm', '/tmp/same.webm'],
      ] as const) {
        const exit = await Effect.runPromiseExit(makeRecordingSink({ tempPath, outputPath, storage: mem.storage }));
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const err = exit.cause.reasons[0] as { error?: RecordingSinkError };
          expect(err.error?.reason).toBe('invalid-path');
        }
      }
    });

    it('exposes service via Context.Service and recordingSinkLayer', async () => {
      const mem = createMemoryStorage();
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const service = yield* RecordingSink;
          const sink = yield* service.acquire({
            tempPath: '/tmp/layer.tmp',
            outputPath: '/tmp/layer.webm',
          });
          yield* sink.write(bytes(1, 2, 3));
          return yield* sink.finalize;
        }).pipe(Effect.scoped, Effect.provide(recordingSinkLayer(mem.storage))),
      );

      expect(result).toEqual({
        persisted: true,
        outputPath: '/tmp/layer.webm',
        totalBytes: 3,
        chunkCount: 1,
      });
      expect(mem.files.get('/tmp/layer.webm')).toEqual(bytes(1, 2, 3));
    });
  });

  describe('streaming and bounded queues', () => {
    it('writes chunks in FIFO arrival order, releases in-flight counts, and isolates caller buffers', async () => {
      const mem = createMemoryStorage();
      const sink = await Effect.runPromise(
        makeRecordingSink({
          tempPath: '/tmp/fifo.tmp',
          outputPath: '/tmp/fifo.webm',
          storage: mem.storage,
        }),
      );

      const mutable = bytes(1, 2);
      const p1 = Effect.runPromise(sink.write(mutable));
      mutable[0] = 9;
      const p2 = Effect.runPromise(sink.write(bytes(3, 4, 5)));
      const [r1, r2] = await Promise.all([p1, p2]);

      expect(r1).toEqual({ chunkBytes: 2, totalBytes: 2, chunkCount: 1 });
      expect(r2).toEqual({ chunkBytes: 3, totalBytes: 5, chunkCount: 2 });

      const snap = await Effect.runPromise(sink.snapshot);
      expect(snap.inFlightChunks).toBe(0);
      expect(snap.inFlightBytes).toBe(0);
      expect(snap.writtenChunks).toBe(2);
      expect(snap.writtenBytes).toBe(5);

      const finalized = await Effect.runPromise(sink.finalize);
      expect(finalized.persisted).toBe(true);
      expect(mem.files.get('/tmp/fifo.webm')).toEqual(bytes(1, 2, 3, 4, 5));
    });

    it('rejects empty chunks without altering state', async () => {
      const mem = createMemoryStorage();
      const sink = await Effect.runPromise(
        makeRecordingSink({
          tempPath: '/tmp/empty.tmp',
          outputPath: '/tmp/empty.webm',
          storage: mem.storage,
        }),
      );

      const exit = await Effect.runPromiseExit(sink.write(new Uint8Array(0)));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const err = exit.cause.reasons[0] as { error?: RecordingSinkError };
        expect(err.error?.reason).toBe('empty-chunk');
      }

      const snap = await Effect.runPromise(sink.snapshot);
      expect(snap.state).toBe('open');
      expect(snap.writtenChunks).toBe(0);
      expect(mem.appendCalls).toBe(0);
    });

    it('enforces the 4-chunk in-flight ceiling and allows writes again after drain', async () => {
      const gate = await Effect.runPromise(Deferred.make<void>());
      const firstStarted = await Effect.runPromise(Deferred.make<void>());
      const mem = createMemoryStorage({
        onAppend: (_temp, _chunk, index) =>
          index === 0
            ? Deferred.succeed(firstStarted, undefined).pipe(Effect.andThen(Deferred.await(gate)))
            : Effect.void,
      });

      const sink = await Effect.runPromise(
        makeRecordingSink({
          tempPath: '/tmp/chunks.tmp',
          outputPath: '/tmp/chunks.webm',
          storage: mem.storage,
        }),
      );

      const f1 = await Effect.runPromise(Effect.forkDetach(sink.write(bytes(1))));
      await Effect.runPromise(Deferred.await(firstStarted));
      const f2 = await Effect.runPromise(Effect.forkDetach(sink.write(bytes(2))));
      const f3 = await Effect.runPromise(Effect.forkDetach(sink.write(bytes(3))));
      const f4 = await Effect.runPromise(Effect.forkDetach(sink.write(bytes(4))));

      while ((await Effect.runPromise(sink.snapshot)).inFlightChunks < 4) {
        await Effect.runPromise(Effect.yieldNow);
      }

      // 5th chunk must be rejected immediately while 4 are in flight
      const overflowExit = await Effect.runPromiseExit(sink.write(bytes(5)));
      expect(Exit.isFailure(overflowExit)).toBe(true);
      if (Exit.isFailure(overflowExit)) {
        const err = overflowExit.cause.reasons[0] as { error?: RecordingSinkError };
        expect(err.error?.reason).toBe('in-flight-chunks-exceeded');
      }

      await Effect.runPromise(Deferred.succeed(gate, undefined));
      await Effect.runPromise(Effect.all([Fiber.join(f1), Fiber.join(f2), Fiber.join(f3), Fiber.join(f4)]));

      // Once drained, a new write succeeds
      const r5 = await Effect.runPromise(sink.write(bytes(5)));
      expect(r5).toEqual({ chunkBytes: 1, totalBytes: 5, chunkCount: 5 });
    });

    it('enforces the in-flight byte ceiling before enqueue', async () => {
      const gate = await Effect.runPromise(Deferred.make<void>());
      const started = await Effect.runPromise(Deferred.make<void>());
      const mem = createMemoryStorage({
        onAppend: (_temp, _chunk, index) =>
          index === 0 ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(gate))) : Effect.void,
      });

      const sink = await Effect.runPromise(
        makeRecordingSink({
          tempPath: '/tmp/bytes.tmp',
          outputPath: '/tmp/bytes.webm',
          storage: mem.storage,
          maxInFlightChunks: 4,
          maxInFlightBytes: 10,
        }),
      );

      const f1 = await Effect.runPromise(Effect.forkDetach(sink.write(new Uint8Array(6))));
      await Effect.runPromise(Deferred.await(started));

      const overflowExit = await Effect.runPromiseExit(sink.write(new Uint8Array(5)));
      expect(Exit.isFailure(overflowExit)).toBe(true);
      if (Exit.isFailure(overflowExit)) {
        const err = overflowExit.cause.reasons[0] as { error?: RecordingSinkError };
        expect(err.error?.reason).toBe('in-flight-bytes-exceeded');
      }

      // A chunk that fits (6 + 4 === 10) is accepted
      const f2 = await Effect.runPromise(Effect.forkDetach(sink.write(new Uint8Array(4))));

      await Effect.runPromise(Deferred.succeed(gate, undefined));
      await Effect.runPromise(Effect.all([Fiber.join(f1), Fiber.join(f2)]));

      const snap = await Effect.runPromise(sink.snapshot);
      expect(snap.writtenBytes).toBe(10);
      expect(snap.inFlightBytes).toBe(0);
    });

    it('enforces the output size ceiling across concurrent in-flight chunks', async () => {
      const gate = await Effect.runPromise(Deferred.make<void>());
      const started = await Effect.runPromise(Deferred.make<void>());
      const mem = createMemoryStorage({
        onAppend: (_temp, _chunk, index) =>
          index === 0 ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(gate))) : Effect.void,
      });

      const sink = await Effect.runPromise(
        makeRecordingSink({
          tempPath: '/tmp/cap.tmp',
          outputPath: '/tmp/cap.webm',
          storage: mem.storage,
          maxInFlightChunks: 4,
          maxInFlightBytes: 100,
          maxOutputBytes: 10,
        }),
      );

      const f1 = await Effect.runPromise(Effect.forkDetach(sink.write(new Uint8Array(6))));
      await Effect.runPromise(Deferred.await(started));

      // 6 in-flight + 5 = 11 > 10 must reject before enqueue
      const overflowExit = await Effect.runPromiseExit(sink.write(new Uint8Array(5)));
      expect(Exit.isFailure(overflowExit)).toBe(true);
      if (Exit.isFailure(overflowExit)) {
        const err = overflowExit.cause.reasons[0] as { error?: RecordingSinkError };
        expect(err.error?.reason).toBe('output-size-exceeded');
      }

      const f2 = await Effect.runPromise(Effect.forkDetach(sink.write(new Uint8Array(4))));
      await Effect.runPromise(Deferred.succeed(gate, undefined));
      await Effect.runPromise(Effect.all([Fiber.join(f1), Fiber.join(f2)]));

      // Output is now at exact ceiling (10 bytes), any further write fails
      const afterExit = await Effect.runPromiseExit(sink.write(new Uint8Array(1)));
      expect(Exit.isFailure(afterExit)).toBe(true);
      if (Exit.isFailure(afterExit)) {
        const err = afterExit.cause.reasons[0] as { error?: RecordingSinkError };
        expect(err.error?.reason).toBe('output-size-exceeded');
      }
    });
  });

  describe('finalization, abort, and failure cleanup', () => {
    it('makes finalize single-flight, drains queued writes, and rejects late writes', async () => {
      const gate = await Effect.runPromise(Deferred.make<void>());
      const started = await Effect.runPromise(Deferred.make<void>());
      const mem = createMemoryStorage({
        onAppend: (_temp, _chunk, index) =>
          index === 0 ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(gate))) : Effect.void,
      });

      const sink = await Effect.runPromise(
        makeRecordingSink({
          tempPath: '/tmp/fin.tmp',
          outputPath: '/tmp/fin.webm',
          storage: mem.storage,
        }),
      );

      const f1 = await Effect.runPromise(Effect.forkDetach(sink.write(bytes(1, 2))));
      await Effect.runPromise(Deferred.await(started));
      const f2 = await Effect.runPromise(Effect.forkDetach(sink.write(bytes(3, 4))));

      while ((await Effect.runPromise(sink.snapshot)).inFlightChunks < 2) {
        await Effect.runPromise(Effect.yieldNow);
      }

      const fin1 = await Effect.runPromise(Effect.forkDetach(sink.finalize));
      const fin2 = await Effect.runPromise(Effect.forkDetach(sink.finalize));

      while ((await Effect.runPromise(sink.snapshot)).state !== 'finalizing') {
        await Effect.runPromise(Effect.yieldNow);
      }

      // Late write during finalizing must be rejected immediately
      const lateDuring = await Effect.runPromiseExit(sink.write(bytes(9)));
      expect(Exit.isFailure(lateDuring)).toBe(true);
      if (Exit.isFailure(lateDuring)) {
        const err = lateDuring.cause.reasons[0] as { error?: RecordingSinkError };
        expect(err.error?.reason).toBe('closed');
      }

      await Effect.runPromise(Deferred.succeed(gate, undefined));
      await Effect.runPromise(Effect.all([Fiber.join(f1), Fiber.join(f2)]));
      const [r1, r2] = await Effect.runPromise(Effect.all([Fiber.join(fin1), Fiber.join(fin2)]));

      expect(r1).toEqual({
        persisted: true,
        outputPath: '/tmp/fin.webm',
        totalBytes: 4,
        chunkCount: 2,
      });
      expect(r2).toEqual(r1);
      expect(mem.commitCalls).toBe(1);
      expect(mem.removeCalls).toBe(0);

      // Late write after finalized must also fail
      const lateAfter = await Effect.runPromiseExit(sink.write(bytes(9)));
      expect(Exit.isFailure(lateAfter)).toBe(true);
      if (Exit.isFailure(lateAfter)) {
        const err = lateAfter.cause.reasons[0] as { error?: RecordingSinkError };
        expect(err.error?.reason).toBe('closed');
      }

      // Abort after finalize must not remove output
      const aborted = await Effect.runPromise(sink.abort('too-late'));
      expect(aborted).toBe(false);
      expect(mem.files.get('/tmp/fin.webm')).toEqual(bytes(1, 2, 3, 4));
      expect(mem.removeCalls).toBe(0);
    });

    it('returns persisted=false without committing when no chunks were written', async () => {
      const mem = createMemoryStorage();
      const sink = await Effect.runPromise(
        makeRecordingSink({
          tempPath: '/tmp/none.tmp',
          outputPath: '/tmp/none.webm',
          storage: mem.storage,
        }),
      );

      const res = await Effect.runPromise(sink.finalize);
      expect(res).toEqual({
        persisted: false,
        outputPath: '/tmp/none.webm',
        totalBytes: 0,
        chunkCount: 0,
      });
      expect(mem.commitCalls).toBe(0);

      const lateExit = await Effect.runPromiseExit(sink.write(bytes(1)));
      expect(Exit.isFailure(lateExit)).toBe(true);
    });

    it('cleans up owned temp on write failure and never writes queued or late chunks', async () => {
      const gate = await Effect.runPromise(Deferred.make<void>());
      const started = await Effect.runPromise(Deferred.make<void>());
      const mem = createMemoryStorage({
        onAppend: (_temp, _chunk, index) => {
          if (index === 0) {
            return Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Deferred.await(gate)),
              Effect.andThen(Effect.fail(new RecordingSinkError({ reason: 'write-failed', message: 'disk full' }))),
            );
          }
          return Effect.void;
        },
      });

      const sink = await Effect.runPromise(
        makeRecordingSink({
          tempPath: '/tmp/fail.tmp',
          outputPath: '/tmp/fail.webm',
          storage: mem.storage,
        }),
      );

      const f1 = await Effect.runPromise(Effect.forkDetach(sink.write(bytes(1))));
      await Effect.runPromise(Deferred.await(started));
      const f2 = await Effect.runPromise(Effect.forkDetach(sink.write(bytes(2))));

      await Effect.runPromise(Deferred.succeed(gate, undefined));

      const e1 = await Effect.runPromise(Fiber.await(f1));
      const e2 = await Effect.runPromise(Fiber.await(f2));
      expect(Exit.isFailure(e1)).toBe(true);
      expect(Exit.isFailure(e2)).toBe(true);

      expect(mem.appendCalls).toBe(1);
      expect(mem.removeCalls).toBe(1);
      expect(mem.removedPaths).toEqual(['/tmp/fail.tmp']);
      expect(mem.commitCalls).toBe(0);

      const snap = await Effect.runPromise(sink.snapshot);
      expect(snap.state).toBe('failed');
      expect(snap.inFlightChunks).toBe(0);
      expect(snap.inFlightBytes).toBe(0);

      const lateExit = await Effect.runPromiseExit(sink.write(bytes(3)));
      expect(Exit.isFailure(lateExit)).toBe(true);
      expect(mem.appendCalls).toBe(1);
    });

    it('cleans up owned temp on commit failure and blocks late writes', async () => {
      const mem = createMemoryStorage({
        onCommit: () => Effect.fail(new RecordingSinkError({ reason: 'commit-failed', message: 'rename failed' })),
      });

      const sink = await Effect.runPromise(
        makeRecordingSink({
          tempPath: '/tmp/commit-fail.tmp',
          outputPath: '/tmp/commit-fail.webm',
          storage: mem.storage,
        }),
      );

      await Effect.runPromise(sink.write(bytes(1, 2, 3)));
      const finExit = await Effect.runPromiseExit(sink.finalize);
      expect(Exit.isFailure(finExit)).toBe(true);
      if (Exit.isFailure(finExit)) {
        const err = finExit.cause.reasons[0] as { error?: RecordingSinkError };
        expect(err.error?.reason).toBe('commit-failed');
      }

      expect(mem.removeCalls).toBe(1);
      expect(mem.removedPaths).toEqual(['/tmp/commit-fail.tmp']);
      expect(mem.files.has('/tmp/commit-fail.tmp')).toBe(false);
      expect(mem.files.has('/tmp/commit-fail.webm')).toBe(false);

      const lateExit = await Effect.runPromiseExit(sink.write(bytes(4)));
      expect(Exit.isFailure(lateExit)).toBe(true);
    });

    it('waits for active append to settle before removing temp on abort', async () => {
      const gate = await Effect.runPromise(Deferred.make<void>());
      const started = await Effect.runPromise(Deferred.make<void>());
      const mem = createMemoryStorage({
        onAppend: (_temp, _chunk, index) =>
          index === 0 ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(gate))) : Effect.void,
      });

      const sink = await Effect.runPromise(
        makeRecordingSink({
          tempPath: '/tmp/abort.tmp',
          outputPath: '/tmp/abort.webm',
          storage: mem.storage,
        }),
      );

      const f1 = await Effect.runPromise(Effect.forkDetach(sink.write(bytes(1))));
      await Effect.runPromise(Deferred.await(started));
      const f2 = await Effect.runPromise(Effect.forkDetach(sink.write(bytes(2))));

      const abortFiber = await Effect.runPromise(Effect.forkDetach(sink.abort('cancel')));

      // Remove must not happen while append 0 is still executing
      await Effect.runPromise(Effect.yieldNow);
      expect(mem.removeCalls).toBe(0);

      await Effect.runPromise(Deferred.succeed(gate, undefined));
      const aborted = await Effect.runPromise(Fiber.join(abortFiber));
      expect(aborted).toBe(true);

      await Effect.runPromise(Fiber.await(f1));
      const e2 = await Effect.runPromise(Fiber.await(f2));
      expect(Exit.isFailure(e2)).toBe(true);

      // Append 1 never ran; remove ran strictly after append 0 finished
      expect(mem.appendCalls).toBe(1);
      expect(mem.removeCalls).toBe(1);
      expect(mem.events.indexOf('append-done:0')).toBeLessThan(mem.events.indexOf('remove:/tmp/abort.tmp'));
    });

    it('cleans up owned temp automatically when scope exits without finalize', async () => {
      const mem = createMemoryStorage();

      await Effect.runPromise(
        Effect.gen(function* () {
          const sink = yield* acquireRecordingSink({
            tempPath: '/tmp/scoped.tmp',
            outputPath: '/tmp/scoped.webm',
            storage: mem.storage,
          });
          yield* sink.write(bytes(7, 8, 9));
        }).pipe(Effect.scoped),
      );

      expect(mem.commitCalls).toBe(0);
      expect(mem.removeCalls).toBe(1);
      expect(mem.removedPaths).toEqual(['/tmp/scoped.tmp']);
      expect(mem.files.has('/tmp/scoped.tmp')).toBe(false);
    });
  });

  describe('real filesystem adapter', () => {
    it('streams chunks to a temp file, commits atomically, and cleans up on failure', async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'recording-sink-test-'));
      try {
        const tempPath = path.join(dir, 'part.webm.tmp');
        const outputPath = path.join(dir, 'final.webm');

        const fsStorage: RecordingSinkStorage = {
          append: (t, chunk) =>
            Effect.tryPromise({
              try: () => fs.appendFile(t, chunk),
              catch: (cause) => new RecordingSinkError({ reason: 'write-failed', message: String(cause), cause }),
            }),
          commit: (t, out) =>
            Effect.tryPromise({
              try: () => fs.rename(t, out),
              catch: (cause) => new RecordingSinkError({ reason: 'commit-failed', message: String(cause), cause }),
            }),
          remove: (t) =>
            Effect.tryPromise({
              try: () => fs.rm(t, { force: true }),
              catch: (cause) => new RecordingSinkError({ reason: 'write-failed', message: String(cause), cause }),
            }),
        };

        const sink = await Effect.runPromise(makeRecordingSink({ tempPath, outputPath, storage: fsStorage }));
        await Effect.runPromise(sink.write(bytes(10, 20)));
        await Effect.runPromise(sink.write(bytes(30, 40, 50)));
        const finalized = await Effect.runPromise(sink.finalize);

        expect(finalized).toEqual({
          persisted: true,
          outputPath,
          totalBytes: 5,
          chunkCount: 2,
        });
        expect(new Uint8Array(await fs.readFile(outputPath))).toEqual(bytes(10, 20, 30, 40, 50));
        await expect(fs.access(tempPath)).rejects.toThrow();

        // Failure cleanup removes only the owned temp file
        const failTemp = path.join(dir, 'fail.webm.tmp');
        const failOut = path.join(dir, 'fail.webm');
        const failSink = await Effect.runPromise(
          makeRecordingSink({
            tempPath: failTemp,
            outputPath: failOut,
            storage: fsStorage,
          }),
        );
        await Effect.runPromise(failSink.write(bytes(1, 2)));
        await Effect.runPromise(failSink.abort('error'));
        await expect(fs.access(failTemp)).rejects.toThrow();
        expect(new Uint8Array(await fs.readFile(outputPath))).toEqual(bytes(10, 20, 30, 40, 50));
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    });
  });
});
