import { createServer } from 'node:http';
import { monitorEventLoopDelay } from 'node:perf_hooks';

// A disposable headless protocol fixture, not a production CLI benchmark.
const delay = monitorEventLoopDelay({ resolution: 10 });
delay.enable();
const pendingTimers = new Set();
const server = createServer((request, response) => {
  const url = new URL(request.url ?? '/', 'http://127.0.0.1');
  response.setHeader('content-type', 'application/json');
  if (url.pathname === '/api/health') {
    const { rss, heapUsed, external, arrayBuffers } = process.memoryUsage();
    response.end(
      JSON.stringify({
        pid: process.pid,
        rss,
        heapUsed,
        external,
        arrayBuffers,
        activeResources: process.getActiveResourcesInfo().length,
        loopP99Ms: delay.count ? delay.percentile(99) / 1e6 : 0,
      }),
    );
    return;
  }
  if (url.pathname === '/__fixture/stall') {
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
      if (!response.destroyed) response.end(JSON.stringify({ stalledMs: ms }));
    }, ms);
    pendingTimers.add(timer);
    response.once('close', () => {
      clearTimeout(timer);
      pendingTimers.delete(timer);
    });
    return;
  }
  response.end(JSON.stringify({ ok: true }));
});
process.once('disconnect', () => {
  for (const timer of pendingTimers) clearTimeout(timer);
  pendingTimers.clear();
  delay.disable();
  server.close();
  server.closeAllConnections();
});
server.listen(0, '127.0.0.1', () => process.send(server.address().port));
