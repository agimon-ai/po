import fs from 'node:fs';
import { get as httpGet, type IncomingMessage } from 'node:http';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { startHeadless } from '../../src/adapters/headlessProcess';
import { createNodeHeadlessProcessHost } from '../../src/bin/headlessProcessHost';

const STALLED_WORKER = `
import fs from 'node:fs';
import { createServer } from 'node:http';

const tokenFile = process.argv[process.argv.indexOf('--auth-token-file') + 1];
const port = Number.parseInt(process.argv[process.argv.indexOf('--web') + 1], 10);
const eventLog = process.env.STALLED_EVENT_LOG;
const tokenDirFile = process.env.STALLED_TOKEN_DIR_FILE;

if (tokenDirFile) {
  const dir = tokenFile.slice(0, tokenFile.lastIndexOf('/'));
  fs.writeFileSync(tokenDirFile, dir);
}

function record(event) {
  if (eventLog) fs.appendFileSync(eventLog, JSON.stringify({ at: Date.now(), pid: process.pid, ...event }) + '\\n');
}

let activeBrowseStreams = 0;
let storageStalled = false;

process.on('SIGTERM', () => {
  storageStalled = true;
  record({ event: 'sigterm_received', activeBrowseStreams, storageStalled, auditStatus: 'incomplete_stalled' });
  // Simulate stalled audit/storage persistence preventing graceful exit on SIGTERM.
});

const server = createServer((req, res) => {
  if (req.url === '/api/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, role: 'hub', activeBrowseStreams, storageStalled }));
    return;
  }
  if (req.url === '/api/browse-stream') {
    activeBrowseStreams++;
    record({ event: 'browse_stream_open', activeBrowseStreams });
    res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'keep-alive' });
    res.write(': browse-active\\n\\n');
    const keepAlive = setInterval(() => {
      if (!res.writableEnded) res.write(': ping\\n\\n');
    }, 5_000);
    res.once('close', () => {
      clearInterval(keepAlive);
      activeBrowseStreams = Math.max(0, activeBrowseStreams - 1);
      record({ event: 'browse_stream_closed', activeBrowseStreams });
    });
    return;
  }
  res.writeHead(404);
  res.end();
});

server.listen(port, '127.0.0.1', () => {
  record({ event: 'ready', port });
});
`;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('Could not reserve loopback port.'));
        return;
      }
      const port = address.port;
      probe.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

function openBrowseStream(origin: string): Promise<{
  request: ReturnType<typeof httpGet>;
  response: IncomingMessage;
  closed: Promise<void>;
}> {
  return new Promise((resolve, reject) => {
    const request = httpGet(`${origin}/api/browse-stream`, (response) => {
      const closed = new Promise<void>((done) => {
        response.once('end', done);
        response.once('close', done);
        response.once('error', done);
      });
      response.once('data', () => {
        resolve({ request, response, closed });
      });
    });
    request.once('error', reject);
  });
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

async function waitFor<T>(check: () => T | undefined, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = check();
    if (result !== undefined) return result;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Condition not met within ${String(timeoutMs)}ms.`);
}

describe('po-web shutdown under simultaneous stalled storage and active browsing', () => {
  const scratchDirs: string[] = [];
  let activeHeadless: Awaited<ReturnType<typeof startHeadless>> | undefined;

  afterEach(async () => {
    const toClose = activeHeadless;
    activeHeadless = undefined;
    try {
      await toClose?.close();
    } finally {
      for (const dir of scratchDirs.splice(0)) {
        fs.rmSync(dir, { force: true, recursive: true });
      }
    }
  });

  it(
    'escalates to SIGKILL within bounded 30s deadline, reports incomplete cleanup, terminates active browse stream, and removes owned token dir',
    { timeout: 40_000 },
    async () => {
      const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'po-web-shutdown-stalled-'));
      scratchDirs.push(scratch);

      const entry = path.join(scratch, 'stalled-worker.mjs');
      const eventLog = path.join(scratch, 'events.jsonl');
      const tokenDirFile = path.join(scratch, 'token-dir.txt');
      fs.writeFileSync(entry, STALLED_WORKER);

      const port = await freePort();
      const notices: string[] = [];
      const states: string[] = [];

      const headless = await startHeadless({
        host: createNodeHeadlessProcessHost(),
        url: `http://127.0.0.1:${String(port)}`,
        environment: {
          ...process.env,
          PO_SERVER_COMMAND: entry,
          STALLED_EVENT_LOG: eventLog,
          STALLED_TOKEN_DIR_FILE: tokenDirFile,
        },
        readyTimeoutMs: 5_000,
        onNotice: (message) => notices.push(message),
      });
      activeHeadless = headless;

      expect(headless).toBeDefined();
      headless!.onStateChange((snapshot) => states.push(snapshot.state));

      const readEvents = (): Array<Record<string, unknown>> => {
        if (!fs.existsSync(eventLog)) return [];
        return fs
          .readFileSync(eventLog, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Record<string, unknown>);
      };

      const readyEvent = await waitFor(() => readEvents().find((entry) => entry.event === 'ready'));
      const workerPid = Number(readyEvent.pid);
      expect(workerPid).toBeGreaterThan(0);
      expect(isProcessAlive(workerPid)).toBe(true);

      const tokenDir = await waitFor(() =>
        fs.existsSync(tokenDirFile) ? fs.readFileSync(tokenDirFile, 'utf8').trim() : undefined,
      );
      expect(path.basename(tokenDir).startsWith('po-web-')).toBe(true);
      expect(fs.existsSync(tokenDir)).toBe(true);

      const stream = await openBrowseStream(headless!.url);
      await waitFor(() => readEvents().find((entry) => entry.event === 'browse_stream_open'));

      const shutdownStarted = performance.now();
      await headless!.close();
      activeHeadless = undefined;
      const elapsedMs = performance.now() - shutdownStarted;

      // Active browse stream must terminate without hanging.
      await Promise.race([
        stream.closed,
        new Promise<never>((_resolve, reject) =>
          setTimeout(() => reject(new Error('Active browse stream did not close after worker termination.')), 2_000),
        ),
      ]);
      stream.request.destroy();

      // Bounded exit under the 30s presentation deadline (STOP_TIMEOUT_MS = 27s).
      expect(elapsedMs).toBeGreaterThanOrEqual(26_500);
      expect(elapsedMs).toBeLessThan(30_000);

      // Explicit incomplete-cleanup diagnostic and SIGKILL escalation.
      expect(notices).toContain(`worker_shutdown cleanup=incomplete escalation=SIGKILL pid=${String(workerPid)}`);
      expect(states).toContain('Draining');

      // Owned cleanup: worker is dead, not restarted, and po-web-* token dir is removed.
      expect(isProcessAlive(workerPid)).toBe(false);
      expect(fs.existsSync(tokenDir)).toBe(false);

      const events = readEvents();
      expect(events.filter((entry) => entry.event === 'ready')).toHaveLength(1);
      expect(
        events.some(
          (entry) =>
            entry.event === 'sigterm_received' &&
            entry.activeBrowseStreams === 1 &&
            entry.storageStalled === true &&
            entry.auditStatus === 'incomplete_stalled',
        ),
      ).toBe(true);
    },
  );
});
