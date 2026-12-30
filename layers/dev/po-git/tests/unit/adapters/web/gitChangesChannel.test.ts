import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { PoDirectEventBus, PoHubChannelHost, PoHubSessionScope } from '@agimon-ai/po-core/hubChannel';
import { sanitizeTelemetryAttributes, type PoTelemetry } from '@agimon-ai/po-core/telemetry';
import { describe, expect, it, vi } from 'vitest';

import { PoGitExpectedError } from '../../../../src/dataTypes/gitErrors';
import {
  createGitChangesChannel,
  parseChangesCommand,
} from '../../../../src/extensions/(backend)/channel/_lib/git-changes.server';
import type { BranchDiff, BranchReview } from '../../../../src/services/branchDiff/type';
import type { GitAuthStore } from '../../../../src/services/gitAuth/type';
import type { GitSync } from '../../../../src/services/gitSync/type';
import { createGitTelemetry, type GitTelemetry } from '../../../../src/services/gitTelemetry';
import { GIT_SESSION_CHANGED_EVENT } from '../../../../src/services/worktreeEvents';
import type { GitChangesPayload } from '../../../../src/types/gitReview';
import { createTestGitHost } from '../../../support/gitSandbox';

const testHost = createTestGitHost();

const CONNECTION = { connectionId: 'c1' };

const SCOPE: PoHubSessionScope = {
  sessionId: 's1',
  cwd: '/tmp/po-git-not-a-repo',
  sessionContext: {
    sessionId: 's1',
    workspaceId: 'w1',
    workspaceRoot: '/workspace',
    checkoutRoot: '/tmp/po-git-not-a-repo',
    cwd: '/tmp/po-git-not-a-repo',
  },
};

function review(added: number): BranchReview {
  return {
    root: SCOPE.cwd,
    base: { ref: 'origin/main', from: 'abc' },
    changes: { branch: 'feat/x', base: 'origin/main', added, removed: 1, files: 1 },
    summary: { repository: true, files: [] },
  };
}

/** A direct event bus that delivers synchronously, like the hub's. */
function bus(): PoDirectEventBus {
  const listeners = new Map<string, ((payload: unknown) => void)[]>();
  return {
    publish: (type: string, sessionId: string, payload: unknown) =>
      listeners.get(`${type}:${sessionId}`)?.forEach((listener) => listener(payload)),
    subscribe: (type: string, sessionId: string, listener: (payload: unknown) => void) => {
      const key = `${type}:${sessionId}`;
      listeners.set(key, [...(listeners.get(key) ?? []), listener]);
      return () =>
        listeners.set(
          key,
          (listeners.get(key) ?? []).filter((entry) => entry !== listener),
        );
    },
    close: vi.fn(),
  } as unknown as PoDirectEventBus;
}

function harness(
  overrides: {
    diff?: BranchDiff;
    sync?: Partial<GitSync>;
    refreshDelayMs?: number;
    scopedCommands?: boolean;
    telemetry?: GitTelemetry;
  } = {},
) {
  const published: GitChangesPayload[] = [];
  const directEvents = bus();
  const host = {
    sessions: () => [SCOPE],
    directEvents,
    publish: (_sessionId: string, payload: unknown) => published.push(payload as GitChangesPayload),
    onNotice: vi.fn(),
  } as unknown as PoHubChannelHost;
  let added = 3;
  const diff: BranchDiff = overrides.diff ?? { review: vi.fn(async () => review(added)), fileDiff: vi.fn() };
  const auth: GitAuthStore = { read: vi.fn(async () => ({ method: 'none' as const })), view: vi.fn(), save: vi.fn() };
  const done = async () => ({ outcome: 'done' as const });
  const sync: GitSync = {
    pull: vi.fn(done),
    push: vi.fn(done),
    rebase: vi.fn(done),
    abortRebase: vi.fn(done),
    ...overrides.sync,
  };
  const requestSessionApi = vi.fn(async () => Response.json({ outcome: 'done' }));
  host.requestSessionApi = requestSessionApi;
  const channel = createGitChangesChannel({
    scopedCommands: overrides.scopedCommands,
    homeDir: '/tmp/po-git-no-home',
    host: testHost,
    diff,
    sync,
    auth,
    refreshDelayMs: overrides.refreshDelayMs ?? 0,
    ...(overrides.telemetry === undefined ? {} : { telemetry: overrides.telemetry }),
  });
  const source = channel.start(host);
  return {
    published,
    requestSessionApi,
    directEvents,
    diff,
    sync,
    auth,
    source,
    channel,
    setAdded: (value: number) => {
      added = value;
    },
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('git changes channel', () => {
  it('publishes the counts when a session joins, and again when the session reports a change', async () => {
    const test = harness();
    test.source.sessionAdded?.(SCOPE);
    await settle();
    expect(test.diff.review).not.toHaveBeenCalled();
    test.source.viewerChanged?.(SCOPE, true);
    await settle();
    await vi.waitFor(() => expect(test.published.at(-1)?.changes).toMatchObject({ added: 3, base: 'origin/main' }));

    test.setAdded(9);
    test.directEvents.publish(GIT_SESSION_CHANGED_EVENT, 's1', { version: 1 });
    await settle();
    await vi.waitFor(() => expect(test.published.at(-1)?.changes?.added).toBe(9));
  });

  it('coalesces a burst of changes into one rerun', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reviewSpy = vi.fn(async () => {
      await gate;
      return review(1);
    });
    const test = harness({ diff: { review: reviewSpy, fileDiff: vi.fn() } });
    test.source.sessionAdded?.(SCOPE);
    test.source.viewerChanged?.(SCOPE, true);
    await vi.waitFor(() => expect(reviewSpy).toHaveBeenCalledTimes(1));
    for (let index = 0; index < 5; index += 1)
      test.directEvents.publish(GIT_SESSION_CHANGED_EVENT, 's1', { version: 1 });
    release();
    await settle();
    await settle();
    await vi.waitFor(() => expect(reviewSpy).toHaveBeenCalledTimes(2));
  });

  it('waits for a quiet moment before recounting a burst of changes', async () => {
    const reviewSpy = vi.fn(async () => review(1));
    const test = harness({ diff: { review: reviewSpy, fileDiff: vi.fn() }, refreshDelayMs: 30 });
    test.source.sessionAdded?.(SCOPE);
    test.source.viewerChanged?.(SCOPE, true);
    await vi.waitFor(() => expect(reviewSpy).toHaveBeenCalledTimes(1));
    for (let index = 0; index < 5; index += 1)
      test.directEvents.publish(GIT_SESSION_CHANGED_EVENT, 's1', { version: 1 });
    await settle();
    expect(reviewSpy).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(reviewSpy).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(reviewSpy).toHaveBeenCalledTimes(2);
  });

  it('runs a sync command with the workspace auth, showing pending until it ends', async () => {
    const test = harness();
    test.source.sessionAdded?.(SCOPE);
    test.source.viewerChanged?.(SCOPE, true);
    await settle();
    test.channel.receive?.(SCOPE, { action: 'pull' }, CONNECTION);
    expect(test.published.at(-1)?.pending).toBe('pulling…');
    await settle();
    await vi.waitFor(() => expect(test.auth.read).toHaveBeenCalledWith('/workspace'));
    await vi.waitFor(() => expect(test.sync.pull).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(test.published.at(-1)?.pending).toBeUndefined());
  });

  it('asks for a confirmed lease force when a plain push is rejected, and runs one command at a time', async () => {
    const rejected = vi.fn(async () => {
      throw new PoGitExpectedError({
        code: 'push_needs_force',
        detail: 'The remote branch has commits yours replaced.',
        retryable: false,
        recovery: 'Confirm a force push.',
      });
    });
    const test = harness({ sync: { push: rejected } });
    test.source.sessionAdded?.(SCOPE);
    test.source.viewerChanged?.(SCOPE, true);
    await settle();
    test.channel.receive?.(SCOPE, { action: 'push' }, CONNECTION);
    test.channel.receive?.(SCOPE, { action: 'push' }, CONNECTION);
    await settle();
    await vi.waitFor(() => expect(rejected).toHaveBeenCalledTimes(1));
    expect(test.published.at(-1)).toMatchObject({ errorTarget: { action: 'push', forceRequired: true } });
    expect(test.published.at(-1)?.error).toBe('The remote branch has commits yours replaced. Confirm a force push.');
  });

  it.each([
    ['auth_failed', 'pull'],
    ['worktree_dirty', 'rebase'],
  ] as const)('tags a %s refusal so the bar can offer its recovery', async (code, action) => {
    const refused = vi.fn(async () => {
      throw new PoGitExpectedError({ code: code, detail: 'Refused.', retryable: false, recovery: 'Fix it.' });
    });
    const test = harness({ sync: { [action]: refused } });
    test.source.sessionAdded?.(SCOPE);
    test.source.viewerChanged?.(SCOPE, true);
    await settle();
    test.channel.receive?.(SCOPE, { action }, CONNECTION);
    await vi.waitFor(() => expect(refused).toHaveBeenCalledTimes(1));
    await settle();
    expect(test.published.at(-1)).toMatchObject({ errorTarget: { action, code } });
  });

  it('records each sync for Logsink with only its operation, outcome and code', async () => {
    const fake = {
      recordEvent: vi.fn(async (..._args: unknown[]) => undefined),
      recordError: vi.fn(async (..._args: unknown[]) => undefined),
      shutdown: vi.fn(async () => undefined),
    };
    const refused = vi.fn(async () => {
      throw new PoGitExpectedError({
        code: 'auth_failed',
        detail: 'https://user:ghp_secret@github.com/acme/repo.git',
        retryable: false,
        recovery: 'x',
      });
    });
    const test = harness({
      sync: { push: refused },
      telemetry: createGitTelemetry({}, fake as unknown as PoTelemetry),
    });
    test.source.sessionAdded?.(SCOPE);
    test.source.viewerChanged?.(SCOPE, true);
    await settle();
    test.channel.receive?.(SCOPE, { action: 'pull' }, CONNECTION);
    await vi.waitFor(() => expect(fake.recordEvent).toHaveBeenCalledOnce());
    test.channel.receive?.(SCOPE, { action: 'push' }, CONNECTION);
    await vi.waitFor(() => expect(fake.recordError).toHaveBeenCalledOnce());
    const [completed, completedAttributes] = fake.recordEvent.mock.calls[0]!;
    expect(completed).toBe('po.git.operation.completed');
    expect(sanitizeTelemetryAttributes(completedAttributes as Record<string, unknown>)).toMatchObject({
      'git.operation': 'pull',
      'git.outcome': 'completed',
    });
    const [failed, , failedAttributes] = fake.recordError.mock.calls[0]!;
    expect(failed).toBe('po.git.operation.failed');
    expect(sanitizeTelemetryAttributes(failedAttributes as Record<string, unknown>)).toEqual({
      'git.operation': 'push',
      'git.outcome': 'failed',
      'error.code': 'auth_failed',
    });
    expect(JSON.stringify([completedAttributes, failedAttributes])).not.toMatch(/ghp_secret|github\.com/u);
  });
  it('accepts only the four sync commands', () => {
    expect(parseChangesCommand({ action: 'push', force: true })).toEqual({ action: 'push', force: true });
    expect(parseChangesCommand({ action: 'push', force: 'yes' })).toEqual({ action: 'push' });
    expect(parseChangesCommand({ action: 'create', branch: 'x' })).toBeUndefined();
    expect(parseChangesCommand(null)).toBeUndefined();
  });
});

it('routes host sync to the admitted session API instead of using host-scoped auth or engine', async () => {
  const test = harness({ scopedCommands: true });
  test.source.sessionAdded?.(SCOPE);
  test.source.viewerChanged?.(SCOPE, true);
  test.channel.receive?.(SCOPE, { action: 'pull', sessionId: 'sibling', cwd: '/other-workspace' }, CONNECTION);
  await vi.waitFor(() => expect(test.requestSessionApi).toHaveBeenCalledTimes(1));
  expect(test.requestSessionApi).toHaveBeenCalledWith(SCOPE, {
    basePath: 'git',
    path: '/sync',
    signal: expect.any(AbortSignal),
    method: 'POST',
    body: JSON.stringify({ action: 'pull' }),
  });
  expect(test.auth.read).not.toHaveBeenCalled();
  expect(test.sync.pull).not.toHaveBeenCalled();
  test.source.close();
});

it('interrupts a pending recount and ignores its late result after a session id is reused', async () => {
  let resolve!: (value: BranchReview) => void;
  const previous = new Promise<BranchReview>((done) => {
    resolve = done;
  });
  const count = vi.fn<BranchDiff['review']>().mockReturnValueOnce(previous).mockResolvedValue(review(2));
  const test = harness({ diff: { review: count, fileDiff: vi.fn() } });
  test.source.sessionAdded?.(SCOPE);
  test.source.viewerChanged?.(SCOPE, true);
  await vi.waitFor(() => expect(count).toHaveBeenCalledOnce());
  const old = count.mock.calls[0]![1]!.signal!;
  test.directEvents.publish(GIT_SESSION_CHANGED_EVENT, SCOPE.sessionId, { version: 1 });
  test.source.sessionRemoved?.(SCOPE.sessionId);
  expect(old.aborted).toBe(true);
  test.source.sessionAdded?.(SCOPE);
  test.source.viewerChanged?.(SCOPE, true);
  await vi.waitFor(() => expect(test.published.at(-1)?.changes?.added).toBe(2));
  resolve(review(1));
  await settle();
  expect(test.published.at(-1)?.changes?.added).toBe(2);
  test.source.close();
  expect(count).toHaveBeenCalledTimes(2);
});

describe('shared worktree recounts', () => {
  it('shares one in-flight recount across ten sessions on the same canonical worktree', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'po-git-shared-'));
    const link = join(dir, 'link');
    const real = join(dir, 'real');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(real);
    symlinkSync(real, link);

    try {
      let release!: (value: BranchReview) => void;
      const pending = new Promise<BranchReview>((resolve) => {
        release = resolve;
      });
      const reviewSpy = vi.fn<BranchDiff['review']>(() => pending);
      const publishedBySession = new Map<string, GitChangesPayload[]>();
      const directEvents = bus();
      const host = {
        sessions: () => [],
        directEvents,
        publish: (sessionId: string, payload: unknown) => {
          const list = publishedBySession.get(sessionId) ?? [];
          list.push(payload as GitChangesPayload);
          publishedBySession.set(sessionId, list);
        },
        onNotice: vi.fn(),
      } as unknown as PoHubChannelHost;
      const channel = createGitChangesChannel({
        homeDir: '/tmp/po-git-no-home',
        host: testHost,
        diff: { review: reviewSpy, fileDiff: vi.fn() },
        refreshDelayMs: 0,
      });
      const source = channel.start(host);

      const scopes: PoHubSessionScope[] = Array.from({ length: 10 }, (_, index) => {
        const cwd = index % 2 === 0 ? real : link;
        return {
          sessionId: `s${index}`,
          cwd,
          sessionContext: {
            sessionId: `s${index}`,
            workspaceId: 'w1',
            workspaceRoot: real,
            checkoutRoot: cwd,
            cwd,
          },
        };
      });

      for (const scope of scopes) source.sessionAdded?.(scope);
      for (const scope of scopes) source.viewerChanged?.(scope, true);
      await vi.waitFor(() => expect(reviewSpy).toHaveBeenCalledTimes(1));

      release(review(42));
      await vi.waitFor(() => {
        for (const scope of scopes) {
          expect(publishedBySession.get(scope.sessionId)?.at(-1)?.changes?.added).toBe(42);
        }
      });
      expect(reviewSpy).toHaveBeenCalledTimes(1);

      source.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps an in-flight recount alive until the last waiter leaves, then aborts it', async () => {
    const signals: AbortSignal[] = [];
    let release!: (value: BranchReview) => void;
    const pending = new Promise<BranchReview>((resolve) => {
      release = resolve;
    });
    const reviewSpy = vi.fn<BranchDiff['review']>((_, options) => {
      if (options?.signal) signals.push(options.signal);
      return pending;
    });
    const test = harness({ diff: { review: reviewSpy, fileDiff: vi.fn() } });
    const s2: PoHubSessionScope = { ...SCOPE, sessionId: 's2' };

    test.source.sessionAdded?.(SCOPE);
    test.source.viewerChanged?.(SCOPE, true);
    test.source.sessionAdded?.(s2);
    test.source.viewerChanged?.(s2, true);
    await vi.waitFor(() => expect(reviewSpy).toHaveBeenCalledTimes(1));

    test.source.sessionRemoved?.(SCOPE.sessionId);
    expect(signals[0]!.aborted).toBe(false);

    test.source.sessionRemoved?.(s2.sessionId);
    expect(signals[0]!.aborted).toBe(true);

    release(review(10));
    await settle();
    expect(test.published).toHaveLength(0);
    test.source.close();
  });

  it('coalesces simultaneous change bursts across sessions sharing a checkout', async () => {
    let count = 1;
    let releaseInitial!: () => void;
    const initialGate = new Promise<void>((resolve) => {
      releaseInitial = resolve;
    });
    const reviewSpy = vi.fn<BranchDiff['review']>(async () => {
      if (count === 1) await initialGate;
      else await new Promise((resolve) => setTimeout(resolve, 20));
      return review(count);
    });
    const test = harness({ diff: { review: reviewSpy, fileDiff: vi.fn() }, refreshDelayMs: 25 });
    const s2: PoHubSessionScope = { ...SCOPE, sessionId: 's2' };

    test.source.sessionAdded?.(SCOPE);
    test.source.viewerChanged?.(SCOPE, true);
    test.source.sessionAdded?.(s2);
    test.source.viewerChanged?.(s2, true);
    await vi.waitFor(() => expect(reviewSpy).toHaveBeenCalledTimes(1));
    releaseInitial();
    await vi.waitFor(() => expect(test.published.at(-1)?.changes?.added).toBe(1));

    count = 7;
    test.directEvents.publish(GIT_SESSION_CHANGED_EVENT, SCOPE.sessionId, { version: 1 });
    test.directEvents.publish(GIT_SESSION_CHANGED_EVENT, s2.sessionId, { version: 1 });

    await vi.waitFor(() => expect(reviewSpy).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(reviewSpy).toHaveBeenCalledTimes(2);
    test.source.close();
  });

  it('isolates distinct workspace roots and refreshes external changes on reopen', async () => {
    let added = 3;
    const reviewSpy = vi.fn<BranchDiff['review']>(async () => review(added));
    const test = harness({ diff: { review: reviewSpy, fileDiff: vi.fn() } });
    const otherWorkspace: PoHubSessionScope = {
      ...SCOPE,
      sessionId: 's2',
      sessionContext: { ...SCOPE.sessionContext!, sessionId: 's2', workspaceId: 'w2', workspaceRoot: '/other' },
    };

    test.source.sessionAdded?.(SCOPE);
    test.source.viewerChanged?.(SCOPE, true);
    test.source.sessionAdded?.(otherWorkspace);
    test.source.viewerChanged?.(otherWorkspace, true);
    await vi.waitFor(() => expect(reviewSpy).toHaveBeenCalledTimes(2));

    added = 15;
    test.source.sessionRemoved?.(SCOPE.sessionId);
    test.source.sessionAdded?.(SCOPE);
    test.source.viewerChanged?.(SCOPE, true);
    await vi.waitFor(() => expect(test.published.at(-1)?.changes?.added).toBe(15));
    expect(reviewSpy).toHaveBeenCalledTimes(3);
    test.source.close();
  });

  it('isolates distinct recorded base refs on the same worktree', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'po-git-bases-'));
    const repo = join(dir, 'repo');
    const home = join(dir, 'home');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(repo);
    mkdirSync(home);

    try {
      const { mkdirSync: mk } = await import('node:fs');
      const { dirname } = await import('node:path');
      const { createWorktreeRegistry } = await import('../../../../src/services/worktreeRegistry');
      const { registryFile } = await import('../../../../src/services/paths');
      const { WORKTREE_RECORD_VERSION } = await import('../../../../src/types/worktreeRegistry');
      const file = await registryFile(repo, home, {}, testHost);
      mk(dirname(file), { recursive: true });
      const registry = createWorktreeRegistry(file, { host: testHost });
      await registry.replace([
        {
          version: WORKTREE_RECORD_VERSION,
          id: 'w1',
          sessionId: 's1',
          parentSessionId: 'p1',
          repositoryRoot: repo,
          path: repo,
          branch: 'feat/a',
          baseRef: 'origin/main',
          status: 'running',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
        {
          version: WORKTREE_RECORD_VERSION,
          id: 'w2',
          sessionId: 's2',
          parentSessionId: 'p1',
          repositoryRoot: repo,
          path: repo,
          branch: 'feat/b',
          baseRef: 'origin/release',
          status: 'running',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ]);
      const seenBases: (string | undefined)[] = [];
      const reviewSpy = vi.fn<BranchDiff['review']>(async (_cwd, options) => {
        seenBases.push(options?.recordedBaseRef);
        return review(options?.recordedBaseRef === 'origin/main' ? 1 : 2);
      });
      const directEvents = bus();
      const host = {
        sessions: () => [],
        directEvents,
        publish: vi.fn(),
        onNotice: vi.fn(),
      } as unknown as PoHubChannelHost;
      const channel = createGitChangesChannel({
        homeDir: home,
        host: testHost,
        environment: {},
        diff: { review: reviewSpy, fileDiff: vi.fn() },
        refreshDelayMs: 0,
      });
      const source = channel.start(host);

      const makeScope = (sessionId: string): PoHubSessionScope => ({
        sessionId,
        cwd: repo,
        sessionContext: { sessionId, workspaceId: 'w1', workspaceRoot: repo, checkoutRoot: repo, cwd: repo },
      });
      source.sessionAdded?.(makeScope('s1'));
      source.viewerChanged?.(makeScope('s1'), true);
      source.sessionAdded?.(makeScope('s2'));
      source.viewerChanged?.(makeScope('s2'), true);
      await vi.waitFor(() => expect(reviewSpy).toHaveBeenCalledTimes(2));
      expect(seenBases.toSorted((left, right) => (left ?? '').localeCompare(right ?? ''))).toEqual([
        'origin/main',
        'origin/release',
      ]);
      source.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
