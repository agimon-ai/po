import { createHash } from 'node:crypto';
import { access, appendFile, mkdtemp, readdir, readFile, rename, rm, stat, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect, Exit } from 'effect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { RecordingSinkError } from '../../src/dataTypes/RecordingSinkError.js';
import {
  acquireRecordingSink,
  DEFAULT_MAX_IN_FLIGHT_BYTES,
  DEFAULT_MAX_IN_FLIGHT_CHUNKS,
  DEFAULT_MAX_OUTPUT_BYTES,
  makeRecordingSink,
  type RecordingSinkStorage,
} from '../../src/services/RecordingSink.js';

function createRealFsStorage(): RecordingSinkStorage {
  return {
    append: (tempPath, chunk) =>
      Effect.tryPromise({
        try: () => appendFile(tempPath, chunk),
        catch: (cause) => new RecordingSinkError({ reason: 'write-failed', message: 'Append failed.', cause }),
      }),
    commit: (tempPath, outputPath) =>
      Effect.tryPromise({
        try: () => rename(tempPath, outputPath),
        catch: (cause) => new RecordingSinkError({ reason: 'commit-failed', message: 'Rename failed.', cause }),
      }),
    remove: (tempPath) =>
      Effect.tryPromise({
        try: async () => {
          try {
            await unlink(tempPath);
          } catch (error) {
            if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
              throw error;
            }
          }
        },
        catch: (cause) => new RecordingSinkError({ reason: 'write-failed', message: 'Remove failed.', cause }),
      }),
  };
}

function makePatternChunk(index: number, size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i++) {
    bytes[i] = (index * 31 + i) & 0xff;
  }
  return bytes;
}

async function exists(targetPath: string): Promise<boolean> {
  return access(targetPath).then(
    () => true,
    () => false,
  );
}

describe('Real temp-file RecordingSink streaming integration', () => {
  let scratchDir: string;
  const storage = createRealFsStorage();

  beforeAll(async () => {
    scratchDir = await mkdtemp(join(tmpdir(), 'browse-recording-it-'));
  });

  afterAll(async () => {
    await rm(scratchDir, { recursive: true, force: true });
  });

  it('streams chunks up to the exact byte limit, rejects overflow, commits atomically, and cleans up temp file', async () => {
    const chunkSize = 16 * 1024;
    const chunkCount = 64;
    const maxOutputBytes = chunkSize * chunkCount; // 1 MiB exact limit

    const tempPath = join(scratchDir, 'sustained.tmp.webm');
    const outputPath = join(scratchDir, 'sustained.final.webm');
    const expectedHash = createHash('sha256');

    const sink = await Effect.runPromise(
      makeRecordingSink({
        tempPath,
        outputPath,
        storage,
        maxInFlightChunks: 4,
        maxInFlightBytes: 64 * 1024,
        maxOutputBytes,
      }),
    );

    // Stream in sustained bursts respecting the in-flight queue cap.
    for (let batchStart = 0; batchStart < chunkCount; batchStart += 4) {
      const batch = Array.from({ length: 4 }, (_, offset) => {
        const index = batchStart + offset;
        const chunk = makePatternChunk(index, chunkSize);
        expectedHash.update(chunk);
        return chunk;
      });
      const results = await Effect.runPromise(
        Effect.all(
          batch.map((chunk) => sink.write(chunk)),
          { concurrency: 'unbounded' },
        ),
      );
      expect(results).toHaveLength(4);
    }

    const tempStat = await stat(tempPath);
    expect(tempStat.size).toBe(maxOutputBytes);
    expect(await exists(outputPath)).toBe(false);

    // One additional byte must be rejected without modifying the temp file.
    const overflowExit = await Effect.runPromiseExit(sink.write(new Uint8Array([0xaa])));
    expect(Exit.isFailure(overflowExit)).toBe(true);
    if (Exit.isFailure(overflowExit)) {
      const err = overflowExit.cause.reasons.find((r) => r._tag === 'Fail')?.error;
      expect(err).toBeInstanceOf(RecordingSinkError);
      expect((err as RecordingSinkError).reason).toBe('output-size-exceeded');
    }
    expect((await stat(tempPath)).size).toBe(maxOutputBytes);

    const finalizeResult = await Effect.runPromise(sink.finalize);
    expect(finalizeResult).toEqual({
      persisted: true,
      outputPath,
      totalBytes: maxOutputBytes,
      chunkCount,
    });

    // Temp file must be gone after commit, and committed output must match byte-for-byte.
    expect(await exists(tempPath)).toBe(false);
    const written = await readFile(outputPath);
    expect(written.byteLength).toBe(maxOutputBytes);
    expect(createHash('sha256').update(written).digest('hex')).toBe(expectedHash.digest('hex'));

    const snap = await Effect.runPromise(sink.snapshot);
    expect(snap.state).toBe('finalized');
    expect(snap.inFlightChunks).toBe(0);
    expect(snap.inFlightBytes).toBe(0);
  });

  it('enforces in-flight chunk and byte caps concurrently and cleans up real temp file on scope exit after byte-limit hit', async () => {
    const tempPath = join(scratchDir, 'scoped-abort.tmp.webm');
    const outputPath = join(scratchDir, 'scoped-abort.final.webm');

    const overflowSeen = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sink = yield* acquireRecordingSink({
            tempPath,
            outputPath,
            storage,
            maxInFlightChunks: 2,
            maxInFlightBytes: 8 * 1024,
            maxOutputBytes: 12 * 1024,
          });

          // Submit 4 concurrent 4 KiB chunks; at most 2 can be in flight simultaneously.
          const burstExits = yield* Effect.all(
            Array.from({ length: 4 }, (_, i) => Effect.exit(sink.write(makePatternChunk(i, 4 * 1024)))),
            { concurrency: 'unbounded' },
          );
          const succeeded = burstExits.filter(Exit.isSuccess);
          const failed = burstExits.filter(Exit.isFailure);
          expect(succeeded.length).toBeGreaterThanOrEqual(1);
          expect(failed.length).toBeGreaterThanOrEqual(1);

          // Fill up to the 12 KiB output limit.
          while (true) {
            const snap = yield* sink.snapshot;
            const remaining = snap.maxOutputBytes - snap.acceptedBytes;
            if (remaining === 0) break;
            yield* sink.write(makePatternChunk(99, remaining));
          }

          // Exceeding output limit fails cleanly.
          const limitExit = yield* Effect.exit(sink.write(new Uint8Array(64)));
          expect(Exit.isFailure(limitExit)).toBe(true);
          return Exit.isFailure(limitExit);
        }),
      ),
    );

    expect(overflowSeen).toBe(true);
    // Scope exit without finalize must have deleted the owned temp file and never created outputPath.
    expect(await exists(tempPath)).toBe(false);
    expect(await exists(outputPath)).toBe(false);
  });

  it('removes owned temp file when real filesystem commit fails', async () => {
    const tempPath = join(scratchDir, 'commit-fail.tmp.webm');
    const missingParentOutput = join(scratchDir, 'does-not-exist-dir', 'commit-fail.final.webm');

    const sink = await Effect.runPromise(
      makeRecordingSink({
        tempPath,
        outputPath: missingParentOutput,
        storage,
        maxOutputBytes: 64 * 1024,
      }),
    );

    await Effect.runPromise(sink.write(makePatternChunk(1, 4096)));
    expect(await exists(tempPath)).toBe(true);

    const finalizeExit = await Effect.runPromiseExit(sink.finalize);
    expect(Exit.isFailure(finalizeExit)).toBe(true);
    if (Exit.isFailure(finalizeExit)) {
      const err = finalizeExit.cause.reasons.find((r) => r._tag === 'Fail')?.error;
      expect(err).toBeInstanceOf(RecordingSinkError);
      expect((err as RecordingSinkError).reason).toBe('commit-failed');
    }

    expect(await exists(tempPath)).toBe(false);
    expect(await exists(missingParentOutput)).toBe(false);

    const leftoverTemps = (await readdir(scratchDir)).filter((name) => name.endsWith('.tmp.webm'));
    expect(leftoverTemps).toEqual([]);
  });

  it('enforces the full 512 MiB recording ceiling on disposable disk temp with bounded memory and cleanup', async () => {
    const chunkSize = 4 * 1024 * 1024; // 4 MiB (4 in flight = 16 MiB exact queue ceiling)
    const chunkCount = DEFAULT_MAX_OUTPUT_BYTES / chunkSize; // 128 chunks = 512 MiB
    expect(Number.isInteger(chunkCount)).toBe(true);
    expect(DEFAULT_MAX_OUTPUT_BYTES).toBe(512 * 1024 * 1024);

    const tempPath = join(scratchDir, 'ceiling-512mib.tmp.webm');
    const outputPath = join(scratchDir, 'ceiling-512mib.final.webm');
    const reusableChunk = new Uint8Array(chunkSize);
    reusableChunk.fill(0x5a);

    const beforeMem = process.memoryUsage();
    let peakHeapUsedDelta = 0;
    let peakExternalDelta = 0;
    let peakRssDelta = 0;

    const recordMem = () => {
      const mem = process.memoryUsage();
      peakHeapUsedDelta = Math.max(peakHeapUsedDelta, mem.heapUsed - beforeMem.heapUsed);
      peakExternalDelta = Math.max(peakExternalDelta, mem.external - beforeMem.external);
      peakRssDelta = Math.max(peakRssDelta, mem.rss - beforeMem.rss);
    };

    try {
      const sink = await Effect.runPromise(
        makeRecordingSink({
          tempPath,
          outputPath,
          storage,
          maxInFlightChunks: DEFAULT_MAX_IN_FLIGHT_CHUNKS,
          maxInFlightBytes: DEFAULT_MAX_IN_FLIGHT_BYTES,
          maxOutputBytes: DEFAULT_MAX_OUTPUT_BYTES,
        }),
      );

      for (let i = 0; i < chunkCount; i++) {
        reusableChunk[0] = i & 0xff;
        await Effect.runPromise(sink.write(reusableChunk));
        if ((i + 1) % 16 === 0) {
          recordMem();
          const snap = await Effect.runPromise(sink.snapshot);
          expect(snap.inFlightChunks).toBeLessThanOrEqual(DEFAULT_MAX_IN_FLIGHT_CHUNKS);
          expect(snap.inFlightBytes).toBeLessThanOrEqual(DEFAULT_MAX_IN_FLIGHT_BYTES);
        }
      }

      recordMem();
      expect((await stat(tempPath)).size).toBe(DEFAULT_MAX_OUTPUT_BYTES);
      expect(await exists(outputPath)).toBe(false);

      // Even 1 extra byte beyond 512 MiB must fail explicitly without modifying the temp file.
      const overflowExit = await Effect.runPromiseExit(sink.write(new Uint8Array([0x01])));
      expect(Exit.isFailure(overflowExit)).toBe(true);
      if (Exit.isFailure(overflowExit)) {
        const err = overflowExit.cause.reasons.find((r) => r._tag === 'Fail')?.error;
        expect(err).toBeInstanceOf(RecordingSinkError);
        expect((err as RecordingSinkError).reason).toBe('output-size-exceeded');
      }
      expect((await stat(tempPath)).size).toBe(DEFAULT_MAX_OUTPUT_BYTES);

      const finalized = await Effect.runPromise(sink.finalize);
      expect(finalized).toEqual({
        persisted: true,
        outputPath,
        totalBytes: DEFAULT_MAX_OUTPUT_BYTES,
        chunkCount,
      });

      expect(await exists(tempPath)).toBe(false);
      expect((await stat(outputPath)).size).toBe(DEFAULT_MAX_OUTPUT_BYTES);

      // Memory must stay strictly bounded well below the 512 MiB recording ceiling.
      const maxAllowedDelta = 128 * 1024 * 1024;
      expect(peakHeapUsedDelta).toBeLessThan(maxAllowedDelta);
      expect(peakExternalDelta).toBeLessThan(maxAllowedDelta);
      expect(peakRssDelta).toBeLessThan(256 * 1024 * 1024);
    } finally {
      await rm(tempPath, { force: true });
      await rm(outputPath, { force: true });
    }
  }, 60_000);

  it('removes disposable temp file on explicit abort mid-stream without creating outputPath', async () => {
    const tempPath = join(scratchDir, 'abort-midstream.tmp.webm');
    const outputPath = join(scratchDir, 'abort-midstream.final.webm');

    const sink = await Effect.runPromise(
      makeRecordingSink({
        tempPath,
        outputPath,
        storage,
        maxInFlightChunks: DEFAULT_MAX_IN_FLIGHT_CHUNKS,
        maxInFlightBytes: DEFAULT_MAX_IN_FLIGHT_BYTES,
        maxOutputBytes: DEFAULT_MAX_OUTPUT_BYTES,
      }),
    );

    const chunk = makePatternChunk(7, 64 * 1024);
    await Effect.runPromise(sink.write(chunk));
    expect(await exists(tempPath)).toBe(true);

    const aborted = await Effect.runPromise(sink.abort('user-cancelled'));
    expect(aborted).toBe(true);
    expect(await exists(tempPath)).toBe(false);
    expect(await exists(outputPath)).toBe(false);

    const lateExit = await Effect.runPromiseExit(sink.write(chunk));
    expect(Exit.isFailure(lateExit)).toBe(true);
    if (Exit.isFailure(lateExit)) {
      const err = lateExit.cause.reasons.find((r) => r._tag === 'Fail')?.error;
      expect(err).toBeInstanceOf(RecordingSinkError);
      expect((err as RecordingSinkError).reason).toBe('closed');
    }

    const leftoverTemps = (await readdir(scratchDir)).filter((name) => name.endsWith('.tmp.webm'));
    expect(leftoverTemps).toEqual([]);
  });
});
