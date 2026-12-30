import fs from 'node:fs/promises';
import os from 'node:os';

import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { expect, it, vi } from 'vitest';

import { mountDomainDiscovery } from '../../src/services/domainDiscovery';

const path = createNodePlatform().path;

const benchmark = process.env.PO_BENCH === '1';

it.each([1, 10, 50])('shares domainDiscovery work across %i concurrent readers', async (concurrency) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'po-domainDiscovery-')));
  const scope = await PoServerScope.open('session');
  const io = createNodePlatform().env(root);
  const lifetime = new AbortController();
  const names = Array.from({ length: 8 }, (_, i) => 'plugin' + i);
  const execution = {
    repoRoot: root,
    environment: { HOME: path.join(root, 'home') },
  } as unknown as PoHeadlessExecutionContext;
  let active = 0;
  let peak = 0;
  let calls = 0;
  async function track<T>(work: Promise<T>) {
    calls++;
    peak = Math.max(peak, ++active);
    try {
      return await work;
    } finally {
      active--;
    }
  }
  try {
    await fs.mkdir(path.join(root, '.po'));
    for (const name of names) {
      const dir = path.join(root, 'plugins', name, '.claude-plugin');
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, 'plugin.json'), JSON.stringify({ name }));
    }
    const domains = Object.fromEntries(names.map((name) => [name, { plugins: [name] }]));
    await fs.writeFile(
      path.join(root, '.po/domains.yaml'),
      JSON.stringify({ plugins: { roots: ['plugins'] }, domains }),
    );
    const readTextFile = io.readTextFile.bind(io);
    vi.spyOn(io, 'readTextFile').mockImplementation((...args) => track(readTextFile(...args)));
    const fileInfo = io.fileInfo.bind(io);
    vi.spyOn(io, 'fileInfo').mockImplementation((...args) => track(fileInfo(...args)));
    const canonicalPath = io.canonicalPath.bind(io);
    vi.spyOn(io, 'canonicalPath').mockImplementation((...args) => track(canonicalPath(...args)));
    const listDir = io.listDir.bind(io);
    vi.spyOn(io, 'listDir').mockImplementation((...args) => track(listDir(...args)));
    const readBinaryFile = io.readBinaryFile.bind(io);
    vi.spyOn(io, 'readBinaryFile').mockImplementation((...args) => track(readBinaryFile(...args)));
    let origins = 0;
    const read = mountDomainDiscovery(
      scope.service(),
      execution,
      io,
      path,
      lifetime.signal,
      async () => {
        origins++;
        return null;
      },
      { runExit: Effect.runPromiseExit },
    );
    for (const phase of ['cold', 'warm']) {
      const times: number[] = [];
      let elapsed = 0;
      calls = peak = 0;
      const heap = process.memoryUsage().heapUsed;
      for (let round = 0; round < (benchmark ? 20 : 1); round++) {
        const refresh = phase === 'cold' ? ['plugins'] : undefined;
        const previous = origins;
        const start = performance.now();
        const results = await Promise.all(
          Array.from({ length: concurrency }, async () => {
            const result = await read(refresh);
            times.push(performance.now() - start);
            return result;
          }),
        );
        elapsed += performance.now() - start;
        expect(origins - previous).toBe(phase === 'cold' ? 1 : 0);
        expect(results.every((result) => result === results[0])).toBe(true);
        for (const name of names) expect(results[0].domains[name]).toMatchObject({ plugins: [expect.anything()] });
        expect(active).toBe(0);
      }
      if (benchmark) {
        times.sort((a, b) => a - b);
        console.log(
          'PO_BENCH',
          JSON.stringify({
            name: 'domainDiscovery',
            phase,
            concurrency,
            requests: times.length,
            medianMs: (times[times.length / 2 - 1] + times[times.length / 2]) / 2,
            p95Ms: times[Math.ceil(times.length * 0.95) - 1],
            requestsPerSecond: (times.length * 1000) / elapsed,
            ioCalls: calls,
            peakIo: peak,
            heapDeltaBytes: process.memoryUsage().heapUsed - heap,
          }),
        );
      }
    }
  } finally {
    vi.restoreAllMocks();
    lifetime.abort();
    await scope.dispose();
    await io.cleanup(BACKGROUND_CONTEXT);
    await fs.rm(root, { recursive: true, force: true });
  }
  expect(active).toBe(0);
  if (benchmark)
    console.log('PO_BENCH', JSON.stringify({ name: 'domainDiscovery', concurrency, pendingIoAfterShutdown: active }));
});
