import { setTimeout as delay } from 'node:timers/promises';

import * as layeredConfig from '@agimon-ai/po-config/layeredConfig';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_MODEL_GUIDANCE_PRESET, mergeModelGuidance } from '../../../src/services/modelGuidance';
import { loadModelGuidance } from '../../../src/services/modelGuidanceStore';
import { fixture, mount, trusted } from '../../guidanceFixture';

const defaultGuidance = mergeModelGuidance([DEFAULT_MODEL_GUIDANCE_PRESET]);
const repositoryRoot = '/repository';
const homeDirectory = '/home';
const files = new Map<string, string>();
const writeGlobal = (contents: string) => files.set('/home/.po/model-guidance.yaml', contents);
const writeRepository = (contents: string) => files.set('/repository/.po/model-guidance.yaml', contents);
const warn = vi.fn();
const input = { repositoryRoot, homeDirectory, environment: {}, warn };
beforeEach(() => {
  files.clear();
  warn.mockClear();
});

describe('loadModelGuidance', () => {
  it('returns the built-in default when the repository root is unknown', async () => {
    const load = mount(loadModelGuidance(fixture(files), trusted));
    expect(await load({ ...input, repositoryRoot: undefined })).toEqual(defaultGuidance);
  });

  it('returns the built-in default when neither document exists', async () => {
    const load = mount(loadModelGuidance(fixture(files), trusted));
    expect(await load(input)).toEqual(defaultGuidance);
  });

  it('merges the global document over the built-in default', async () => {
    const load = mount(loadModelGuidance(fixture(files), trusted));
    writeGlobal('modelGuidance:\n  claude-opus-5: Stay focused.\n');
    expect(await load(input)).toEqual({
      ...defaultGuidance,
      'claude-opus-5': 'Stay focused.',
    });
  });

  it('reads the repository document alone', async () => {
    const load = mount(loadModelGuidance(fixture(files), trusted));
    writeRepository('modelGuidance:\n  gpt-6-astra: Batch tools.\n');
    expect(await load(input)).toEqual({ 'gpt-6-astra': 'Batch tools.' });
  });

  it('lets the repository win one model id while other global ids survive', async () => {
    const load = mount(loadModelGuidance(fixture(files), trusted));
    writeGlobal('modelGuidance:\n  claude-opus-5: Stay focused.\n  gpt-6-astra: Batch tools.\n');
    writeRepository('modelGuidance:\n  claude-opus-5: Effect rules apply.\n');

    expect(await load(input)).toEqual({
      'claude-opus-5': 'Effect rules apply.',
      'gpt-6-astra': 'Batch tools.',
    });
  });

  it('preserves newlines from a block scalar', async () => {
    const load = mount(loadModelGuidance(fixture(files), trusted));
    writeRepository('modelGuidance:\n  m: |\n    First line.\n    Second line.\n');
    expect((await load(input)).m).toBe('First line.\nSecond line.');
  });

  it('treats an empty document as absent', async () => {
    const load = mount(loadModelGuidance(fixture(files), trusted));
    writeGlobal('');
    writeRepository('modelGuidance:\n  m: Kept.\n');
    expect(await load(input)).toEqual({ ...defaultGuidance, m: 'Kept.' });
  });

  it('reuses immutable snapshots, invalidates on edits and removal, and retries after malformed YAML', async () => {
    const load = mount(loadModelGuidance(fixture(files), trusted));
    writeGlobal('modelGuidance: {m: A}');
    const first = await load(input);
    expect(Object.isFrozen(first)).toBe(true);
    expect(await load(input)).toBe(first);
    writeGlobal('modelGuidance: {m: B}');
    expect((await load(input)).m).toBe('B');
    writeRepository('modelGuidance: [');
    expect(await load(input)).toEqual(defaultGuidance);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('model-guidance.yaml'));
    writeRepository('modelGuidance: {m: C}');
    expect((await load(input)).m).toBe('C');
    files.delete('/repository/.po/model-guidance.yaml');
    expect((await load(input)).m).toBe('B');
  });
  it('uses the admitted PO_HOME and retries read failures even when notice delivery fails', async () => {
    const fs = fixture(files);
    const load = mount(loadModelGuidance(fs, trusted));
    const options = { ...input, environment: { PO_HOME: '/custom' } };
    files.set('/custom/model-guidance.yaml', 'modelGuidance: {m: Custom}');
    vi.spyOn(fs, 'readTextFile').mockRejectedValueOnce(new Error('unavailable'));
    warn.mockRejectedValueOnce(new Error('unavailable'));
    expect(await load(options)).toEqual(defaultGuidance);
    expect((await load(options)).m).toBe('Custom');
  });

  it('skips parsing identical revisions but distinguishes identical content at different paths', async () => {
    const parse = vi.spyOn(layeredConfig, 'readPoConfigSourcesAsync');
    try {
      const load = mount(loadModelGuidance(fixture(files), trusted));
      writeGlobal('modelGuidance: {m: A}');
      await load(input);
      await load(input);
      expect(parse).toHaveBeenCalledTimes(1);
      await load({ ...input, repositoryRoot: '/other' });
      expect(parse).toHaveBeenCalledTimes(2);
      writeGlobal('modelGuidance: [');
      await load(input);
      await load(input);
      expect(parse).toHaveBeenCalledTimes(4);
    } finally {
      parse.mockRestore();
    }
  });

  it('starts both reads together and recovers after cancellation without warning', async () => {
    const fs = fixture(files);
    const controller = new AbortController();
    const reads = vi.spyOn(fs, 'readTextFile').mockImplementation(async (_, context) => {
      await delay(1000, undefined, { signal: context.abortSignal });
      throw new Error('expected cancellation');
    });
    const load = mount(loadModelGuidance(fs, trusted));
    const cancelled = load({ ...input, signal: controller.signal });
    controller.abort();
    expect(await cancelled).toEqual(defaultGuidance);
    expect(reads).toHaveBeenCalledTimes(2);
    expect(warn).not.toHaveBeenCalled();
    reads.mockRestore();
    writeGlobal('modelGuidance: {m: recovered}');
    expect((await load(input)).m).toBe('recovered');
  });

  it('releases waiting turns when the host interrupts the leader', async () => {
    const fs = fixture(files);
    const host = new AbortController();
    const reads = vi.spyOn(fs, 'readTextFile').mockImplementation(async (_, context) => {
      await delay(1000, undefined, { signal: context.abortSignal });
      throw new Error('expected interruption');
    });
    let first = true;
    const load = mount(loadModelGuidance(fs, trusted), () => (first ? host.signal : undefined));
    const leader = load(input);
    first = false;
    const waiting = load(input);
    host.abort();
    expect(await Promise.all([leader, waiting])).toEqual([defaultGuidance, defaultGuidance]);
    expect(reads).toHaveBeenCalledTimes(2);
    reads.mockRestore();
    writeGlobal('modelGuidance: {m: recovered}');
    expect((await load(input)).m).toBe('recovered');
  });

  it('coalesces overlapping turns and rejects a delayed stale revision', async () => {
    const fs = fixture(files);
    const read = fs.readTextFile;
    let release!: () => void;
    let markStarted!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const spy = vi.spyOn(fs, 'readTextFile').mockImplementation(async (path, context) => {
      const captured = await read(path, context);
      if (path.startsWith(repositoryRoot)) {
        markStarted();
        await gate;
      }
      return captured;
    });
    const load = mount(loadModelGuidance(fs, trusted));
    writeRepository('modelGuidance: {m: B}');
    const stale = load(input);
    await started;
    writeRepository('modelGuidance: {m: A}');
    const latest = [load(input), load(input)];
    release();
    expect((await Promise.all([stale, ...latest])).map((snapshot) => snapshot.m)).toEqual(['A', 'A', 'A']);
    expect(spy).toHaveBeenCalledTimes(4);
  });
});

it.runIf(process.env.MEASURE_GUIDANCE)('profiles turn refresh with 5ms source reads', async () => {
  writeRepository('modelGuidance: {m: A}');
  for (const mode of ['cold', 'warm', 'concurrent', 'cancelled']) {
    const fs = fixture(files);
    const read = fs.readTextFile;
    let active = 0,
      peak = 0,
      reads = 0;
    fs.readTextFile = async (path, context) => {
      reads++;
      peak = Math.max(peak, ++active);
      try {
        await delay(5, undefined, { signal: context.abortSignal });
        return await read(path, context);
      } finally {
        active--;
      }
    };
    let load = mount(loadModelGuidance(fs, trusted));
    await load(input);
    reads = peak = 0;
    const times: number[] = [];
    for (let i = 0; i < 50; i++) {
      if (mode === 'cold') load = mount(loadModelGuidance(fs, trusted));
      const start = performance.now();
      if (mode === 'concurrent') await Promise.all([load(input), load(input), load(input)]);
      else if (mode === 'cancelled') {
        const controller = new AbortController();
        const result = load({ ...input, signal: controller.signal });
        await delay(1);
        controller.abort();
        await result;
      } else await load(input);
      times.push(performance.now() - start);
      expect(active).toBe(0);
    }
    times.sort((a, b) => a - b);
    console.info({ mode, median: times[24], p95: times[47], reads, peak, active });
  }
});

it('never reads repository guidance without matching live approval', async () => {
  const fs = fixture(files);
  const reads = vi.spyOn(fs, 'readTextFile');
  writeGlobal('modelGuidance: {m: owner}');
  writeRepository('modelGuidance: {m: repo}');
  expect((await mount(loadModelGuidance(fs))(input)).m).toBe('owner');
  const current = { identity: 'repo', revision: 'A' };
  const approved = { ...current };
  const load = mount(loadModelGuidance(fs, { resolve: () => ({ current, approved }) }));
  approved.identity = 'other';
  expect((await load(input)).m).toBe('owner');
  expect(reads.mock.calls.map(([path]) => path)).toEqual(Array(2).fill('/home/.po/model-guidance.yaml'));
  approved.identity = 'repo';
  expect((await load(input)).m).toBe('repo');
  current.revision = 'B';
  expect((await load(input)).m).toBe('owner');
});

it('rejects excessive bytes, complexity and output without leaking content', async () => {
  const load = mount(loadModelGuidance(fixture(files), trusted));
  for (const text of [
    '#' + '界'.repeat(12000) + '\nmodelGuidance: {m: secret}',
    'modelGuidance: {m: &a secret, n: *a}',
    'modelGuidance: {m: secret, n: ' + '['.repeat(33) + ']'.repeat(33) + '}',
    'modelGuidance: {m: secret' + 'a'.repeat(4091) + '}',
  ]) {
    writeRepository(text);
    expect(await load(input)).toEqual(defaultGuidance);
  }
  expect(warn).toHaveBeenCalledTimes(4);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('repository model-guidance.yaml'));
  expect(JSON.stringify(warn.mock.calls)).not.toContain('secret');
});

it('discards a repository snapshot when trust expires during the read', async () => {
  writeRepository('modelGuidance: {m: repo}');
  const resolve = vi.fn().mockReturnValueOnce(trusted.resolve(repositoryRoot));
  const load = mount(loadModelGuidance(fixture(files), { resolve }));
  expect(await load(input)).toEqual(defaultGuidance);
});
