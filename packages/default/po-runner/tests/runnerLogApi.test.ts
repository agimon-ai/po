import fs from 'node:fs';
import { createServer, get } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import type { TSchema } from 'typebox';
import { Value } from 'typebox/value';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { MAX_OUTPUT_BYTES } from '../src/constants/runnerLogApi';
import { apiContracts } from '../src/schemas/apiContracts';
import { fileGeneration, writeLogSeal } from '../src/services/logFile';
import { OutputCursor } from '../src/services/logTail';
import { createRunnerLogApi } from '../src/services/runnerLogApi';
import { RunnerPaths, runnerStateDirFor } from '../src/services/runnerPaths';
import { supervisorPaths } from '../src/services/runnerSupervisor';
import type { IRmuxBackend } from '../src/types/rmuxBackend';
import type { RunnerRecord } from '../src/types/runnerRegistry';
import type {
  RunnerLogResponse,
  RunnerLogStreamEvent,
  RunnerOutputResponse,
  RunnerScreenEvent,
} from '../src/types/webRunnerLog';
import { createTestRunnerPlatform } from './helpers/platform';

const SESSION = 'session-a';
const RUN = 'runner-a';
const platform = createTestRunnerPlatform();

let cleanups: Array<() => void> = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function freshStore(): string {
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'po-runner-api-'));
  cleanups.push(() => fs.rmSync(store, { recursive: true, force: true }));
  return store;
}

/** Writes a runner record and its log the way the registry lays them out. */
function writeRun(store: string, overrides: Partial<RunnerRecord> = {}, logText?: string): RunnerRecord {
  const logsDir = path.join(store, SESSION, 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const record: RunnerRecord = {
    id: RUN,
    name: 'fixture',
    pid: 42,
    command: 'printf fixture',
    cwd: '/repo',
    logPath: path.join(logsDir, `${overrides.id ?? RUN}.log`),
    interactive: false,
    sessionId: SESSION,
    startedAt: new Date().toISOString(),
    state: 'running',
    promoted: true,
    backend: 'native',
    hostPid: 7,
    ...overrides,
  };
  const stateDir = runnerStateDirFor(store, record.sessionId, platform);
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, `${record.id}.json`), JSON.stringify(record));
  if (logText !== undefined) fs.writeFileSync(record.logPath, logText);
  return record;
}

async function seal(store: string, record: RunnerRecord, screen = false): Promise<void> {
  const output = (file: string) => {
    const stat = fs.statSync(file, { bigint: true });
    return { bytes: Number(stat.size), generation: fileGeneration(stat) };
  };
  await writeLogSeal(
    supervisorPaths(runnerStateDirFor(store, SESSION, platform), record.id, platform).logDone,
    {
      log: output(record.logPath),
      ...(screen ? { raw: output(`${record.logPath}.raw`) } : {}),
    },
    platform,
  );
}

function eventsOf<T>(text: string): T[] {
  return [...text.matchAll(/^data: (.+)$/gmu)].map((match) => JSON.parse(match[1]!) as T);
}

function logUrl(runId: string, query = ''): string {
  return `http://session/runners/${runId}/log${query}`;
}

/** The app as a session server mounts it: one session, named once at start. */
function appFor(store: string, sessionId = SESSION) {
  return createRunnerLogApi({ storeDir: store, sessionId, platform });
}

describe('the runner log API', () => {
  it('answers a bounded tail of the run its record names', async () => {
    const store = freshStore();
    writeRun(store, {}, 'first\nsecond\nthird\n');
    const app = appFor(store);

    const response = await app.fetch(new Request(logUrl(RUN)));
    expect(response.status).toBe(200);
    const body = (await response.json()) as RunnerLogResponse;
    expect(body.runId).toBe(RUN);
    expect(body.running).toBe(true);
    expect(body.exists).toBe(true);
    expect(body.totalLines).toBe(3);
    expect(body.text.split('\n').filter((line) => line !== '')).toEqual(['first', 'second', 'third']);
  });

  it('reads admitted session temp logs without trusting another session record', async () => {
    const cwd = freshStore();
    const env = {
      PO_SESSION_TEMP_DIR: cwd,
      PO_RUNNER_LOG_DIR: 'logs-output',
      PI_CODING_AGENT_DIR: path.join(cwd, 'agent'),
    };
    const paths = new RunnerPaths(cwd, env, platform);
    const logPath = paths.logPathFor(RUN, SESSION);
    fs.mkdirSync(paths.logDirectory(SESSION), { recursive: true });
    fs.mkdirSync(paths.stateDirectory(SESSION), { recursive: true });
    fs.writeFileSync(logPath, 'worktree output\n');
    fs.writeFileSync(
      paths.statePathFor(RUN, SESSION),
      JSON.stringify({
        id: RUN,
        name: 'task',
        pid: 42,
        command: 'pwd',
        cwd,
        logPath,
        interactive: false,
        sessionId: SESSION,
        startedAt: new Date().toISOString(),
        state: 'running',
        promoted: true,
        backend: 'native',
        hostPid: 7,
      }),
    );
    const app = createRunnerLogApi({ cwd, environment: env, sessionId: SESSION, platform });
    expect((await app.fetch(new Request(logUrl(RUN)))).status).toBe(200);
    const foreign = createRunnerLogApi({ cwd, environment: env, sessionId: 'foreign-session', platform });
    expect((await foreign.fetch(new Request(logUrl(RUN)))).status).toBe(404);
  });

  it('greps a literal substring with context, case-folded on request', async () => {
    const store = freshStore();
    writeRun(store, {}, 'alpha\nNEEDLE here\nbravo\ncharlie\nneedle again\ndelta\n');
    const app = appFor(store);

    const matched = await app.fetch(new Request(logUrl(RUN, '?grep=needle&ignoreCase=true&contextLines=1')));
    const body = (await matched.json()) as RunnerLogResponse;
    const lines = body.text.split('\n').filter((line) => line !== '');
    expect(lines).toEqual(['alpha', 'NEEDLE here', 'bravo', 'charlie', 'needle again', 'delta']);
    // The whole file is still reported, so a filtered view can say what it left out.
    expect(body.totalLines).toBe(6);

    const exact = await app.fetch(new Request(logUrl(RUN, '?grep=NEEDLE')));
    const exactBody = (await exact.json()) as RunnerLogResponse;
    expect(exactBody.text.split('\n').filter((line) => line !== '')).toEqual(['NEEDLE here']);
  });

  it('reports a run whose log file does not exist yet rather than failing', async () => {
    const store = freshStore();
    writeRun(store);
    const app = appFor(store);

    const body = (await (await app.fetch(new Request(logUrl(RUN)))).json()) as RunnerLogResponse;
    expect(body.exists).toBe(false);
    expect(body.text).toBe('');
  });

  it('reports a finished run as not running, so the page stops offering to follow it', async () => {
    const store = freshStore();
    const record = writeRun(
      store,
      {
        state: 'completed',
        exit: { reason: 'completed', code: 0, signal: null, finishedAt: new Date().toISOString() },
      },
      'done\n',
    );
    await seal(store, record);
    const app = appFor(store);

    const body = (await (await app.fetch(new Request(logUrl(RUN)))).json()) as RunnerLogResponse;
    expect(body.running).toBe(false);
  });

  it('refuses a runner the session does not have', async () => {
    const store = freshStore();
    writeRun(store, {}, 'x\n');
    const app = appFor(store);

    expect((await app.fetch(new Request(logUrl('nope')))).status).toBe(404);
  });

  it("cannot reach another session's runs, because the session is the host", async () => {
    const store = freshStore();
    writeRun(store, {}, 'x\n');
    // Same store on disk, a server that owns a different session: the run is
    // simply not there, and no parameter a caller could set would reach it.
    const app = appFor(store, 'a-different-session');

    expect((await app.fetch(new Request(logUrl(RUN)))).status).toBe(404);
  });

  it('never lets a runner id climb out of the session directory', async () => {
    const store = freshStore();
    writeRun(store, {}, 'x\n');
    const app = appFor(store);

    for (const runId of ['..', '..%2F..%2Fetc%2Fpasswd', 'a%2Fb']) {
      const response = await app.fetch(new Request(logUrl(SESSION, runId)));
      expect(response.status, runId).not.toBe(200);
    }
    for (const sessionId of ['..', '..%2F..', 'a%2Fb']) {
      const response = await app.fetch(new Request(logUrl(sessionId, RUN)));
      expect(response.status, sessionId).not.toBe(200);
    }
  });

  it('refuses a record whose log path points outside the session logs directory', async () => {
    const store = freshStore();
    const outside = path.join(store, 'elsewhere.log');
    fs.writeFileSync(outside, 'secret\n');
    // A record is written by another process, so its own claim about where its
    // log lives is checked rather than believed.
    writeRun(store, { logPath: outside });
    const app = appFor(store);

    expect((await app.fetch(new Request(logUrl(RUN)))).status).toBe(404);
  });

  it('waits for a delayed seal, drains a multi-chunk backlog and flushes an unterminated line', async () => {
    const store = freshStore();
    const record = writeRun(store, {}, 'already read\n');
    const app = appFor(store);
    const response = await app.fetch(new Request(`${logUrl(RUN)}/stream?from=13`));
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    writeRun(store, {
      state: 'completed',
      exit: { reason: 'completed', code: 0, signal: null, finishedAt: new Date().toISOString() },
    });
    const drained = response.text();
    const finite = (await (await app.request(`${logUrl(RUN)}/read?from=13`)).json()) as RunnerOutputResponse;
    expect(finite.ended).toBe(false);
    const backlog = `fresh line\n${'x'.repeat(MAX_OUTPUT_BYTES + 5)}\nlast €`;
    fs.appendFileSync(record.logPath, backlog);
    await seal(store, record);
    const events = eventsOf<RunnerLogStreamEvent>(await drained);
    const lines = events.flatMap((event) => event.lines);
    expect(lines).toEqual(['fresh line', 'x'.repeat(MAX_OUTPUT_BYTES), 'last €']);
    expect(events[0]?.offset).toBe(24);
    expect(events.some((event) => event.truncated)).toBe(true);
    expect(events.at(-1)).toMatchObject({
      ended: true,
      offset: 13 + Buffer.byteLength(backlog),
      generation: expect.any(String),
    });
    expect(events.at(-1)?.incomplete).toBeUndefined();
  });

  it('marks missing seals incomplete and detects replacement since a snapshot', async () => {
    const store = freshStore();
    const record = writeRun(store, {}, 'old\n');
    const app = appFor(store);
    const snapshot = (await (await app.request(logUrl(RUN))).json()) as RunnerLogResponse;
    fs.writeFileSync(`${record.logPath}.tmp`, 'replaced and longer\nlast');
    fs.renameSync(`${record.logPath}.tmp`, record.logPath);
    writeRun(store, {
      state: 'completed',
      exit: { reason: 'completed', code: 0, signal: null, finishedAt: new Date(Date.now() - 5000).toISOString() },
    });
    const response = await app.request(
      `${logUrl(RUN)}/stream?from=${snapshot.completeBytes}&generation=${snapshot.generation}`,
    );
    const events = eventsOf<RunnerLogStreamEvent>(await response.text());
    expect(events[0]).toMatchObject({ reset: true, lines: ['replaced and longer'] });
    expect(events[0]?.generation).not.toBe(snapshot.generation);
    expect(events.at(-1)).toMatchObject({ ended: true, incomplete: true, lines: ['last'] });
  });

  it('closes the scoped descriptor on request abort even when the consumer stops pulling', async () => {
    const store = freshStore();
    writeRun(store, {}, 'first\nsecond\n');
    const closed = vi.spyOn(OutputCursor.prototype, 'close');
    const reads = vi.spyOn(OutputCursor.prototype, 'read');
    const abort = new AbortController();
    const response = await appFor(store).fetch(new Request(`${logUrl(RUN)}/stream`, { signal: abort.signal }));
    const reader = response.body!.getReader();
    expect((await reader.read()).done).toBe(false);
    expect(reads).toHaveBeenCalledTimes(1);
    closed.mockClear();
    abort.abort();
    await vi.waitFor(() => expect(closed).toHaveBeenCalledTimes(1));
    expect((await reader.read()).done).toBe(true);
    expect(reads).toHaveBeenCalledTimes(1);
  });
});

describe.each(['log', 'screen'] as const)('finite %s reads', (surface) => {
  const interactive = { interactive: true, backend: 'rmux' as const, backendTarget: `po-runner-${RUN}` };
  const url = (runId = RUN, query = '') => `http://session/runners/${runId}/${surface}/read${query}`;
  const outputPath = (record: RunnerRecord) => `${record.logPath}${surface === 'screen' ? '.raw' : ''}`;
  const read = async (app: ReturnType<typeof appFor>, query = ''): Promise<RunnerOutputResponse> => {
    const response = await app.fetch(new Request(url(RUN, query)));
    const body = await response.json();
    const contract = apiContracts.http.find(({ id }) => id === `runner.${surface}.read`)!;
    expect(Value.Check(contract.responses[String(response.status)].schema as TSchema, body)).toBe(true);
    return body as RunnerOutputResponse;
  };

  it('bounds and resumes byte chunks without losing UTF-8 or terminal bytes, then reports completion', async () => {
    const store = freshStore();
    const record = writeRun(store, { ...interactive, state: 'completed' });
    const bytes = Buffer.from(`${'x'.repeat(MAX_OUTPUT_BYTES - 1)}é\u001b[32m${'y'.repeat(MAX_OUTPUT_BYTES)}\n`);
    fs.writeFileSync(record.logPath, 'log\n');
    fs.writeFileSync(outputPath(record), bytes);
    await seal(store, record, surface === 'screen');
    const app = appFor(store);
    const chunks: Buffer[] = [];
    let offset = 0;
    let body: RunnerOutputResponse;
    do {
      body = await read(app, `?from=${offset}`);
      const chunk = Buffer.from(body.chunk, 'base64');
      expect(chunk.length).toBeLessThanOrEqual(MAX_OUTPUT_BYTES);
      expect(body.offset).toBe(offset + chunk.length);
      expect(body.reset).toBe(false);
      expect(body.ended).toBe(!body.hasMore);
      chunks.push(chunk);
      offset = body.offset;
    } while (body.hasMore);
    expect(Buffer.concat(chunks)).toEqual(bytes);
    expect(body.ended).toBe(true);
    expect((await read(app, `?from=${offset}`)).chunk).toBe('');
  });

  it('follows appended bytes and resets explicitly when the output is truncated', async () => {
    const store = freshStore();
    const record = writeRun(store, interactive);
    const file = outputPath(record);
    fs.writeFileSync(file, 'first\n');
    const app = appFor(store);
    const first = await read(app);
    expect(first.ended).toBe(false);
    fs.appendFileSync(file, 'next\n');
    const next = await read(app, `?from=${first.offset}`);
    expect(Buffer.from(next.chunk, 'base64').toString()).toBe('next\n');
    expect(next.offset).toBe(11);
    fs.writeFileSync(file, 'new\n');
    const reset = await read(app, `?from=${next.offset}`);
    expect(reset.reset).toBe(true);
    expect(reset.offset).toBe(4);
    expect(Buffer.from(reset.chunk, 'base64').toString()).toBe('new\n');
  });

  it('answers missing and idle output without holding a request open', async () => {
    const store = freshStore();
    const record = writeRun(store, interactive);
    const app = appFor(store);
    expect(await read(app)).toEqual({
      chunk: '',
      offset: 0,
      reset: false,
      exists: false,
      hasMore: false,
      ended: false,
    });
    fs.writeFileSync(outputPath(record), '');
    expect(await read(app)).toMatchObject({
      chunk: '',
      offset: 0,
      reset: false,
      exists: true,
      hasMore: false,
      ended: false,
    });
    writeRun(store, {
      ...interactive,
      state: 'completed',
      exit: { reason: 'completed', code: 0, signal: null, finishedAt: new Date(Date.now() - 5000).toISOString() },
    });
    expect(await read(app)).toMatchObject({ ended: true, incomplete: true });
  });

  it('detects raw replacement after regrowth and drains completed output', async () => {
    if (surface !== 'screen') return;
    const store = freshStore();
    const record = writeRun(store, interactive);
    const file = outputPath(record);
    const app = appFor(store);
    const missing = await read(app);
    expect(missing.generation).toBeUndefined();
    fs.writeFileSync(file, 'old');
    const first = await read(app);
    expect(first.generation).toEqual(expect.any(String));
    expect(first.reset).toBe(false);
    fs.writeFileSync(`${file}.tmp`, 'replacement longer than old');
    fs.renameSync(`${file}.tmp`, file);
    writeRun(store, { ...interactive, state: 'completed' }, 'log\n');
    await seal(store, record, true);
    const replaced = await read(app, `?from=${first.offset}&generation=${first.generation}`);
    expect(replaced.reset).toBe(true);
    expect(replaced.generation).not.toBe(first.generation);
    expect(Buffer.from(replaced.chunk, 'base64').toString()).toBe('replacement longer than old');
    expect(replaced.ended).toBe(true);
    const idle = await read(app, `?from=${replaced.offset}&generation=${replaced.generation}`);
    expect(idle.reset).toBe(false);
    expect(idle.chunk).toBe('');
  });

  it('rejects malformed and unsafe offsets rather than partially parsing them', async () => {
    const store = freshStore();
    writeRun(store, interactive);
    const app = appFor(store);
    for (const from of ['', '-1', '1.5', '1e2', '12junk', '+1', '9007199254740992']) {
      expect((await app.fetch(new Request(url(RUN, `?from=${encodeURIComponent(from)}`)))).status, from).toBe(400);
    }
  });

  it('rejects missing, foreign and traversal run IDs and escaped log paths', async () => {
    const store = freshStore();
    writeRun(store, interactive);
    const app = appFor(store);
    expect((await app.fetch(new Request(url('missing')))).status).toBe(404);
    expect((await appFor(store, 'foreign').fetch(new Request(url()))).status).toBe(404);
    expect((await app.fetch(new Request(url('..%2Foutside')))).status).toBe(404);
    writeRun(store, { ...interactive, logPath: path.join(store, 'outside.log') });
    expect((await app.fetch(new Request(url()))).status).toBe(404);
  });

  it('refuses output symlinks instead of reading outside the session', async () => {
    const store = freshStore();
    const record = writeRun(store, interactive);
    const outside = path.join(store, 'secret');
    fs.writeFileSync(outside, 'private bytes');
    fs.symlinkSync(outside, outputPath(record));
    const app = appFor(store);
    expect((await app.fetch(new Request(url()))).status).toBe(404);
    if (surface === 'log') expect((await app.fetch(new Request(logUrl(RUN)))).status).toBe(404);
    fs.unlinkSync(outputPath(record));
    expect((await read(app)).exists).toBe(false);
  });

  it('refuses a symlinked parent directory that escapes the session', async () => {
    const store = freshStore();
    const outside = path.join(store, 'outside');
    fs.mkdirSync(outside);
    const logsDir = path.join(store, SESSION, 'logs');
    writeRun(store, { ...interactive, logPath: path.join(logsDir, 'linked', 'output') });
    fs.symlinkSync(outside, path.join(logsDir, 'linked'));
    fs.writeFileSync(path.join(outside, surface === 'screen' ? 'output.raw' : 'output'), 'private bytes');
    expect((await appFor(store).fetch(new Request(url()))).status).toBe(404);
  });

  it('does not accept forged session ownership in a local record', async () => {
    const store = freshStore();
    const record = writeRun(store, interactive);
    fs.writeFileSync(
      path.join(runnerStateDirFor(store, SESSION, platform), `${RUN}.json`),
      JSON.stringify({ ...record, sessionId: 'foreign' }),
    );
    expect((await appFor(store).fetch(new Request(url()))).status).toBe(404);
  });
});

/**
 * The attached pane.
 *
 * These routes are the only ones in the package that reach a live process, and
 * the input one is the only one that writes, so most of what is worth testing
 * is what they refuse.
 */
describe('the runner screen routes', () => {
  const interactiveRun = { interactive: true, backend: 'rmux' as const, backendTarget: `po-runner-${RUN}` };

  function paneDouble(overrides: Partial<IRmuxBackend> = {}): IRmuxBackend {
    return {
      launch: async () => undefined,
      watch: async () => undefined,
      readOutcome: async () => undefined,
      stop: async () => false,
      input: async () => true,
      capture: async () => 'a screen',
      get: () => undefined,
      ...overrides,
    };
  }

  function screenUrl(runId: string, suffix: string): string {
    return `http://session/runners/${runId}/screen${suffix}`;
  }

  it('finite screen reads retain all pane eligibility checks', async () => {
    const store = freshStore();
    const app = appFor(store);
    for (const override of [
      { interactive: false },
      { backend: 'native' as const },
      { backendTarget: undefined },
      { backendTarget: '../foreign' },
    ]) {
      writeRun(store, { ...interactiveRun, ...override });
      expect((await app.fetch(new Request(screenUrl(RUN, '/read')))).status).toBe(404);
    }
  });

  it('idle finite reads finish before another input request in a serialized caller', async () => {
    const store = freshStore();
    writeRun(store, interactiveRun);
    const sent: string[] = [];
    const app = createRunnerLogApi({
      storeDir: store,
      sessionId: SESSION,
      platform,
      pane: paneDouble({
        input: async (_target, text) => {
          sent.push(text);
          return true;
        },
      }),
    });
    const read = await app.fetch(new Request(screenUrl(RUN, '/read')));
    const body = (await read.json()) as RunnerOutputResponse;
    expect(body.ended).toBe(false);
    const input = await app.fetch(
      new Request(screenUrl(RUN, '/input'), { method: 'POST', body: JSON.stringify({ text: 'x' }) }),
    );
    expect(input.status).toBe(200);
    expect(sent).toEqual(['x']);
  });

  it('refuses to attach to a runner that was not started interactive', async () => {
    const store = freshStore();
    writeRun(store, {});
    const app = createRunnerLogApi({ storeDir: store, sessionId: SESSION, pane: paneDouble(), platform });

    const response = await app.fetch(new Request(screenUrl(RUN, '/stream')));

    expect(response.status).toBe(404);
  });

  it('refuses to attach to a runner backed by a plain subprocess, which has no pane', async () => {
    const store = freshStore();
    writeRun(store, { interactive: true, backend: 'native', backendTarget: undefined });
    const app = createRunnerLogApi({ storeDir: store, sessionId: SESSION, pane: paneDouble(), platform });

    expect((await app.fetch(new Request(screenUrl(RUN, '/stream')))).status).toBe(404);
  });

  it('refuses input to a finished runner, whose pane is gone', async () => {
    const store = freshStore();
    writeRun(store, {
      ...interactiveRun,
      state: 'completed',
      exit: { reason: 'completed', code: 0, signal: null, finishedAt: new Date().toISOString() },
    });
    const app = createRunnerLogApi({ storeDir: store, sessionId: SESSION, pane: paneDouble(), platform });

    const response = await app.fetch(
      new Request(screenUrl(RUN, '/input'), { method: 'POST', body: JSON.stringify({ text: 'y\n' }) }),
    );

    expect(response.status).toBe(404);
  });

  it('does not let another session type into this one\u2019s runner', async () => {
    const store = freshStore();
    writeRun(store, interactiveRun);
    const app = createRunnerLogApi({ storeDir: store, sessionId: 'someone-else', pane: paneDouble(), platform });

    const response = await app.fetch(
      new Request(screenUrl(RUN, '/input'), { method: 'POST', body: JSON.stringify({ text: 'y\n' }) }),
    );

    expect(response.status).toBe(404);
  });

  it('rejects a body that is not text, rather than passing it to the pane', async () => {
    const store = freshStore();
    writeRun(store, interactiveRun);
    const sent: string[] = [];
    const app = createRunnerLogApi({
      storeDir: store,
      sessionId: SESSION,
      platform,
      pane: paneDouble({
        input: async (_target, text) => {
          sent.push(text);
          return true;
        },
      }),
    });

    const empty = await app.fetch(
      new Request(screenUrl(RUN, '/input'), { method: 'POST', body: JSON.stringify({ text: '' }) }),
    );
    const wrong = await app.fetch(
      new Request(screenUrl(RUN, '/input'), { method: 'POST', body: JSON.stringify({ text: 42 }) }),
    );

    expect(empty.status).toBe(400);
    expect(wrong.status).toBe(400);
    expect(sent).toEqual([]);
  });

  it('caps how much one keystroke batch may carry', async () => {
    const store = freshStore();
    writeRun(store, interactiveRun);
    const app = createRunnerLogApi({ storeDir: store, sessionId: SESSION, pane: paneDouble(), platform });

    const response = await app.fetch(
      new Request(screenUrl(RUN, '/input'), { method: 'POST', body: JSON.stringify({ text: 'x'.repeat(4097) }) }),
    );

    expect(response.status).toBe(413);
  });

  it('sends the text to the pane the record names', async () => {
    const store = freshStore();
    writeRun(store, interactiveRun);
    const sent: { target: string; text: string }[] = [];
    const app = createRunnerLogApi({
      storeDir: store,
      sessionId: SESSION,
      platform,
      pane: paneDouble({
        input: async (target, text) => {
          sent.push({ target, text });
          return true;
        },
      }),
    });

    const response = await app.fetch(
      new Request(screenUrl(RUN, '/input'), { method: 'POST', body: JSON.stringify({ text: 'yes\n' }) }),
    );

    expect(response.status).toBe(200);
    expect(sent).toEqual([{ target: `po-runner-${RUN}`, text: 'yes\n' }]);
  });

  it('streams the unscrubbed bytes beside the log, which is what a terminal needs', async () => {
    const store = freshStore();
    const record = writeRun(store, interactiveRun, 'scrubbed\n');
    // The sink keeps the pane's own output here; the log beside it has had the
    // cursor movement taken out and could not drive a terminal.
    const coloured = '\u001b[32mgreen\u001b[0m\u001b[2K\r$ ';
    fs.writeFileSync(`${record.logPath}.raw`, coloured);
    const app = createRunnerLogApi({ storeDir: store, sessionId: SESSION, pane: paneDouble(), platform });

    const response = await app.fetch(new Request(screenUrl(RUN, '/stream?from=0')));
    expect(response.status).toBe(200);

    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    let seen = '';
    let delivered: string | undefined;
    while (delivered === undefined) {
      const { value, done } = await reader.read();
      if (done) break;
      seen += value;
      const data = /^data: (.*)$/mu.exec(seen);
      if (data?.[1] !== undefined) {
        const event = JSON.parse(data[1]) as { chunk: string };
        if (event.chunk !== '') delivered = event.chunk;
      }
    }
    await reader.cancel();

    expect(Buffer.from(delivered ?? '', 'base64').toString('utf8')).toBe(coloured);
  }, 15_000);

  it('reports a pane that would not take the input rather than claiming success', async () => {
    const store = freshStore();
    writeRun(store, interactiveRun);
    const app = createRunnerLogApi({
      storeDir: store,
      sessionId: SESSION,
      platform,
      pane: paneDouble({ input: async () => false }),
    });

    const response = await app.fetch(
      new Request(screenUrl(RUN, '/input'), { method: 'POST', body: JSON.stringify({ text: 'y' }) }),
    );

    expect(response.status).toBe(502);
  });

  it('chunks large raw screen output into bounded SSE frames without dropping bytes', async () => {
    const store = freshStore();
    const record = writeRun(store, interactiveRun, 'scrubbed\n');
    const payload = `${'A'.repeat(70_000)}END`;
    fs.writeFileSync(`${record.logPath}.raw`, payload);
    const app = createRunnerLogApi({ storeDir: store, sessionId: SESSION, pane: paneDouble(), platform });

    const response = await app.fetch(new Request(screenUrl(RUN, '/stream?from=0')));
    expect(response.status).toBe(200);

    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    const chunks: string[] = [];
    let receivedLength = 0;
    while (receivedLength < payload.length) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;
        const event = JSON.parse(line.slice(6)) as { chunk?: string };
        if (typeof event.chunk === 'string' && event.chunk.length > 0) {
          const decoded = Buffer.from(event.chunk, 'base64').toString('utf8');
          chunks.push(decoded);
          receivedLength += decoded.length;
        }
      }
    }
    await reader.cancel();

    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks.join('')).toBe(payload);
  }, 15_000);

  it('resets an attached cursor after replace-and-regrow and drains it after process exit', async () => {
    const store = freshStore();
    const record = writeRun(store, interactiveRun, 'log\n');
    const raw = `${record.logPath}.raw`;
    fs.writeFileSync(raw, 'old');
    const app = appFor(store);
    const response = await app.request(screenUrl(RUN, '/stream'));
    const reader = response.body!.getReader();
    const decode = new TextDecoder();
    const first = eventsOf<RunnerScreenEvent>(decode.decode((await reader.read()).value))[0]!;
    expect(first.offset).toBe(3);
    fs.writeFileSync(`${raw}.tmp`, '\u001b[2Knew and longer');
    fs.renameSync(`${raw}.tmp`, raw);
    writeRun(store, { ...interactiveRun, state: 'completed' });
    await seal(store, record, true);
    const tail: RunnerScreenEvent[] = [];
    for (;;) {
      const frame = await reader.read();
      if (frame.done) break;
      tail.push(...eventsOf<RunnerScreenEvent>(decode.decode(frame.value)));
    }
    expect(tail[0]?.generation).not.toBe(first.generation);
    expect(tail[0]?.reset).toBe(true);
    expect(Buffer.from(tail[0]!.chunk, 'base64').toString()).toBe('\u001b[2Knew and longer');
    expect(tail.at(-1)).toMatchObject({ ended: true, offset: fs.statSync(raw).size });
    expect(tail.at(-1)?.incomplete).toBeUndefined();
  });

  it('backs off a stalled HTTP socket and releases its cursor on disconnect', async () => {
    const store = freshStore();
    const record = writeRun(store, interactiveRun, 'log\n');
    fs.closeSync(fs.openSync(`${record.logPath}.raw`, 'w'));
    fs.truncateSync(`${record.logPath}.raw`, 32 * 1024 * 1024);
    const app = appFor(store);
    const reads = vi.spyOn(OutputCursor.prototype, 'read');
    const closed = vi.spyOn(OutputCursor.prototype, 'close');
    let disconnecting = false;
    let transfer: Promise<void | Error> | undefined;
    const server = createServer(async (incoming, outgoing) => {
      const response = await app.request(`http://session${incoming.url}`);
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));
      transfer = pipeline(Readable.fromWeb(response.body! as import('node:stream/web').ReadableStream), outgoing).catch(
        (error: unknown) => {
          const code = (error as NodeJS.ErrnoException)?.code;
          if (disconnecting && (code === 'ERR_STREAM_PREMATURE_CLOSE' || code === 'ECONNRESET')) return;
          return error instanceof Error ? error : new Error(String(error));
        },
      );
    });
    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (address === null || typeof address === 'string') throw new Error('Expected a TCP server.');
      const client = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
        get(`http://127.0.0.1:${address.port}${new URL(screenUrl(RUN, '/stream')).pathname}`, resolve).on(
          'error',
          reject,
        );
      });
      client.pause();
      expect(client.statusCode).toBe(200);
      await new Promise((resolve) => setTimeout(resolve, 150));
      const stalledAt = reads.mock.calls.length;
      expect(stalledAt).toBeGreaterThan(0);
      expect(stalledAt).toBeLessThan(256);
      closed.mockClear();
      disconnecting = true;
      client.destroy();
      const failure = await transfer;
      if (failure) throw failure;
      await vi.waitFor(() => expect(closed).toHaveBeenCalledTimes(1));
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
