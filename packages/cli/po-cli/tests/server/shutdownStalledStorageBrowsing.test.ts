import fs from 'node:fs';
import { createServer, get as httpGet, type IncomingMessage, type Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createAuditLog } from '../../src/builders/server/hostTeam';
import { disposeSession } from '../../src/builders/server/shutdown';
import { createShutdownStack } from '../../src/builders/server/shutdownStack';

function listenLoopback(server: Server): Promise<string> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('Loopback server did not expose a TCP address.'));
        return;
      }
      resolve(`http://127.0.0.1:${String(address.port)}`);
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections?.();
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

describe('simultaneous stalled storage and active browsing at shutdown', () => {
  const scratchDirs: string[] = [];
  const servers: Server[] = [];

  afterEach(async () => {
    for (const server of servers.splice(0)) {
      await closeServer(server);
    }
    for (const dir of scratchDirs.splice(0)) {
      fs.rmSync(dir, { force: true, recursive: true });
    }
  });

  function createScratchDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    scratchDirs.push(dir);
    return dir;
  }

  function startActiveBrowseServer(): Promise<{ server: Server; origin: string; activeCount: () => number }> {
    let active = 0;
    const server = createServer((req, res) => {
      if (req.url === '/api/browse-stream') {
        active++;
        res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'keep-alive' });
        res.write(': active-browse\n\n');
        const onClose = () => {
          active = Math.max(0, active - 1);
        };
        res.once('close', onClose);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(server);
    return listenLoopback(server).then((origin) => ({ server, origin, activeCount: () => active }));
  }

  it('bounds shutdown, reports incomplete audit flush, closes active browsing, and runs owned cleanup under stalled storage', async () => {
    const scratch = createScratchDir('po-shutdown-stalled-');
    const artifactDir = path.join(scratch, 'owned-session-artifact');
    const auditFile = path.join(scratch, 'audit.jsonl');
    fs.mkdirSync(artifactDir, { recursive: true });
    fs.writeFileSync(path.join(artifactDir, 'state.json'), '{"owned":true}\n');

    const browse = await startActiveBrowseServer();
    const stream = await openBrowseStream(browse.origin);
    expect(browse.activeCount()).toBe(1);

    const notices: string[] = [];
    let releaseStalledStorage: (() => void) | undefined;
    let appendStarted = false;
    let appendAttempts = 0;

    const audit = createAuditLog({
      file: auditFile,
      now: () => new Date('2026-12-20T04:00:00.000Z'),
      onNotice: (message) => notices.push(message),
      append: () => {
        appendAttempts++;
        appendStarted = true;
        return new Promise<void>((resolve) => {
          releaseStalledStorage = resolve;
        });
      },
    });

    // Queue synthetic audit entries while storage is stalled.
    audit({ event: 'browse_session_open', sessionId: 'sess-browse-1', actor: 'loopback-test' } as never);
    audit({ event: 'browse_navigation', sessionId: 'sess-browse-1', actor: 'loopback-test' } as never);

    let artifactRemoved = false;
    let listenerClosed = false;
    let runtimeDisposed = false;
    let writeDuringShutdownRejected = false;

    const startedAt = performance.now();
    const shutdownStack = createShutdownStack({
      notice: (message) => notices.push(message),
      deadline: startedAt + 800,
    });

    shutdownStack.push('listener shutdown', async () => {
      await closeServer(browse.server);
      stream.request.destroy();
      listenerClosed = true;
    });

    shutdownStack.push(
      'session manager shutdown',
      async () => {
        await disposeSession(
          'sess-browse-1',
          async () => {
            await stream.closed;
          },
          () => undefined,
          async () => {
            fs.rmSync(artifactDir, { force: true, recursive: true });
            artifactRemoved = !fs.existsSync(artifactDir);
          },
          (message) => notices.push(message),
        );
      },
      { timeoutMs: null },
    );

    shutdownStack.push('audit log flush', audit.sealAndFlush, { timeoutMs: 120 });

    shutdownStack.push('host runtime shutdown', () => {
      try {
        audit({ event: 'late_entry', sessionId: 'sess-browse-1', actor: 'loopback-test' } as never);
      } catch (error) {
        writeDuringShutdownRejected = error instanceof Error && error.message.includes('Audit log is closing.');
      }
      runtimeDisposed = true;
    });

    await shutdownStack.runOrdered();
    const elapsedMs = performance.now() - startedAt;

    // Release the stalled promise so the test process exits cleanly without open handles.
    releaseStalledStorage?.();

    expect(appendStarted).toBe(true);
    expect(appendAttempts).toBeGreaterThanOrEqual(1);
    expect(listenerClosed).toBe(true);
    expect(artifactRemoved).toBe(true);
    expect(runtimeDisposed).toBe(true);
    expect(writeDuringShutdownRejected).toBe(true);
    expect(browse.activeCount()).toBe(0);
    expect(elapsedMs).toBeLessThan(1_000);
    expect(notices.some((line) => line.includes('audit log flush failed: audit log flush exceeded 120ms'))).toBe(true);
  });

  it('reports explicit incomplete audit count on storage write failure while session disposal stalls', async () => {
    const scratch = createScratchDir('po-shutdown-failed-audit-');
    const artifactDir = path.join(scratch, 'owned-session-artifact');
    const auditFile = path.join(scratch, 'audit.jsonl');
    fs.mkdirSync(artifactDir, { recursive: true });

    const browse = await startActiveBrowseServer();
    const stream = await openBrowseStream(browse.origin);
    const notices: string[] = [];

    const audit = createAuditLog({
      file: auditFile,
      now: () => new Date('2026-12-20T04:01:00.000Z'),
      onNotice: (message) => notices.push(message),
      append: async () => {
        throw new Error('ENOSPC: no space left on device');
      },
    });

    audit({ event: 'browse_session_open', sessionId: 'sess-browse-2', actor: 'loopback-test' } as never);
    audit({ event: 'browse_download', sessionId: 'sess-browse-2', actor: 'loopback-test' } as never);

    let artifactRemoved = false;
    let runtimeDisposed = false;

    const shutdownStack = createShutdownStack({
      notice: (message) => notices.push(message),
      deadline: performance.now() + 3_500,
    });

    shutdownStack.push('listener shutdown', async () => {
      await closeServer(browse.server);
      stream.request.destroy();
    });

    shutdownStack.push(
      'session manager shutdown',
      async () => {
        await disposeSession(
          'sess-browse-2',
          () => new Promise<void>(() => {}),
          () => undefined,
          async () => {
            fs.rmSync(artifactDir, { force: true, recursive: true });
            artifactRemoved = !fs.existsSync(artifactDir);
          },
          (message) => notices.push(message),
        );
      },
      { timeoutMs: null },
    );

    shutdownStack.push('audit log flush', audit.sealAndFlush, { timeoutMs: 500 });
    shutdownStack.push('host runtime shutdown', () => {
      runtimeDisposed = true;
    });

    await shutdownStack.runOrdered();

    expect(artifactRemoved).toBe(true);
    expect(runtimeDisposed).toBe(true);
    expect(notices.some((line) => line.includes('The audit log could not be written: ENOSPC'))).toBe(true);
    expect(
      notices.some((line) => line.includes('audit log flush failed: Audit log incomplete: 2 failed writes.')),
    ).toBe(true);
    expect(notices.some((line) => line.includes("Session 'sess-browse-2' runtime shutdown:"))).toBe(true);
  });

  it('reports unconfirmed audit cleanup when active browsing exhausts the shared shutdown deadline', async () => {
    const scratch = createScratchDir('po-shutdown-deadline-');
    const auditFile = path.join(scratch, 'audit.jsonl');
    const notices: string[] = [];

    let releaseStalledStorage: (() => void) | undefined;
    const audit = createAuditLog({
      file: auditFile,
      now: () => new Date('2026-12-20T04:02:00.000Z'),
      onNotice: (message) => notices.push(message),
      append: () =>
        new Promise<void>((resolve) => {
          releaseStalledStorage = resolve;
        }),
    });

    audit({ event: 'browse_session_open', sessionId: 'sess-browse-3', actor: 'loopback-test' } as never);

    let laterStepRan = false;
    const startedAt = performance.now();
    const shutdownStack = createShutdownStack({
      notice: (message) => notices.push(message),
      deadline: startedAt + 80,
    });

    shutdownStack.push('session manager shutdown', () => new Promise<void>(() => {}), { timeoutMs: null });
    shutdownStack.push('audit log flush', audit.sealAndFlush, { timeoutMs: 5_000 });
    shutdownStack.push('host runtime shutdown', () => {
      laterStepRan = true;
    });

    await shutdownStack.runOrdered();
    const elapsedMs = performance.now() - startedAt;
    releaseStalledStorage?.();

    expect(elapsedMs).toBeLessThan(1_000);
    expect(laterStepRan).toBe(true);
    // Node's setTimeout(80) may fire slightly before 80.0ms leaving sub-ms remaining on performance.now(),
    // in which case shutdownStack times out the next step directly instead of taking the remaining <= 0 branch.
    expect(
      notices.some(
        (line) =>
          line === 'Shutdown deadline exhausted: audit log flush cleanup unconfirmed' ||
          line.startsWith('audit log flush failed: audit log flush exceeded '),
      ),
    ).toBe(true);
  });
});
