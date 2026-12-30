import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createReviewsConfigLoader, reviewConfigCandidatePaths } from '../../../src/services/reviewsConfig';
import { makeWorkspaceEngine } from '../../../src/services/workspaceEngine';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function mkWorkspace() {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'po-review-cfg-'));
  tempDirs.push(base);
  const home = path.join(base, 'home');
  const cwd = path.join(base, 'workspace');
  await fs.mkdir(home, { recursive: true });
  await fs.mkdir(cwd, { recursive: true });
  const files = createNodePlatform().env(cwd);
  return { home, cwd, files };
}

function reviewYaml(before: string): string {
  return `
reviews:
  good-rule:
    match: { subject: email.send }
    severity: error
    before: ${before}
`;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function pauseNextRead(files: Awaited<ReturnType<typeof mkWorkspace>>['files'], target: string) {
  const captured = deferred<AbortSignal | undefined>();
  const resume = deferred<void>();
  const read = files.readTextFile.bind(files);
  let paused = false;
  vi.spyOn(files, 'readTextFile').mockImplementation(async (filePath, context) => {
    const result = await read(filePath, context);
    if (filePath === target && !paused) {
      paused = true;
      captured.resolve(context.abortSignal);
      // Model a host read which has captured bytes but does not cooperate with cancellation.
      await resume.promise;
    }
    return result;
  });
  return { captured: captured.promise, resume: resume.resolve };
}

describe('reviewsConfig data-only loader', () => {
  it('shares one bounded scan among concurrent loads and isolates cancellation of the first waiter', async () => {
    const { home, cwd, files } = await mkWorkspace();
    const firstWave = deferred<void>();
    const resume = deferred<void>();
    const read = files.readTextFile.bind(files);
    const readSpy = vi.spyOn(files, 'readTextFile').mockImplementation(async (filePath, context) => {
      if (readSpy.mock.calls.length === 3) firstWave.resolve();
      await resume.promise;
      return read(filePath, context);
    });
    const loader = createReviewsConfigLoader({ fs: files, cwd, homeDirectory: home });
    const controller = new AbortController();
    const first = loader.load(controller.signal);
    const second = loader.load();
    const third = loader.load();
    try {
      await firstWave.promise;
      expect(readSpy).toHaveBeenCalledTimes(3);
      const reason = new Error('First caller cancelled');
      controller.abort(reason);
      await expect(first).rejects.toBe(reason);
    } finally {
      resume.resolve();
    }
    const [snapshot, sibling] = await Promise.all([second, third]);
    expect(snapshot.status).toBe('none');
    expect(sibling).toBe(snapshot);
    const candidates = reviewConfigCandidatePaths(cwd, home);
    expect(readSpy.mock.calls.map(([filePath]) => filePath).sort()).toEqual([...candidates].sort());

    // The next load scans again, even when it can reuse the unchanged parsed snapshot.
    await expect(loader.load()).resolves.toBe(snapshot);
    expect(readSpy).toHaveBeenCalledTimes(candidates.length * 2);
  });

  it('cancels the abandoned scan without replacing the last valid snapshot', async () => {
    const { cwd, files } = await mkWorkspace();
    const cfgPath = path.join(cwd, 'po-review.config.yaml');
    const loader = createReviewsConfigLoader({ fs: files, cwd });
    await fs.writeFile(cfgPath, reviewYaml('Baseline'));
    const baseline = await loader.load();

    await fs.writeFile(cfgPath, reviewYaml('Abandoned'));
    const paused = pauseNextRead(files, cfgPath);
    const controller = new AbortController();
    const abandoned = loader.load(controller.signal);
    try {
      const readSignal = await paused.captured;
      const reason = new Error('Last caller cancelled');
      controller.abort(reason);
      await expect(abandoned).rejects.toBe(reason);
      expect(readSignal?.aborted).toBe(true);

      await fs.writeFile(cfgPath, 'reviews: [broken\n');
      await expect(loader.load()).resolves.toMatchObject({
        status: 'stale-last-good',
        policyRevision: baseline.policyRevision,
      });
    } finally {
      paused.resume();
    }
    await expect(loader.load()).resolves.toMatchObject({
      status: 'stale-last-good',
      policyRevision: baseline.policyRevision,
    });
  });

  it('retries a superseded scan without returning or publishing its captured rules', async () => {
    const { cwd, files } = await mkWorkspace();
    const cfgPath = path.join(cwd, 'po-review.config.yaml');
    const loader = createReviewsConfigLoader({ fs: files, cwd });
    await fs.writeFile(cfgPath, reviewYaml('Superseded'));
    const paused = pauseNextRead(files, cfgPath);
    const superseded = loader.load();
    let latest;
    try {
      await paused.captured;
      loader.invalidate();
      await fs.writeFile(cfgPath, reviewYaml('Latest'));
      latest = await loader.load();
      expect(latest.rules['good-rule']?.before).toBe('Latest');
      await fs.writeFile(cfgPath, 'reviews: [broken\n');
    } finally {
      paused.resume();
    }
    // The old caller must retry the now-broken config and see only the latest valid rules.
    await expect(superseded).resolves.toMatchObject({
      status: 'stale-last-good',
      policyReadable: false,
      policyRevision: latest.policyRevision,
      rules: latest.rules,
    });
  });
  it('loads valid reviews even when plugins/rigs are broken and respects scope + filename precedence', async () => {
    const { home, cwd, files } = await mkWorkspace();
    await fs.mkdir(path.join(home, '.po-lint'), { recursive: true });
    await fs.mkdir(path.join(cwd, '.po-review'), { recursive: true });

    // Home po-lint config
    await fs.writeFile(
      path.join(home, '.po-lint/config.yaml'),
      `
reviews:
  home-rule:
    match: { subject: email.send }
    severity: warn
    before: Home prose
  disable-me:
    match: { subject: email.send }
    severity: error
    before: Should be turned off
`,
      'utf8',
    );

    // Workspace root po-lint config with deliberately broken plugins entry
    await fs.writeFile(
      path.join(cwd, 'po-lint.config.yaml'),
      `
plugins:
  - ./does-not-exist/broken-plugin.mjs
reviews:
  shared-rule:
    match: { subject: email.send, facts: { to: "*@external.com" } }
    severity: error
    escalateAfter: 2
    before: From po-lint
  disable-me: off
`,
      'utf8',
    );

    // Workspace root po-review overrides po-lint in same scope
    await fs.writeFile(
      path.join(cwd, 'po-review.config.yaml'),
      `
reviews:
  shared-rule:
    match: { subject: email.send, facts: { to: "*@external.com" } }
    severity: error
    escalateAfter: 3
    before: From po-review
`,
      'utf8',
    );

    // Workspace private overrides workspace root
    await fs.writeFile(
      path.join(cwd, '.po-review/config.yaml'),
      `
reviews:
  private-rule:
    match: { subject: comment.post }
    severity: human
    after: Human check rendered comment
`,
      'utf8',
    );

    const loader = createReviewsConfigLoader({ fs: files, cwd, homeDirectory: home });
    const snapshot = await loader.load();
    expect(snapshot.status).toBe('loaded');
    expect(snapshot.policyReadable).toBe(true);
    expect(snapshot.hasCodeLintKeys).toBe(true);
    expect(Object.keys(snapshot.rules).sort()).toEqual(['home-rule', 'private-rule', 'shared-rule']);
    expect(snapshot.disabledRuleIds).toEqual(['disable-me']);
    expect(snapshot.rules['shared-rule']?.before).toBe('From po-review');
    expect(snapshot.rules['shared-rule']?.escalateAfter).toBe(3);
  });

  it('transitions to stale-last-good on reload error and unavailable on initial parse error', async () => {
    const { home, cwd, files } = await mkWorkspace();
    const cfgPath = path.join(cwd, 'po-review.config.yaml');
    await fs.writeFile(
      cfgPath,
      `
reviews:
  bad-escalate:
    match: { subject: email.send }
    severity: warn
    escalateAfter: 2
    before: Invalid escalateAfter on warn
`,
      'utf8',
    );
    const loader = createReviewsConfigLoader({ fs: files, cwd, homeDirectory: home });
    const first = await loader.load();
    expect(first.status).toBe('unavailable');
    expect(first.policyReadable).toBe(false);

    // Fix config -> loaded
    await fs.writeFile(
      cfgPath,
      `
reviews:
  good-rule:
    match: { subject: email.send }
    severity: error
    escalateAfter: 2
    before: Check tone
`,
      'utf8',
    );
    const loaded = await loader.load();
    expect(loaded.status).toBe('loaded');
    expect(loaded.policyReadable).toBe(true);
    expect(loaded.rules['good-rule']?.escalateAfter).toBe(2);

    // Break YAML after load -> stale-last-good with policyReadable: false, preserving lastValidPolicyRevision
    await fs.writeFile(cfgPath, 'reviews: [broken\n', 'utf8');
    const stale = await loader.load();
    expect(stale.status).toBe('stale-last-good');
    expect(stale.policyReadable).toBe(false);
    expect(stale.policyRevision).toBe(loaded.policyRevision);
    expect(stale.rules['good-rule']).toBeDefined();

    // Repair with changed rule content, still without invalidate().
    await fs.writeFile(cfgPath, reviewYaml('Repaired'));
    const repaired = await loader.load();
    expect(repaired.status).toBe('loaded');
    expect(repaired.policyRevision).not.toBe(loaded.policyRevision);
    expect(repaired.rules['good-rule']?.before).toBe('Repaired');

    loader.invalidate();
    await fs.writeFile(cfgPath, 'reviews: [broken\n');
    await expect(loader.load()).resolves.toMatchObject({
      status: 'stale-last-good',
      policyReadable: false,
      policyRevision: repaired.policyRevision,
    });
  });
});

it('loads the five workspace visual checks as advisory story.review after rules', async () => {
  const { cwd, files } = await mkWorkspace();
  await fs.copyFile(
    path.resolve(import.meta.dirname, '../../../../../../po-lint.config.yaml'),
    path.join(cwd, 'po-lint.config.yaml'),
  );
  const snapshot = await createReviewsConfigLoader({ fs: files, cwd }).load();
  expect(snapshot.policyReadable).toBe(true);
  for (const id of [
    'layout-overlap-clipping',
    'contrast-legibility',
    'brand-token-consistency',
    'interaction-state-integrity',
    'responsive-viewport-fit',
  ]) {
    expect(snapshot.rules['story.' + id]).toEqual({
      match: { subject: 'story.review' },
      severity: 'warn',
      after: expect.any(String),
    });
  }
});
it('keeps opposing policies and errors local with a shared parser and identical paths', async () => {
  const { cwd, files } = await mkWorkspace();
  const other = createNodePlatform().env(cwd);
  const target = path.join(cwd, 'po-review.config.yaml');
  await fs.writeFile(target, reviewYaml('Confirm'));
  const override = path.join(cwd, 'override.yaml');
  await fs.writeFile(override, 'reviews: { good-rule: off }');
  const read = other.readTextFile.bind(other);
  vi.spyOn(other, 'readTextFile').mockImplementation(async (file, context) =>
    read(file === target ? override : file, context),
  );
  const engine = Effect.runSync(makeWorkspaceEngine);
  const first = createReviewsConfigLoader({ fs: files, cwd }, engine.prepareDocument);
  const second = createReviewsConfigLoader({ fs: other, cwd }, engine.prepareDocument);
  const [enabled, disabled] = await Promise.all([first.load(), second.load()]);
  expect(enabled.rules['good-rule']?.before).toBe('Confirm');
  expect(disabled.disabledRuleIds).toEqual(['good-rule']);
  await fs.writeFile(override, 'reviews: []');
  second.invalidate();
  expect((await second.load()).policyReadable).toBe(false);
  expect(await first.load()).toEqual(enabled);
});
it('shares immutable successful preparations only within one workspace fingerprint', () => {
  const { prepareDocument } = Effect.runSync(makeWorkspaceEngine);
  const first = prepareDocument('a', reviewYaml('A'));
  expect(prepareDocument('a', reviewYaml('A'))).toBe(first);
  expect(Object.isFrozen(first.rules[0]?.[1])).toBe(true);
  expect(() => prepareDocument('a', 'reviews: []')).toThrow();
  expect(prepareDocument('a', reviewYaml('B'))).not.toBe(first);
  expect(Effect.runSync(makeWorkspaceEngine).prepareDocument('a', reviewYaml('A'))).not.toBe(first);
});
