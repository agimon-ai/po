import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { monitorEventLoopDelay } from 'node:perf_hooks';

// Isolated loopback worker compatible with startHeadless() (headlessArguments).
// Never logs, returns, or persists auth token contents or external data.
function parseArgs(argv) {
  let port = 0;
  let tokenFile = '';
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--web' && i + 1 < argv.length) {
      const parsed = Number.parseInt(argv[i + 1], 10);
      if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) port = parsed;
      i += 1;
    } else if (arg === '--auth-token-file' && i + 1 < argv.length) {
      tokenFile = argv[i + 1];
      i += 1;
    }
  }
  return { port, tokenFile };
}

const { port, tokenFile } = parseArgs(process.argv.slice(2));
let expectedTokenPresent = false;
if (tokenFile) {
  try {
    const raw = await readFile(tokenFile, 'utf8');
    expectedTokenPresent = raw.trim().length > 0;
  } catch {
    expectedTokenPresent = false;
  }
}

const startedAtMs = Date.now();
const delay = monitorEventLoopDelay({ resolution: 10 });
delay.enable();
const pendingTimers = new Set();
let activeRequests = 0;
let totalRequests = 0;
let closing = false;

const syntheticPageHtml = `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8"><title>Po Web Local Stress Fixture</title></head>
  <body>
    <main id="app" data-role="soak-loopback-page">
      <h1>Po Web Local Stress</h1>
      <p id="status">ready</p>
      <div id="grid"></div>
    </main>
  </body>
</html>`;

function drainRequest(request) {
  request.resume();
}

const server = createServer((request, response) => {
  activeRequests += 1;
  totalRequests += 1;
  response.once('close', () => {
    activeRequests = Math.max(0, activeRequests - 1);
  });

  const url = new URL(request.url ?? '/', 'http://127.0.0.1');

  if (url.pathname === '/api/health') {
    const { rss, heapUsed, external, arrayBuffers } = process.memoryUsage();
    response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    response.end(
      JSON.stringify({
        ok: true,
        role: 'hub',
        pid: process.pid,
        rss,
        heapUsed,
        external,
        arrayBuffers,
        activeResources: process.getActiveResourcesInfo().length,
        activeRequests,
        totalRequests,
        loopP99Ms: delay.count ? delay.percentile(99) / 1e6 : 0,
        uptimeMs: Math.max(0, Date.now() - startedAtMs),
        authTokenPresent: expectedTokenPresent,
      }),
    );
    return;
  }

  if (url.pathname === '/api/remote/frontend' && request.method === 'POST') {
    drainRequest(request);
    response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    response.end(JSON.stringify({ ok: true }));
    return;
  }

  if (url.pathname === '/api/soak/page') {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    response.end(syntheticPageHtml);
    return;
  }

  if (url.pathname === '/api/soak/stall') {
    if (pendingTimers.size >= 256) {
      response.writeHead(503);
      response.end();
      return;
    }
    const rawMs = Number(url.searchParams.get('ms') ?? '0');
    const requestedMs = Number.isFinite(rawMs) && rawMs > 0 ? Math.trunc(rawMs) : 0;
    const ms = requestedMs <= 5_000 ? requestedMs : 5_000;
    const timer = setTimeout(() => {
      pendingTimers.delete(timer);
      if (!response.destroyed) {
        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        response.end(JSON.stringify({ ok: true, stalledMs: ms }));
      }
    }, ms);
    pendingTimers.add(timer);
    response.once('close', () => {
      clearTimeout(timer);
      pendingTimers.delete(timer);
    });
    return;
  }

  drainRequest(request);
  response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  response.end(JSON.stringify({ ok: true }));
});

function shutdown() {
  if (closing) return;
  closing = true;
  for (const timer of pendingTimers) clearTimeout(timer);
  pendingTimers.clear();
  delay.disable();
  server.close(() => {
    process.exit(0);
  });
  server.closeAllConnections();
  const force = setTimeout(() => process.exit(0), 2_000);
  force.unref();
}

process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
process.once('disconnect', shutdown);

server.listen(port, '127.0.0.1', () => {
  if (typeof process.send === 'function') {
    const address = server.address();
    const boundPort = address && typeof address === 'object' ? address.port : port;
    process.send({ ready: true, port: boundPort, pid: process.pid });
  }
});
