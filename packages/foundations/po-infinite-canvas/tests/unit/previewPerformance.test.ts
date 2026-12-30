import { setTimeout as delay } from 'node:timers/promises';

import type { AuthorPreviewRequest, AuthorRenderedPreview, PoAuthorService } from '@agimon-ai/po-author';
import { PO_SESSION_TEMP_DIR } from '@agimon-ai/po-core/platform';
import { Effect } from 'effect';
import { expect, it, vi } from 'vitest';

import { createCanvasService } from '../../src/services/canvasService';
import { canvasFixture } from '../helpers/canvasFixture';

const benchmark = process.env.PO_BENCH === '1';

it.each([1, 10, 50])(
  'bounds preview work for %i concurrent board requests',
  async (concurrency) => {
    const fixture = await canvasFixture();
    const path = 'temporary:preview.canvas.json';
    const nodes = Array.from({ length: 50 }, (_, index) => ({
      id: 'node' + index,
      type: 'artifact',
      position: { x: index, y: 0 },
      ref: { path: index + '.md' },
    }));
    const ids = nodes.map(({ id }) => id);
    let calls = 0;
    let active = 0;
    let peak = 0;
    const author = {
      async renderPreview(request: AuthorPreviewRequest): Promise<AuthorRenderedPreview> {
        calls++;
        peak = Math.max(peak, ++active);
        try {
          // A slow first item in each group exposes stalls behind fixed batch barriers.
          await delay(Number.parseInt(request.path, 10) % 8 === 0 ? 15 : 1);
          return { kind: 'text', text: request.path, truncated: false };
        } finally {
          active--;
        }
      },
    } as PoAuthorService;
    const files = {
      ...fixture.files,
      environment: { ...fixture.files.environment, [PO_SESSION_TEMP_DIR]: fixture.base },
    };
    const service = createCanvasService({
      invocation: { runExit: Effect.runPromiseExit },
      logger: fixture.logger,
      files,
      author: () => author,
    });
    const rounds = benchmark ? Math.ceil(20 / concurrency) : 1;
    const timings: number[] = [];
    let elapsed = 0;
    let peakHeapBytes = 0;
    const reads = vi.spyOn(fixture.files.fileSystem, 'openBinaryReader');
    try {
      await service.create(path, { version: 1, nodes, edges: [] });
      reads.mockClear();
      for (let round = 0; round < rounds; round++) {
        const start = performance.now();
        const results = await Promise.all(
          Array.from({ length: concurrency }, async () => {
            const before = performance.now();
            const previews = await service.previews(path, ids);
            timings.push(performance.now() - before);
            peakHeapBytes = Math.max(peakHeapBytes, process.memoryUsage().heapUsed);
            return previews;
          }),
        );
        elapsed += performance.now() - start;
        for (const result of results) {
          expect(Object.keys(result)).toEqual(ids);
          expect(Object.values(result).map((preview) => preview.kind === 'text' && preview.text)).toEqual(
            nodes.map((node) => node.ref.path),
          );
        }
      }
      expect(reads.mock.calls.length).toBe(timings.length);
    } finally {
      reads.mockRestore();
      await fixture.dispose();
    }
    const boardReads = timings.length;
    expect(calls).toBe(timings.length * ids.length);
    expect(peak).toBeLessThanOrEqual(8 * concurrency);
    expect(active).toBe(0);
    timings.sort((a, b) => a - b);
    if (benchmark)
      console.log(
        'PO_BENCH ' +
          JSON.stringify({
            name: 'canvas-previews',
            concurrency,
            requests: timings.length,
            medianMs: timings[Math.ceil(timings.length / 2) - 1],
            p95Ms: timings[Math.ceil(timings.length * 0.95) - 1],
            requestsPerSecond: (timings.length * 1000) / elapsed,
            boardReads,
            renderCalls: calls,
            peakInFlight: peak,
            peakHeapBytes,
            remainingRenders: active,
          }),
      );
  },
  30000,
);
