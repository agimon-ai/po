import { pathToFileURL } from 'node:url';

import { scrubTerminalOutput } from '../services/ansiScrub';
import { fileGeneration, openSinkFile, writeLogSeal } from '../services/logFile';
import { createNodeRunnerPlatform } from './platform';
import { createRunnerTelemetry } from './telemetry';

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const startedAt = Date.now();
  const telemetry = createRunnerTelemetry({
    serviceName: 'po-runner-log-sink',
    packageName: '@agimon-ai/po-runner',
    env: process.env,
    enableLogs: true,
    enableTraces: true,
  });
  const [logPath, maxBytesRaw, donePath, rawPath] = argv;
  let handle: Awaited<ReturnType<typeof openSinkFile>> | undefined;
  let raw: typeof handle;
  try {
    // The scrubbed log is append-only; the ceiling bounds the raw copy, which
    // only interactive runs ask for.
    if (!logPath || !maxBytesRaw || !donePath) {
      throw new Error('logSink requires log, max bytes, and completion paths');
    }
    const platform = createNodeRunnerPlatform();
    handle = await openSinkFile(logPath, 'append', platform);
    let written = (await handle.stat()).size;
    let chunks = 0;
    // The pane's bytes before anything is taken out of them. Scrubbing exists so
    // the log stays worth grepping, and it is exactly what makes the log useless
    // to a terminal, so an attached view needs its own faithful copy.
    const rawCeiling = Number.parseInt(maxBytesRaw, 10);
    let rawWritten = 0;
    const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
    if (rawPath) raw = await openSinkFile(rawPath, 'replace', platform);
    for await (const chunk of process.stdin) {
      const rawBytes = chunk instanceof Uint8Array ? chunk : new TextEncoder().encode(String(chunk));
      const source = decoder.decode(rawBytes, { stream: true });
      if (raw !== undefined) {
        // A terminal that scrolls all day must not fill the disk. Past the
        // ceiling the copy starts over: a reader attaching later wants the
        // recent screen, and no part of this is the record of the run.
        if (rawWritten + rawBytes.byteLength > rawCeiling) {
          const previous = raw;
          raw = await openSinkFile(rawPath as string, 'replace', platform);
          await previous.close();
          rawWritten = 0;
        }
        await raw.writeFile(rawBytes);
        rawWritten += rawBytes.byteLength;
      }
      const text = scrubTerminalOutput(source);
      if (!text) continue;
      const bytes = new TextEncoder().encode(text);
      await handle.writeFile(bytes);
      written += bytes.byteLength;
      chunks += 1;
    }
    const remaining = scrubTerminalOutput(decoder.decode());
    if (remaining) {
      const bytes = new TextEncoder().encode(remaining);
      await handle.writeFile(bytes);
      written += bytes.byteLength;
    }
    const log = { bytes: written, generation: fileGeneration(await handle.statBigInt()) };
    const retained =
      raw === undefined ? undefined : { bytes: rawWritten, generation: fileGeneration(await raw.statBigInt()) };
    await handle.close();
    handle = undefined;
    await raw?.close();
    raw = undefined;
    await writeLogSeal(donePath, { log, ...(retained === undefined ? {} : { raw: retained }) }, platform);
    await telemetry.recordEvent('po_runner.file_sink_finished', {
      outcome: 'completed',
      'runner.chunk_count': chunks,
      'runner.bytes_written': written,
      duration_ms: Date.now() - startedAt,
    });
    return 0;
  } catch (error) {
    await telemetry
      .recordError('po_runner.file_sink_failed', error, { duration_ms: Date.now() - startedAt })
      .catch((cause: unknown) => {
        process.emitWarning(new Error('Failed to report runner log sink error', { cause }));
      });
    throw error;
  } finally {
    for (const file of [handle, raw]) {
      await file?.close().catch((cause: unknown) => {
        process.emitWarning(new Error('Failed to close runner log sink file', { cause }));
      });
    }
    await telemetry.shutdown().catch((cause: unknown) => {
      process.emitWarning(new Error('Failed to shut down runner log sink telemetry', { cause }));
    });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    },
  );
}
