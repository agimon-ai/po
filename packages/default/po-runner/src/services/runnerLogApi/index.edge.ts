import type { PoApi } from '@agimon-ai/po-core/packageApi';
import { Effect, Stream } from 'effect';
import { Hono } from 'hono';

import { DEFAULT_LINES, MAX_LINES, MAX_OUTPUT_BYTES, STATE_POLL_MS } from '../../constants/runnerLogApi';
import { RUNNER_UNAVAILABLE_MESSAGE } from '../../constants/runners';
import { RUNNER_API_BASE_PATH } from '../../constants/webRunnerLog';
import { routes } from '../../types/apiRoutes';
import type { OutputPart } from '../../types/logTail';
import type { RunnerLogResponse, RunnerOutputResponse } from '../../types/webRunnerLog';
import { edgeOutputBytes } from '../edgeBash/output';
import type { EdgeRunnerRecord, EdgeRunnerSession } from '../edgeBash/type';
import { retainedEdgeRun } from '../edgeRunStore';
import { base64, followOutput, sseResponse } from './follow';

function readPart(record: EdgeRunnerRecord, from: number, prior?: string): OutputPart {
  const tail = edgeOutputBytes(record);
  const generation = record.run.id;
  const size = record.droppedBytes + tail.length;
  const reset = from < record.droppedBytes || from > size || (prior !== undefined && prior !== generation);
  const start = reset ? record.droppedBytes : from;
  const index = start - record.droppedBytes;
  const bytes = tail.subarray(index, index + MAX_OUTPUT_BYTES);
  const offset = start + bytes.length;
  const hasMore = offset < size;
  return {
    bytes,
    start,
    offset,
    generation,
    size,
    reset,
    exists: true,
    hasMore,
    ended: record.run.state !== 'running' && !hasMore,
    truncated: reset && record.truncated,
  };
}

/** Foreground output is read only from the records of the session root that mounts this API. */
export function createRunnerLogApi(owned: EdgeRunnerSession | undefined): Hono {
  const app = new Hono();
  for (const route of [routes.log, routes.logRead, routes.logStream]) {
    app.get(route.path, async (c) => {
      if (owned?.history) await owned.history;
      if (!owned || (!owned.available && owned.runs.size === 0))
        return c.json({ error: RUNNER_UNAVAILABLE_MESSAGE, code: 'unavailable' }, 503);
      const record = owned.runs.get(c.req.param('runId'));
      if (!record || !retainedEdgeRun(record.run))
        return c.json({ error: `No runner '${c.req.param('runId')}' in this session.`, code: 'not_found' }, 404);
      const value = c.req.query('from');
      const from = value === undefined ? 0 : Number(value);
      if ((value !== undefined && !/^\d+$/u.test(value)) || !Number.isSafeInteger(from) || from < 0)
        return c.json({ error: 'Expected a non-negative safe integer byte offset.', code: 'bad_offset' }, 400);
      const prior = c.req.query('generation');
      if (route === routes.logRead) {
        const part = readPart(record, from, prior);
        const body: RunnerOutputResponse = {
          chunk: base64(part.bytes),
          offset: part.offset,
          generation: part.generation,
          reset: part.reset,
          exists: true,
          hasMore: part.hasMore,
          ended: part.ended === true,
        };
        return c.json(body);
      }
      if (route === routes.logStream) {
        const stream = Stream.unwrap(
          Effect.sync(() => {
            let offset = from;
            let generation = prior;
            const read = Effect.sync(() => {
              const current = owned.runs.get(record.run.id);
              if (!current || !retainedEdgeRun(current.run)) return undefined;
              const part = readPart(current, offset, generation);
              generation = part.generation;
              offset = part.offset;
              return part;
            });
            return followOutput(read, from, false, STATE_POLL_MS);
          }),
        );
        return sseResponse(stream, c.req.raw.signal);
      }
      const bytes = edgeOutputBytes(record);
      const number = (key: string, fallback: number) => {
        const parsed = Number.parseInt(c.req.query(key) ?? '', 10);
        return Number.isFinite(parsed) && parsed >= 0 ? Math.min(parsed, MAX_LINES) : fallback;
      };
      const limit = number('lines', DEFAULT_LINES);
      const contextLines = number('contextLines', 0);
      const lines = record.output === '' ? [] : record.output.replace(/\n$/u, '').split('\n');
      const grep = c.req.query('grep');
      const ignoreCase = c.req.query('ignoreCase') === 'true';
      const matches = new Set<number>();
      if (grep)
        lines.forEach((line, index) => {
          if ((ignoreCase ? line.toLowerCase() : line).includes(ignoreCase ? grep.toLowerCase() : grep))
            for (let i = Math.max(0, index - contextLines); i <= Math.min(lines.length - 1, index + contextLines); i++)
              matches.add(i);
        });
      const indexes = lines.map((_, index) => index).filter((index) => !grep || matches.has(index));
      const selected = limit === 0 ? [] : indexes.slice(-limit);
      const body: RunnerLogResponse = {
        runId: record.run.id,
        running: record.run.state === 'running',
        generation: record.run.id,
        text: selected.map((index) => lines[index]).join('\n'),
        lineCount: selected.length,
        totalLines: lines.length,
        fileSize: record.droppedBytes + bytes.length,
        completeBytes: record.droppedBytes + bytes.lastIndexOf(0x0a) + 1,
        path: record.run.logPath,
        exists: true,
        truncated: record.truncated,
        ...(grep ? { lineNumbers: selected.map((index) => index + 1) } : {}),
      };
      return c.json(body);
    });
  }
  app.all('*', (c) => c.json({ error: RUNNER_UNAVAILABLE_MESSAGE, code: 'unavailable' }, 503));
  return app;
}

/** The session root hands over its own run records, so no other session's output is reachable from here. */
export function createRunnerApi(root: { runners?: EdgeRunnerSession }): PoApi {
  return {
    basePath: RUNNER_API_BASE_PATH,
    start: () => {
      const app = createRunnerLogApi(root.runners);
      return { fetch: (request) => app.fetch(request), close: () => undefined };
    },
  };
}
