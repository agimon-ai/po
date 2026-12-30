import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { resetStyleSystemConfigCache } from '@agimon-ai/po-style-system-tooling';
// Opt in: pnpm --filter @agimon-ai/po-style-system exec vitest bench --run tests/perf/styleSystem.bench.ts
import { Effect } from 'effect';
import { test, vi, type Bench } from 'vitest';

import { MAX_RENDER_IMAGE_BYTES, RENDER_IMAGE_CHUNK_BYTES } from '../../src/constants/renderImages';
import { checkDesignTarget } from '../../src/services/designCheck';
import { RenderImagesStore } from '../../src/services/renderImages';
import { StyleSystemCatalogService } from '../../src/services/styleSystemCatalog';
import { nodeDesignCheckFiles } from '../helpers/nodeHost';
import { previewBenchmarks } from './previewBenchmarks';

export type Work = Record<string, number>;
export type Measure = (
  name: string,
  run: (work: Work, sample: number) => Promise<void>,
  samples?: number,
) => Promise<void>;

function percentile(sorted: number[], fraction: number): number {
  const index = (sorted.length - 1) * fraction;
  const low = sorted[Math.floor(index)]!;
  return low + (sorted[Math.ceil(index)]! - low) * (index % 1);
}

function measureWith(bench: Bench): Measure {
  return async (name, run, samples = 20) => {
    const latencies: number[] = [];
    const counters: Work[] = [];
    let peakRssBytes = process.memoryUsage.rss();
    const sampleRss = () => {
      peakRssBytes = Math.max(peakRssBytes, process.memoryUsage.rss());
    };
    await bench(name, async () => {
      const work: Work = {};
      const sampler = setInterval(sampleRss, 10);
      const start = performance.now();
      try {
        await run(work, latencies.length);
        latencies.push(performance.now() - start);
        counters.push(work);
      } finally {
        clearInterval(sampler);
        sampleRss();
      }
    }).run({ time: 0, iterations: samples, warmup: false });
    assert.equal(latencies.length, samples);
    latencies.sort((a, b) => a - b);
    const perSampleWork = Object.fromEntries(
      [...new Set(counters.flatMap(Object.keys))].map((key) => {
        const values = counters.flatMap((work) => (work[key] === undefined ? [] : [work[key]])).sort((a, b) => a - b);
        return [key, { min: values[0], p50: percentile(values, 0.5), max: values.at(-1), samples: values.length }];
      }),
    );
    console.log(
      `STYLE_BENCH ${JSON.stringify({
        name,
        samples,
        p50Ms: percentile(latencies, 0.5),
        p95Ms: samples > 1 ? percentile(latencies, 0.95) : null,
        peakRssBytes,
        latencyMs: latencies,
        work: perSampleWork,
      })}`,
    );
  };
}

function fixture(name: string, run: (root: string, measure: Measure) => Promise<void>): void {
  test(name, { timeout: 300_000 }, async ({ bench }) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-style-bench-')));
    try {
      await run(root, measureWith(bench));
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

function id(index: number): string {
  return `00000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`;
}

function renderFixture(root: string, entries: number, image: Buffer): void {
  const dir = path.join(root, 'style-system-renders');
  fs.mkdirSync(dir);
  for (let index = 0; index < entries; index++) {
    const capture = id(index);
    const data = index === 0 ? image : image.subarray(0, 24);
    fs.writeFileSync(path.join(dir, `${capture}.png`), data);
    fs.writeFileSync(
      path.join(dir, `${capture}.json`),
      JSON.stringify({
        id: capture,
        label: 'Button',
        createdAt: new Date(index * 1_000).toISOString(),
        byteLength: data.length,
        width: 1,
        height: 1,
        componentName: 'Button',
        appPath: '.',
      }),
    );
  }
}

fixture('render storage', async (root, measure) => {
  // Synthetic payload exercising the store's signature, IHDR, bounds and digest checks, not a decoded image.
  const image = Buffer.alloc(MAX_RENDER_IMAGE_BYTES, 0x5a);
  Buffer.from('89504e470d0a1a0a0000000d494844520000000100000001', 'hex').copy(image);
  const digest = createHash('sha256').update(image).digest('hex');
  let work: Work | undefined;
  let open = 0;
  const files = createNodePlatform().env(root);
  const trackOpen = () => {
    open++;
    if (work) work.peakOpenReaders = Math.max(work.peakOpenReaders ?? 0, open);
  };
  const openDir = files.openDirReader.bind(files);
  files.openDirReader = async (...args) => {
    const result = await openDir(...args);
    if (result.ok) {
      trackOpen();
      const close = result.value.close.bind(result.value);
      result.value.close = async (...closeArgs) => {
        try {
          return await close(...closeArgs);
        } finally {
          open--;
        }
      };
    }
    return result;
  };
  const openBinary = files.openBinaryReader.bind(files);
  files.openBinaryReader = async (...args) => {
    const result = await openBinary(...args);
    if (result.ok) {
      trackOpen();
      const reader = result.value;
      const meta = args[0].endsWith('.json');
      if (work && meta) work.metadataOpens = (work.metadataOpens ?? 0) + 1;
      const read = reader.read.bind(reader);
      const close = reader.close.bind(reader);
      reader.read = async (...readArgs) => {
        const bytes = await read(...readArgs);
        if (bytes.ok && work) {
          const key = meta ? 'metadataReads' : 'pngBytesRead';
          work[key] = (work[key] ?? 0) + (meta ? 1 : bytes.value.byteLength);
        }
        return bytes;
      };
      reader.close = async (...closeArgs) => {
        try {
          return await close(...closeArgs);
        } finally {
          open--;
        }
      };
    }
    return result;
  };
  const signal = new AbortController().signal;
  for (const [size, entries] of [
    ['small', 24],
    ['near-limit', 4_900],
  ] as const) {
    const directory = path.join(root, size);
    fs.mkdirSync(directory);
    renderFixture(directory, entries, image);
    const store = new RenderImagesStore({ fs: files, path, sessionId: 'bench', temporaryDirectory: directory });
    for (const [label, offset] of [
      ['first', 0],
      ['deep', entries - 6],
    ] as const) {
      const list = async (counters: Work) => {
        work = counters;
        const page = await store.list(6, String(offset), signal);
        assert.deepEqual(
          page.items.map((item) => item.id),
          Array.from({ length: 6 }, (_, i) => id(entries - offset - i - 1)),
        );
        assert.equal(page.nextCursor, offset + 6 < entries ? String(offset + 6) : null);
        assert.equal(open, 0);
        // All fixture metadata is valid. Source-derived, not a JSON.parse hook.
        counters.metadataParsesInferred = counters.metadataReads!;
        work = undefined;
      };
      if (offset === 0) await measure(`list/${size}/initial`, list, 1);
      await measure(`list/${size}/${label}/repeat`, list, size === 'near-limit' ? 12 : 20);
    }
    if (size !== 'small') continue;
    const transfer = async (counters: Work) => {
      work = counters;
      let sourceSha256: string | undefined;
      let base64 = '';
      for (let offset = 0; offset < image.length; offset += RENDER_IMAGE_CHUNK_BYTES) {
        const chunk = await store.read(id(0), signal, { offset, count: RENDER_IMAGE_CHUNK_BYTES, sourceSha256 });
        assert.equal(chunk.offset, offset);
        assert.equal(chunk.sourceSha256, digest);
        sourceSha256 = chunk.sourceSha256;
        base64 += chunk.data;
        counters.chunks = (counters.chunks ?? 0) + 1;
      }
      assert(Buffer.from(base64, 'base64').equals(image));
      assert.equal(open, 0);
      // Each successful chunk hashes the verified full payload on this baseline implementation.
      counters.pngBytesHashedInferred = counters.pngBytesRead!;
      counters.metadataParsesInferred = counters.metadataReads!;
      work = undefined;
    };
    await measure('transfer/20MiB/initial', transfer, 1);
    await measure('transfer/20MiB/repeat', transfer, 12);
  }
});

fixture('preview HTTP build and image', previewBenchmarks);

fixture('catalog', async (root, measure) => {
  for (const [size, apps, stories] of [
    ['small', 3, 4],
    ['large', 48, 16],
  ] as const) {
    const workspace = path.join(root, size);
    fs.mkdirSync(path.join(workspace, '.git'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'style-system.config.yaml'), 'root: true\ndefaults:\n  type: tailwind\n');
    for (let app = 0; app < apps; app++) {
      const directory = path.join(workspace, 'apps', `app-${app}`);
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, 'style-system.config.yaml'), 'type: tailwind\n');
      for (let story = 0; story < stories; story++) {
        fs.writeFileSync(
          path.join(directory, `Button-${story}.stories.tsx`),
          `export default { title: 'App${app}/Button${story}' }; export const Primary = {};`,
        );
      }
    }
    let work: Work | undefined;
    // For these fixture trees, all matching entries seen in catalog directory reads are candidates.
    const list = fs.promises.readdir.bind(fs.promises);
    const spy = vi.spyOn(fs.promises, 'readdir').mockImplementation(async (...args) => {
      const entries = await list(...args);
      if (work && String(args[0]).startsWith(workspace)) {
        work.directoriesVisited!++;
        for (const entry of entries) {
          if (entry.isFile() && String(entry.name) === 'style-system.config.yaml') work.candidateConfigs!++;
          if (entry.isFile() && String(entry.name).endsWith('.stories.tsx')) work.candidateStories!++;
        }
      }
      return entries;
    });
    try {
      const catalog = () =>
        new StyleSystemCatalogService(workspace, fs.promises, {
          runExit: (program, options) => Effect.runPromiseExit(program, { signal: options?.signal }),
        });
      const service = catalog();
      for (const mode of ['cold', 'warm', 'refresh'] as const) {
        await measure(
          `catalog/${size}/${mode}`,
          async (counters) => {
            Object.assign(counters, { directoriesVisited: 0, candidateConfigs: 0, candidateStories: 0 });
            work = counters;
            if (mode === 'cold') resetStyleSystemConfigCache();
            const view = await (mode === 'cold' ? catalog() : service).read({ refresh: mode === 'refresh' });
            assert.equal(view.projects.length, apps);
            assert.equal(view.components.length, apps * stories);
            assert.deepEqual(view.diagnostics, []);
            assert.equal(view.truncated, false);
            assert.equal(counters.candidateStories, mode === 'warm' ? 0 : apps * stories);
            work = undefined;
          },
          mode === 'warm' ? 100 : 20,
        );
        if (mode === 'cold') await service.read();
      }
    } finally {
      spy.mockRestore();
    }
  }
});

fixture('design check', async (root, measure) => {
  for (const [size, files, misses] of [
    ['small', 8, 2],
    ['near-limits', 256, 6],
  ] as const) {
    const workspace = path.join(root, size);
    fs.mkdirSync(workspace);
    const imports = Array.from({ length: misses }, (_, i) => `import './missing-bench-${i}';`).join('\n');
    for (let index = 0; index < files; index++) {
      const code = `export default {}; export const Primary = {};\n${imports}\n`;
      // 15 almost 512 KiB files plus 241 2 KiB files fits just under the 8 MiB total budget.
      const bytes = size === 'small' ? code.length : index < 15 ? 512 * 1024 - 1 : 2 * 1024;
      fs.writeFileSync(path.join(workspace, `${index}.stories.tsx`), code.padEnd(bytes, ' '));
    }
    const check = async (work: Work) => {
      work.importProbes = 0;
      work.directoriesVisited = 0;
      const report = await checkDesignTarget(
        { version: 1, appPath: '.', storyPath: `${files - 1}.stories.tsx`, storyExport: 'Primary', sourceRoots: ['.'] },
        workspace,
        {
          ...nodeDesignCheckFiles,
          readdir: (...args) => {
            work.directoriesVisited!++;
            return nodeDesignCheckFiles.readdir(...args);
          },
          realpath: (file) => {
            if (file.includes(`${path.sep}missing-bench-`)) work.importProbes!++;
            return nodeDesignCheckFiles.realpath(file);
          },
        },
        path,
      );
      assert.equal(report.coverage.filesChecked, files);
      assert.equal(report.status, 'incomplete');
      assert.equal(report.unresolved[0]?.code, 'missing-import');
      assert.equal(work.importProbes, misses * 14);
      work.filesChecked = files;
      work.bytesChecked = report.coverage.bytesChecked;
    };
    await measure(`designCheck/${size}/initial`, check, 1);
    await measure(`designCheck/${size}/repeat`, check, size === 'near-limits' ? 12 : 20);
  }
});
