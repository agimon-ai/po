import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { hashLine } from '@agimon-ai/po-hashline';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { EvalCache } from '../../src/services/evalCache';
import { EvalEngine } from '../../src/services/evalEngine';
import { getDesignPatterns } from '../../src/services/patternService';
import type { ResolvedConfig, ResolvedRule } from '../../src/types/vibeLint';
import { testPath } from '../testPath';

let root: string;
let file: string;
const rule: ResolvedRule = {
  severity: 'error',
  pluginName: 'fixture',
  definition: { rule: 'Handle errors', rationale: 'Do not lose failures.' },
};

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-vibe-eval-')));
  file = path.join(root, 'fixture.ts');
  fs.writeFileSync(file, 'export const fixture = 1;');
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function deferred<A>() {
  let resolve!: (value: A) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<A>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function engine(cache = new EvalCache()): EvalEngine {
  return new EvalEngine(cache, { fs: createNodePlatform().env(root) });
}
function rules(): Map<string, Map<string, ResolvedRule>> {
  return new Map([[file, new Map([['handle-errors', rule]])]]);
}
function boundary() {
  return { boundaryId: 'service', boundaryName: 'service', configRoot: root };
}

describe('Po evaluation (ported upstream prompt, membership, chunk and cache contracts)', () => {
  it('includes boundary context, rule options, examples and file content in the prompt', () => {
    const resolved: ResolvedRule = {
      ...rule,
      options: { allowed: ['safe'] },
      definition: { ...rule.definition, passExamples: ['good'], failExamples: ['bad'] },
    };
    const prompt = engine().buildUserPrompt(
      [file],
      ['source body'],
      new Map([[file, new Map([['handle-errors', resolved]])]]),
      boundary(),
    );
    expect(prompt).toContain('SERVICE BOUNDARY: service [service]');
    expect(prompt).toContain('source body');
    expect(prompt).toContain('"allowed":["safe"]');
    expect(prompt).toContain('Bad: bad');
    expect(prompt).toContain('Good: good');
  });

  it('normalizes aliases, configured severity and duplicate violations', () => {
    const violation = {
      file: 'fixture.ts',
      ruleId: 'handle-errors',
      severity: 'warn',
      message: 'Failure discarded',
      line: 1,
    };
    const result = engine().parseResponse(
      JSON.stringify({ violations: [violation, violation] }),
      [file],
      rules(),
      root,
    );
    expect(result).toEqual([{ ...violation, file, severity: 'error' }]);
  });

  it('pins hashline anchors to the reviewed line and drops invented ones', () => {
    const content = 'const a = 1;\nthrow error;\nconst b = 2;';
    const anchor = `2#${hashLine('throw error;')}`;
    const base = { file: 'fixture.ts', ruleId: 'handle-errors', severity: 'error', message: 'Bad' };
    const parse = (extra: object) =>
      engine().parseResponse(JSON.stringify({ violations: [{ ...base, ...extra }] }), [file], rules(), root, [content]);
    expect(parse({ anchor, line: 9 })[0]).toMatchObject({ line: 2, anchor });
    expect(parse({ anchor: anchor.replace('2#', '3#') })[0]).toMatchObject({ line: 2, anchor });
    expect(parse({ anchor: '1#zzz', line: 1 })[0]).toEqual({ ...base, file, line: 1 });
  });
  it.each([
    ['{"violations":[]}', 'the earlier finding was incorrect'],
    ['```json\n{"violations":[]}\n```', 'the earlier finding was incorrect'],
  ])('honors one explicitly corrected review: %s', async (correction, reason) => {
    const cache = new EvalCache();
    const draft = JSON.stringify({
      violations: [{ file: 'fixture.ts', ruleId: 'handle-errors', severity: 'error', message: 'Failure discarded' }],
    });
    const result = await engine(cache).evaluateBoundary([file], rules(), boundary(), {
      completion: async () => `${draft}\n\nCorrection: ${reason}.\n\n${correction}`,
    });
    expect(result.degraded).not.toBe(true);
    expect(result.violations).toEqual([]);
    expect(cache.size).toBe(1);
  });

  it('validates and keeps findings in the corrected review', () => {
    const valid = { file, ruleId: 'handle-errors', severity: 'error', message: 'Failure discarded' };
    const reply = `{"violations":[]}\nCorrection: missed a finding.\n${JSON.stringify({ violations: [valid] })}`;
    expect(engine().parseResponse(reply, [file], rules(), root)).toEqual([valid]);
  });

  it.each([
    'not json',
    '{}',
    '{"issues":[]}',
    '{"violations":[{}]}',
    '{"violations":[{"file":"outside.ts","ruleId":"handle-errors","severity":"error","message":"bad"}]}',
    '{"violations":[]}\nSome extra text',
    '{"violations":[]}\n{"violations":[]}',
    'not json\nCorrection:\n{"violations":[]}',
    '{"violations":[]}\nCorrection:\n{"violations":[{}]}',
    '{"violations":[]}\nCorrection:\n{"violations":[]}\nCorrection:\n{"violations":[]}',
  ])('invalid response remains degraded and is not cached: %s', async (response) => {
    const cache = new EvalCache();
    const result = await engine(cache).evaluateBoundary([file], rules(), boundary(), {
      completion: async () => response,
    });
    expect(result.degraded).toBe(true);
    expect(cache.size).toBe(0);
  });

  it('caches full content plus model and returns detached results', async () => {
    const completion = vi.fn(async () => '{"violations":[]}');
    const evaluator = engine();
    const request = { completion, modelReference: 'provider/one' };
    const first = await evaluator.evaluateBoundary([file], rules(), boundary(), request);
    first.filesReviewed.length = 0;
    expect((await evaluator.evaluateBoundary([file], rules(), boundary(), request)).filesReviewed).toEqual([file]);
    expect(completion).toHaveBeenCalledTimes(1);
    await evaluator.evaluateBoundary([file], rules(), boundary(), { ...request, modelReference: 'provider/two' });
    fs.writeFileSync(file, 'export const fixture = 2;');
    await evaluator.evaluateBoundary([file], rules(), boundary(), request);
    expect(completion).toHaveBeenCalledTimes(3);
  });

  it.each([112868, 135700, 256 * 1024])('reviews all %i bytes of bounded large text', async (bytes) => {
    const content = 'x'.repeat(bytes - 4) + '\nend';
    fs.writeFileSync(file, content);
    const completion = vi.fn(async ({ input }: { input: string }) => {
      expect(input).toContain(`1#${hashLine(content.split('\n')[0])}|${content.split('\n')[0]}`);
      expect(input).toContain(`2#${hashLine('end')}|end`);
      expect(input.length).toBeLessThanOrEqual(400000);
      return '{"violations":[]}';
    });
    const result = await engine().evaluateBoundary([file], rules(), boundary(), { completion });
    expect(result.degraded).not.toBe(true);
    expect(result.filesReviewed).toEqual([file]);
    expect(completion).toHaveBeenCalledTimes(1);
  });

  it('rejects a byte-bounded file whose tagged lines exceed the prompt bound', async () => {
    fs.writeFileSync(file, 'x\n'.repeat(100000));
    const completion = vi.fn(async () => '{"violations":[]}');
    const result = await engine().evaluateBoundary([file], rules(), boundary(), { completion });
    expect(result.degradedReason).toContain('exceeds 400000 characters');
    expect(completion).not.toHaveBeenCalled();
  });

  it('does not silently truncate oversized content or invoke the model', async () => {
    fs.writeFileSync(file, 'x'.repeat(256 * 1024 + 1));
    const completion = vi.fn(async () => '{"violations":[]}');
    const result = await engine().evaluateBoundary([file], rules(), boundary(), { completion });
    expect(result.degraded).toBe(true);
    expect(completion).not.toHaveBeenCalled();
  });

  it('skips deterministic-only rules without requiring a model', async () => {
    const deterministic = new Map([
      [file, new Map([['check', { ...rule, definition: { ...rule.definition, preflight: true } }]])],
    ]);
    const result = await engine().evaluateBoundary([file], deterministic, boundary());
    expect(result.degraded).not.toBe(true);
    expect(result.filesReviewed).toEqual([]);
  });

  it('rejects cancelled evaluation', async () => {
    const controller = new AbortController();
    controller.abort(new Error('cancelled review'));
    await expect(engine().evaluateBoundary([file], rules(), boundary(), { signal: controller.signal })).rejects.toThrow(
      'cancelled review',
    );
  });

  it('runs independent chunks together and retries only a malformed chunk without losing findings', async () => {
    const other = path.join(root, 'other.ts');
    for (const name of [file, other]) fs.writeFileSync(name, 'x'.repeat(210000));
    const assigned = rules();
    assigned.set(other, assigned.get(file)!);
    const finding = { file, ruleId: 'handle-errors', severity: 'error', message: 'Dropped error' };
    const evaluator = engine();
    const gate = deferred<void>();
    let retry = false;
    const completion = vi.fn(async ({ input }: { input: string }) => {
      if (input.includes(other)) {
        gate.resolve();
        return retry ? '{"violations":[]}' : 'bad reply';
      }
      await gate.promise;
      return JSON.stringify({ violations: [finding] });
    });
    const check = () => evaluator.evaluateBoundary([file, other], assigned, boundary(), { completion });
    const first = await check();
    expect(first).toMatchObject({ degraded: true, failedFiles: [other], violations: [finding] });
    first.violations[0].message = 'mutated';
    retry = true;
    const second = await check();
    expect(second.degraded).not.toBe(true);
    expect(second.violations).toEqual([finding]);
    expect(completion).toHaveBeenCalledTimes(3);
  });

  it('separates reassigned rules, reviewer policies, timeout and configuration', async () => {
    const other = path.join(root, 'other.ts');
    fs.copyFileSync(file, other);
    const completion = vi.fn(async () => '{"violations":[]}');
    const evaluator = engine();
    const a = new Map([['a', rule]]);
    const b = new Map([['b', rule]]);
    const assigned = new Map([
      [file, a],
      [other, b],
    ]);
    const check = (options = {}) =>
      evaluator.evaluateBoundary([file, other], assigned, boundary(), { completion, ...options });
    await check();
    assigned.set(file, b);
    assigned.set(other, a);
    await check();
    await check({ timeoutMs: 1000 });
    await check({ policyIdentity: 'policy' });
    await check({ configFingerprint: 'config' });
    expect(completion).toHaveBeenCalledTimes(5);
  });

  it('shares running reviews without tying their lifetime to the first waiter', async () => {
    const cache = new EvalCache();
    const evaluator = engine(cache);
    const first = new AbortController();
    const gate = deferred<string>();
    const started = deferred<void>();
    const joined = deferred<void>();
    const completion = vi.fn(({ signal }: { signal?: AbortSignal }) => {
      started.resolve();
      signal?.addEventListener('abort', () => gate.reject(signal.reason), { once: true });
      return gate.promise;
    });
    const one = evaluator.evaluateBoundary([file], rules(), boundary(), { completion, signal: first.signal });
    await started.promise;
    // Starting the outer dispatch does not guarantee the second caller has reached the shared lookup.
    const lookup = cache.lookupEffect.bind(cache);
    vi.spyOn(cache, 'lookupEffect').mockImplementationOnce((...args) => {
      const running = lookup(...args);
      joined.resolve();
      return running;
    });
    const two = evaluator.evaluateBoundary([file], rules(), boundary(), {
      completion,
      invocation: { runExit: (program, options) => Effect.runPromiseExit(program, options) },
    });
    await joined.promise;
    first.abort(new Error('first cancelled'));
    await expect(one).rejects.toThrow('first cancelled');
    gate.resolve('{"violations":[]}');
    expect((await two).degraded).not.toBe(true);
    expect(completion).toHaveBeenCalledTimes(1);
    expect(cache.size).toBe(1);
    await cache.close();
    expect(cache.size).toBe(0);
  });

  it('interrupts the shared lookup once both callers leave and accepts a retry', async () => {
    const cache = new EvalCache();
    const invocation = { runExit: Effect.runPromiseExit };
    const controllers = [new AbortController(), new AbortController()];
    const aborted = deferred<void>();
    const review = vi.fn(
      (signal: AbortSignal) =>
        new Promise<never>((_, reject) => {
          signal.addEventListener(
            'abort',
            () => {
              aborted.resolve();
              reject(signal.reason);
            },
            { once: true },
          );
        }),
    );
    const jobs = controllers.map((controller) => cache.lookup('shared', review, controller.signal, invocation));
    await vi.waitFor(() => expect(review).toHaveBeenCalledOnce());
    const results = Promise.allSettled(jobs);
    for (const controller of controllers) controller.abort();
    expect((await results).map((outcome) => outcome.status)).toEqual(['rejected', 'rejected']);
    await aborted.promise;
    await cache.join();
    expect(cache.size).toBe(0);
    const value = { violations: [], summary: 'clean', filesReviewed: [file] };
    await expect(cache.lookup('shared', async () => value, new AbortController().signal, invocation)).resolves.toEqual(
      value,
    );
    await cache.close();
  });

  it('cancels outstanding cache work on invalidation and prevents stale reuse', async () => {
    const cache = new EvalCache();
    const evaluator = engine(cache);
    const started = deferred<void>();
    let cancelled = false;
    const review = evaluator.evaluateBoundary([file], rules(), boundary(), {
      completion: ({ signal }) =>
        new Promise<string>((_, reject) => {
          started.resolve();
          signal?.addEventListener(
            'abort',
            () => {
              cancelled = true;
              reject(signal.reason);
            },
            { once: true },
          );
        }),
    });
    await started.promise;
    cache.clear();
    expect((await review).degraded).toBe(true);
    expect(cancelled).toBe(true);
    const completion = vi.fn(async () => '{"violations":[]}');
    await evaluator.evaluateBoundary([file], rules(), boundary(), { completion });
    expect(completion).toHaveBeenCalledTimes(1);
  });

  it('joins interrupted reviewer cleanup before closing and never caches its late reply', async () => {
    const cache = new EvalCache();
    const started = deferred<void>();
    const interrupted = deferred<void>();
    const cleanup = deferred<void>();
    const review = engine(cache).evaluateBoundary([file], rules(), boundary(), {
      invocation: { runExit: (program, options) => Effect.runPromiseExit(program, options) },
      completion: async ({ signal }) => {
        signal?.addEventListener('abort', () => interrupted.resolve(), { once: true });
        started.resolve();
        await cleanup.promise;
        return '{"violations":[]}';
      },
    });
    await started.promise;
    let closed = false;
    const closing = cache.close().then(() => {
      closed = true;
    });
    await interrupted.promise;
    expect((await review).degraded).toBe(true);
    expect(closed).toBe(false);
    cleanup.resolve();
    await closing;
    expect(cache.size).toBe(0);
  });

  it('reviews a readable sibling without inventing a boundary when another prompt is too large', async () => {
    const other = path.join(root, 'other.ts');
    fs.writeFileSync(other, 'x\n'.repeat(100000));
    const assigned = rules();
    assigned.set(other, assigned.get(file)!);
    const completion = vi.fn(async ({ input }: { input: string }) => {
      expect(input).not.toContain('SERVICE BOUNDARY');
      expect(input).toContain(file);
      expect(input).not.toContain(other);
      return '{"violations":[]}';
    });
    const result = await engine().evaluateBoundary(
      [other, file],
      assigned,
      { ...boundary(), boundaryName: '' },
      { completion },
    );
    expect(result.failedFiles).toEqual([other]);
    expect(completion).toHaveBeenCalledTimes(1);
  });

  it('bounds aggregate prompts by chunking files', async () => {
    const files = Array.from({ length: 5 }, (_, index) => path.join(root, `file${index}.ts`));
    for (const name of files) fs.writeFileSync(name, 'x'.repeat(100000));
    const assigned = new Map(files.map((name) => [name, new Map([['handle-errors', rule]])]));
    const completion = vi.fn(async ({ input }: { input: string }) => {
      expect(input.length).toBeLessThanOrEqual(400000);
      return '{"violations":[]}';
    });
    const result = await engine().evaluateBoundary(files, assigned, boundary(), { completion });
    expect(result.degraded).not.toBe(true);
    expect(completion).toHaveBeenCalledTimes(2);
  });
});

describe('evaluation failure and enrichment boundaries', () => {
  it('rejects unassigned rules and invalid line data, accepts fenced JSON, and filters compliant descriptions', () => {
    const response = (values: unknown[]) => JSON.stringify({ violations: values });
    const valid = { file, ruleId: 'handle-errors', severity: 'error', message: 'Failure discarded' };
    const evaluator = engine();
    for (const candidate of [
      null,
      'bad',
      { ...valid, line: 0 },
      { ...valid, line: '1' },
      { ...valid, message: '' },
      { ...valid, severity: 'off' },
      { ...valid, ruleId: 'unknown' },
    ]) {
      expect(() => evaluator.parseResponse(response([candidate]), [file], rules(), root)).toThrow();
    }
    expect(
      evaluator.parseResponse('```json\n' + response([{ ...valid, line: null }]) + '\n```', [file], rules(), root),
    ).toEqual([valid]);
    expect(
      evaluator.parseResponse(response([{ ...valid, message: 'No violations found' }]), [file], rules(), root),
    ).toEqual([]);
  });

  it('uses per-file rule options and warning ordering without boundary context', () => {
    const other = path.join(root, 'other.ts');
    const warning: ResolvedRule = { ...rule, severity: 'warn', options: { a: 1 } };
    const assigned = new Map([
      [file, new Map([['r', warning]])],
      [other, new Map([['r', warning]])],
    ]);
    const prompt = engine().buildUserPrompt([file, other], ['one', 'two'], assigned);
    expect(prompt).toContain('WARNING RULES');
    expect(prompt).toContain(`Applies to: ${file}, ${other}`);
    expect(prompt).not.toContain('SERVICE BOUNDARY');
  });

  it('deduplicates shared enrichment functions and incorporates their text', async () => {
    const enrich = vi.fn(async () => ({ text: 'dynamic context' }));
    const a: ResolvedRule = { ...rule, options: { a: 1 }, definition: { ...rule.definition, enrichContext: enrich } };
    const b: ResolvedRule = {
      ...rule,
      severity: 'warn' as const,
      definition: { ...rule.definition, enrichContext: enrich },
    };
    const assigned = new Map([
      [
        file,
        new Map([
          ['a', a],
          ['b', b],
        ]),
      ],
    ]);
    const completion = vi.fn(async ({ input }: { input: string }) => {
      expect(input).toContain('Context: dynamic context');
      return JSON.stringify({ violations: [{ ruleId: 'b', file, severity: 'error', message: 'Warning finding' }] });
    });
    const result = await engine().evaluateBoundary([file], assigned, boundary(), { completion });
    expect(enrich).toHaveBeenCalledTimes(1);
    expect(result.violations[0].severity).toBe('warn');
    expect(result.summary).toContain('warning(s)');
  });

  it('reports enrichment failures, unsupported screenshots and missing models as degraded', async () => {
    const evaluateWith = (enrichContext: ResolvedRule['definition']['enrichContext']) =>
      engine().evaluateBoundary(
        [file],
        new Map([[file, new Map([['r', { ...rule, definition: { ...rule.definition, enrichContext } }]])]]),
        boundary(),
        { completion: async () => '{"violations":[]}' },
      );
    expect((await evaluateWith(async () => null)).degraded).not.toBe(true);
    expect((await evaluateWith(async () => ({ text: '', screenshotPaths: ['visual.png'] }))).degradedReason).toContain(
      'Screenshot',
    );
    expect(
      (
        await evaluateWith(async () => {
          throw new Error('plugin failed');
        })
      ).degradedReason,
    ).toBe('plugin failed');
    expect((await engine().evaluateBoundary([file], rules(), boundary())).degradedReason).toContain('unavailable');
    expect(
      (await engine().evaluateBoundary([file], rules(), boundary(), { completion: () => Promise.reject('rejected') }))
        .degradedReason,
    ).toBe('rejected');
  });

  it('cancels in-flight completion even when the completion ignores its signal', async () => {
    const controller = new AbortController();
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const review = engine().evaluateBoundary([file], rules(), boundary(), {
      signal: controller.signal,
      completion: () => {
        entered();
        return new Promise<string>(() => {});
      },
    });
    await started;
    controller.abort(new Error('cancelled in flight'));
    await expect(review).rejects.toThrow('cancelled in flight');
  });

  it('rejects oversized responses and individual prompts', async () => {
    expect(
      (await engine().evaluateBoundary([file], rules(), boundary(), { completion: async () => 'x'.repeat(400001) }))
        .degradedReason,
    ).toContain('response exceeds');
    const oversized: ResolvedRule = { ...rule, definition: { ...rule.definition, rule: 'x'.repeat(400001) } };
    const result = await engine().evaluateBoundary([file], new Map([[file, new Map([['r', oversized]])]]), boundary(), {
      completion: async () => '{"violations":[]}',
    });
    expect(result.degradedReason).toContain('prompt');
    await expect(engine().evaluateBoundary(Array<string>(257).fill(file), rules(), boundary())).rejects.toThrow('256');
  });
});

describe('memory cache', () => {
  it('evicts the least recently used result at 200 entries', () => {
    const cache = new EvalCache();
    for (let i = 0; i < 200; i++) cache.set(String(i), { violations: [], filesReviewed: [], summary: String(i) });
    cache.get('0');
    cache.set('new', { violations: [], filesReviewed: [], summary: 'new' });
    expect(cache.has('0')).toBe(true);
    expect(cache.has('1')).toBe(false);
    expect(cache.size).toBe(200);
  });
  it('does not collide on ambiguous concatenation', async () => {
    expect(await EvalCache.computeKey(['a', 'bc'], ['r'])).not.toBe(await EvalCache.computeKey(['ab', 'c'], ['r']));
  });
});

it('includes config and plugin patterns and excludes nonmatching files', () => {
  const config: ResolvedConfig = {
    configRoot: root,
    rules: new Map(),
    boundaries: [],
    overrides: [],
    ignore: [],
    patterns: { local: { includes: ['*.ts'], description: 'Local guidance' } },
    plugins: [
      {
        name: 'fixture',
        rules: {},
        patterns: {
          plugin: { includes: ['*.ts'], description: 'Plugin guidance' },
          ignored: { includes: ['*.png'], description: 'Image guidance' },
        },
      },
    ],
  };
  expect(getDesignPatterns(testPath, file, config).map(({ name, plugin }) => [name, plugin])).toEqual([
    ['local', 'config'],
    ['plugin', 'fixture'],
  ]);
  expect(getDesignPatterns(testPath, path.join(root, 'other.css'), config)).toEqual([]);
  expect(
    getDesignPatterns(testPath, file, { ...config, patterns: undefined, plugins: [{ name: 'bare', rules: {} }] }),
  ).toEqual([]);
});
