import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';

import { expect, it, vi } from 'vitest';

import { main } from '../../src/bin/logSink';
import { fileGeneration, readLogSeal } from '../../src/services/logFile';
import { createTestRunnerPlatform } from '../helpers/platform';

it('drains the binary owner on failure without writing telemetry to stdout', async () => {
  const exports: string[] = [];
  const collector = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += String(chunk);
    exports.push(body);
    response.setHeader('content-type', 'application/json');
    response.end('{}');
  });
  collector.listen(0, '127.0.0.1');
  await once(collector, 'listening');
  const address = collector.address();
  if (!address || typeof address === 'string') throw new Error('Missing collector address');
  vi.stubEnv('OTEL_SDK_DISABLED', 'false');
  vi.stubEnv('AGENT_TELEMETRY_DISABLED', '0');
  vi.stubEnv('OTEL_EXPORTER_OTLP_ENDPOINT', `http://127.0.0.1:${address.port}`);
  vi.stubEnv('OTEL_EXPORTER_OTLP_LOGS_ENDPOINT', '');
  vi.stubEnv('OTEL_EXPORTER_OTLP_TRACES_ENDPOINT', '');
  const stdout = vi.spyOn(process.stdout, 'write');
  try {
    await expect(main([])).rejects.toThrow('logSink requires log, max bytes, and completion paths');
    expect(exports).toHaveLength(1);
    expect(exports[0]).toContain('po_runner.file_sink_failed');
    expect(exports[0]).not.toContain('completion paths');
    expect(stdout).not.toHaveBeenCalled();
  } finally {
    stdout.mockRestore();
    vi.unstubAllEnvs();
    await new Promise<void>((resolve) => collector.close(() => resolve()));
  }
});

it('publishes completion after scrubbing the full log and rolling over the raw capture', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'po-runner-log-sink-'));
  const log = join(directory, 'log');
  const raw = join(directory, 'raw');
  const done = join(directory, 'done');
  const redraw = Buffer.from('old\r\u001b[2K\u001b[31mred\u001b[0m');
  const recent = Buffer.from('recent');
  const stdin = vi
    .spyOn(process, 'stdin', 'get')
    .mockReturnValue(Readable.from([redraw, recent]) as typeof process.stdin);
  vi.stubEnv('OTEL_SDK_DISABLED', 'true');
  try {
    await expect(main([log, String(redraw.length), done, raw])).resolves.toBe(0);
    expect(await readFile(log, 'utf8')).toBe('\u001b[31mred\u001b[0mrecent');
    expect(await readFile(raw)).toEqual(recent);
    const logInfo = await stat(log, { bigint: true });
    const rawInfo = await stat(raw, { bigint: true });
    const platform = createTestRunnerPlatform(directory);
    expect(await readLogSeal(done, false, platform)).toEqual({
      bytes: Number(logInfo.size),
      generation: fileGeneration(logInfo),
    });
    expect(await readLogSeal(done, true, platform)).toEqual({
      bytes: recent.length,
      generation: fileGeneration(rawInfo),
    });
  } finally {
    stdin.mockRestore();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  }
});
