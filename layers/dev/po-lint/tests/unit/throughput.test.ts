import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import type { DelegationRequest, DelegationResult } from '@agimon-ai/po-session/delegation';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import * as lintCore from '../../src/services/lintCore';
import type { ReviewAgentBinding } from '../../src/services/reviewAgent/type';
import { createReviewLimiter } from '../../src/services/reviewLimiter';
import { createReviewState } from '../../src/services/reviewState';
import { createSessionReview } from '../../src/services/sessionReview';
import { testModuleLoader, testPath } from '../testPath';

const measure = process.env.PO_LINT_PERF === '1';
const samples = 20;

describe.for([
  { name: 'interleaved', files: ['a.ts', 'b.ts', 'a2.ts'], calls: 2 },
  { name: 'unmatched', files: ['x.ts', 'y.ts', 'z.ts'], calls: 1 },
  { name: 'oversized', files: Array.from({ length: 257 }, (_, i) => `a${i}.ts`), calls: 2 },
  { name: 'repeated', files: ['a.ts', 'a2.ts'], calls: 1 },
])('reviews $name edits without redundant calls', ({ name, files, calls }) => {
  const times: number[] = [];
  let peakListeners = 0;
  let peakCalls = 0;
  // Run zero warms up each scenario and is the only run in ordinary tests.
  it.for(Array.from({ length: measure ? samples + 1 : 1 }, (_, i) => i))(
    'run %i',
    async (index, { onTestFinished }) => {
      const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-throughput-')));
      onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
      fs.writeFileSync(
        path.join(root, 'po-lint.config.yaml'),
        `root: true
plugins: [core]
rules:
  prefer-strict-types: error
boundaries:
  - name: A
    pattern: "a*.ts"
  - name: B
    pattern: "b*.ts"
`,
      );
      for (const file of files) fs.writeFileSync(path.join(root, file), 'export const value = 1;');
      const batches: string[][] = [];
      const create = lintCore.createLintCore;
      const spy = vi.spyOn(lintCore, 'createLintCore').mockImplementation((options) => {
        const core = create(options);
        const check = core.check.bind(core);
        core.check = (paths, params) => {
          if (params?.mode === 'full') batches.push([...paths]);
          return check(paths, params);
        };
        return core;
      });
      onTestFinished(() => {
        spy.mockRestore();
      });
      const listeners = new Set<(event: DelegationResult) => void>();
      let active = 0;
      let peak = 0;
      let count = 0;
      const request = async (input: DelegationRequest) => {
        count++;
        peak = Math.max(peak, ++active);
        await new Promise((resolve) => setTimeout(resolve, 10));
        active--;
        for (const listener of listeners)
          listener({
            requestId: input.requestId,
            runId: input.requestId,
            status: 'completed',
            output: '{"violations":[]}',
          });
      };
      const binding = {
        scope: {
          on: (_name: string, listener: (event: DelegationResult) => void) => {
            listeners.add(listener);
            if (index) peakListeners = Math.max(peakListeners, listeners.size);
            return () => listeners.delete(listener);
          },
        },
        service: { sessionId: 'session', generation: 'g', request, cancel: vi.fn() },
      } as unknown as ReviewAgentBinding;
      const resolve = vi.fn(async () => ({ identity: 'test', candidates: [] }));
      const signal = new AbortController().signal;
      const platform = createNodePlatform().env(root);
      const writes = vi.spyOn(platform, 'writeFile');
      const global = createReviewLimiter();
      const runtime = await createSessionReview({
        execution: {
          sessionId: 'session',
          cwd: root,
          repoRoot: root,
          environment: {},
          session: { entries: async () => [], appendCustomEntry: vi.fn() },
        } as unknown as PoHeadlessExecutionContext,
        path: testPath,
        moduleLoader: testModuleLoader,
        fs: platform,
        invocation: { runExit: Effect.runPromiseExit },
        homeDirectory: root,
        workspace: createReviewState(),
        global,
        signal,
        reviewConfig: {
          resolve,
          resolveFeature: () => ({ enabled: true, models: [], enabledOrigin: 'default', modelsOrigin: 'default' }),
        },
        reviewAgent: () => binding,
      });
      onTestFinished(async () => {
        runtime.dispose();
        await runtime.join?.();
        writes.mockRestore();
      });
      const start = performance.now();
      if (name === 'repeated') {
        await runtime.check({ files }, signal);
        await runtime.check({ files }, signal);
      } else {
        await runtime.observeChanges(files);
        await runtime.reviewPending(signal);
      }
      const elapsed = performance.now() - start;
      const status = runtime.status();
      const reviewed = status.files.filter((file) => file.status === 'reviewed');
      expect(global.status()).toMatchObject({ active: 0, queued: 0 });
      expect(listeners.size).toBe(0);
      if (index) {
        times.push(elapsed);
        peakCalls = Math.max(peakCalls, peak);
        if (times.length === samples) {
          times.sort((a, b) => a - b);
          console.info(
            JSON.stringify({
              name,
              samples,
              peakCalls,
              peakListeners,
              p50Ms: times[Math.ceil(samples * 0.5) - 1],
              p95Ms: times[Math.ceil(samples * 0.95) - 1],
              maxRssKiB: process.resourceUsage().maxRSS,
              lastRun: {
                calls: count,
                policyLookups: resolve.mock.calls.length,
                writes: writes.mock.calls.length,
                batches: batches.map((batch) => batch.length),
                reviewed: reviewed.length,
              },
            }),
          );
        }
      }
      expect(count).toBe(calls);
      expect(resolve).toHaveBeenCalledTimes(2);
      expect(active).toBe(0);
      expect(status.inFlight).toBe(0);
      expect(status.queued).toBe(0);
      if (name === 'interleaved') {
        expect(batches.map((batch) => batch.map((file) => path.basename(file)).sort())).toEqual(
          expect.arrayContaining([['a.ts', 'a2.ts'], ['b.ts']]),
        );
      }
      // Explicit checks of unedited files return results without joining the session's review list.
      const tracked = name === 'repeated' ? [] : files.map((file) => path.join(root, file)).sort();
      expect(reviewed.map((file) => file.path).sort()).toEqual(tracked);
      if (name === 'oversized') {
        expect(batches.map((batch) => batch.length).sort((a, b) => b - a)).toEqual([256, 1]);
        expect(batches.flat().sort()).toEqual(files.map((file) => path.join(root, file)).sort());
        await runtime.reviewPending(signal);
        expect(batches).toHaveLength(2);
        expect(count).toBe(calls);
      }
    },
  );
});
