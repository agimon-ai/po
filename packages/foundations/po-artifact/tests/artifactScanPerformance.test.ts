import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { nodeArtifactFiles } from '@agimon-ai/po-host-node';
import { expect, it, vi } from 'vitest';

import { invalidateArtifactListCache, listArtifacts } from '../src/services/artifactFiles';
import { testPath } from './testPath';

const benchmark = process.env.PO_BENCH === '1';

it.each([1, 10, 50])('shares artifactScan work across %i concurrent readers', async (concurrency) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'po-artifactScan-')));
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
    for (let i = 0; i < 4; i++) {
      const folder = path.join(root, 'group' + i);
      await fs.mkdir(folder);
      for (let j = 0; j < 8; j++) await fs.writeFile(path.join(folder, j + '.txt'), 'fixture');
    }
    // Hold cache expiry constant while measuring latency with the monotonic clock.
    vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    const lstat = fs.lstat;
    vi.spyOn(fs, 'lstat').mockImplementation((...args) => track(lstat(...args)));
    const realpath = fs.realpath;
    vi.spyOn(fs, 'realpath').mockImplementation((...args) => track(realpath(...args)));
    const readdir = fs.readdir;
    vi.spyOn(fs, 'readdir').mockImplementation((...args) => track(readdir(...args)));
    for (const phase of ['cold', 'warm']) {
      const times: number[] = [];
      let elapsed = 0;
      calls = peak = 0;
      const heap = process.memoryUsage().heapUsed;
      for (let round = 0; round < (benchmark ? 20 : 1); round++) {
        if (phase === 'cold') invalidateArtifactListCache(testPath, root);
        const previous = vi.mocked(fs.readdir).mock.calls.length;
        const start = performance.now();
        const results = await Promise.all(
          Array.from({ length: concurrency }, async () => {
            const result = await listArtifacts(testPath, root, undefined, undefined, nodeArtifactFiles);
            times.push(performance.now() - start);
            return result;
          }),
        );
        elapsed += performance.now() - start;
        expect(vi.mocked(fs.readdir).mock.calls.length - previous).toBe(phase === 'cold' ? 5 : 0);
        expect(results.every((result) => result.items.length === 32)).toBe(true);
        expect(active).toBe(0);
      }
      if (benchmark) {
        times.sort((a, b) => a - b);
        console.log(
          'PO_BENCH',
          JSON.stringify({
            name: 'artifactScan',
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
    invalidateArtifactListCache(testPath, root);
    await fs.rm(root, { recursive: true, force: true });
  }
  expect(active).toBe(0);
  if (benchmark)
    console.log('PO_BENCH', JSON.stringify({ name: 'artifactScan', concurrency, pendingIoAfterShutdown: active }));
});

it('stops at the scan limit, lists shallow files first and caches the partial result', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'po-artifactScan-')));
  try {
    const huge = path.join(root, 'z', 'huge');
    await fs.mkdir(huge, { recursive: true });
    await fs.mkdir(path.join(root, 'a'));
    await fs.writeFile(path.join(root, 'a', 'report.md'), 'fixture');
    const readdir = fs.readdir;
    const [file] = await readdir(path.join(root, 'a'), { withFileTypes: true });
    const entries = Array.from({ length: 20_000 }, (_, index) =>
      Object.assign(Object.create(file!) as typeof file, { name: `${index}.txt` }),
    );
    vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    vi.spyOn(fs, 'readdir').mockImplementation(((...args: Parameters<typeof readdir>) =>
      args[0] === huge ? Promise.resolve(entries) : readdir(...args)) as typeof readdir);
    const lstat = vi.spyOn(fs, 'lstat');

    const first = await listArtifacts(testPath, root, undefined, undefined, nodeArtifactFiles);
    expect(first.truncated).toBe(true);
    expect(first.error).toBeUndefined();
    expect(first.items.map((item) => item.path)).toContain('a/report.md');
    expect(lstat.mock.calls.length).toBeLessThan(16_500);

    const reads = vi.mocked(fs.readdir).mock.calls.length;
    expect((await listArtifacts(testPath, root, undefined, undefined, nodeArtifactFiles)).truncated).toBe(true);
    expect(vi.mocked(fs.readdir).mock.calls.length).toBe(reads);
  } finally {
    vi.restoreAllMocks();
    invalidateArtifactListCache(testPath, root);
    await fs.rm(root, { recursive: true, force: true });
  }
});
