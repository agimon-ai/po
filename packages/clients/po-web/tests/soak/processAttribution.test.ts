import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, it } from 'vitest';

import { serveWeb } from '../../src/adapters/httpServer';
import { createNodeWebServerHost } from '../../src/bin/webServerHost';
import { createProcessTelemetrySampler } from './workloadTelemetry';

it('keeps presentation and isolated headless fixture samples distinct', async () => {
  const root = await mkdtemp(join(tmpdir(), 'po-soak-'));
  const sampler = createProcessTelemetrySampler();
  try {
    await writeFile(join(root, 'index.html'), '<title>Fixture</title>');
    const worker = fork(new URL('./processWorker.mjs', import.meta.url), [], {
      cwd: root,
      env: { HOME: root },
      execArgv: [],
      timeout: 10000,
    });
    const closed = once(worker, 'exit', { signal: AbortSignal.timeout(12000) });
    try {
      const [port] = await once(worker, 'message', { signal: AbortSignal.timeout(5000) });
      expect(Number.isInteger(port)).toBe(true);
      const web = await serveWeb({
        port: 0,
        host: '127.0.0.1',
        assetsDir: root,
        headlessUrl: 'http://127.0.0.1:' + String(port),
        headlessToken: 'loopback-fixture',
        onNotice: () => undefined,
        webHost: createNodeWebServerHost(),
      });
      try {
        for (const phase of ['baseline', 'after_workload', 'settled'] as const) {
          const response = await fetch(web.url + '/api/health', { signal: AbortSignal.timeout(1500) });
          const workerSample = (await response.json()) as Record<string, number>;
          expect(workerSample.pid).toBe(worker.pid);
          expect(workerSample.rss).toBeGreaterThan(0);
          const { pid, rssBytes, heapUsedBytes, externalBytes, eventLoopP99Ms } = sampler.sampleProcess('idle', phase);
          expect(pid).not.toBe(workerSample.pid);
          console.info(
            JSON.stringify({
              phase,
              presentationTestProcess: { pid, rssBytes, heapUsedBytes, externalBytes, eventLoopP99Ms },
              headlessFixture: workerSample,
            }),
          );
          if (phase === 'baseline')
            await Promise.all(
              Array.from({ length: 8 }, async () => {
                const probe = await fetch(web.url + '/api/health', { signal: AbortSignal.timeout(1500) });
                expect(probe.ok).toBe(true);
                await probe.arrayBuffer();
              }),
            );
          if (phase === 'after_workload') await new Promise((resolve) => setTimeout(resolve, 100));
        }
      } finally {
        await web.close();
      }
    } finally {
      if (worker.connected) worker.disconnect();
      expect(await closed).toEqual([0, null]);
    }
  } finally {
    sampler.dispose();
    await rm(root, { recursive: true, force: true });
  }
});
