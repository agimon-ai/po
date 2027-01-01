import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createPoConfigService, createReviewConfigService, parsePoConfig } from '@agimon-ai/po-config';
import type {
  PoHeadlessExecutionContext,
  PoHeadlessEventName,
  PoHeadlessHook,
  PoHeadlessHookEvent,
} from '@agimon-ai/po-core/headless';
import { computeReviewDigest } from '@agimon-ai/po-core/review';
import type {
  PoReviewFreshnessService,
  ReviewResult,
  PoReviewActivityService,
  ReviewerRegistration,
  ReviewRoundTicket,
} from '@agimon-ai/po-core/review';
import { hashLine } from '@agimon-ai/po-hashline';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import type { DelegationRequest, DelegationResult } from '@agimon-ai/po-session/delegation';
import { Effect, Exit, Logger, References } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createLintNamespace } from '../../src/services/lintNamespace';
import type { ReviewAgentBinding } from '../../src/services/reviewAgent/type';
import { createReviewLimiter } from '../../src/services/reviewLimiter';
import { createReviewState } from '../../src/services/reviewState';
import { createSessionReview } from '../../src/services/sessionReview';
import { createSessionReview as createEdgeReview } from '../../src/services/sessionReview/index.edge';
import type { SessionReviewOptions, SessionReviewRuntime } from '../../src/services/sessionReview/type';
import type { CodeReviewView } from '../../src/types/webCodeReview';
import { testModuleLoader, testPath } from '../testPath';

let root: string;
let home: string;
const runtimes: SessionReviewRuntime[] = [];
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-vibe-runtime-')));
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'po-vibe-home-'));
  fs.writeFileSync(
    path.join(root, 'po-lint.config.yaml'),
    `root: true
plugins: [core]
rules:
  prefer-strict-types: error
patterns:
  local:
    description: Keep side effects explicit.
    includes: ["**/*.ts"]
boundaries:
  - name: A
    pattern: "a*.ts"
  - name: B
    pattern: "b*.ts"
`,
  );
  fs.writeFileSync(path.join(root, 'a.ts'), 'export const a = 1;');
  fs.writeFileSync(path.join(root, 'b.ts'), 'export const b = 1;');
});
afterEach(() => {
  for (const runtime of runtimes.splice(0)) runtime.dispose();
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
});
function createTestReviewActivity(escalateAfter = 3) {
  const rounds = new Map<string, number>();
  const pending = new Map<string, { reviewerId: string; fingerprints: readonly string[] }>();
  const escalated = new Set<string>();
  const escalations: { id: string; reviewerId: string; fingerprints: string[]; rounds: number[] }[] = [];
  let seq = 0;
  const service: PoReviewActivityService = {
    register: vi.fn((_reviewer: ReviewerRegistration) => ({ dispose: vi.fn() })),
    beginRound: vi.fn(async (reviewerId: string, fingerprints: readonly string[]): Promise<ReviewRoundTicket> => {
      const present = new Set(fingerprints);
      for (const fp of rounds.keys()) {
        if (!present.has(fp)) rounds.delete(fp);
      }
      const candidates = [...present].filter((fp) => !escalated.has(fp));
      const escalate = candidates.filter((fp) => (rounds.get(fp) ?? 0) >= escalateAfter);
      if (escalate.length > 0) {
        for (const fp of escalate) escalated.add(fp);
        escalations.push({
          id: `${reviewerId}-${++seq}`,
          reviewerId,
          fingerprints: escalate,
          rounds: Array.from({ length: escalateAfter }, (_, i) => i + 1),
        });
      }
      const deliver = candidates.filter((fp) => !escalate.includes(fp));
      if (deliver.length === 0) return { deliver: [], escalate, capped: false };
      const roundId = `${reviewerId}/${++seq}`;
      pending.set(roundId, { reviewerId, fingerprints: deliver });
      return { roundId, deliver, escalate, capped: false };
    }),
    delivered: vi.fn(async (roundId: string) => {
      const item = pending.get(roundId);
      if (!item) return;
      pending.delete(roundId);
      for (const fp of item.fingerprints) rounds.set(fp, (rounds.get(fp) ?? 0) + 1);
    }),
    released: vi.fn(async (roundId: string) => {
      pending.delete(roundId);
    }),
    openEscalation: vi.fn(async () => `esc-${++seq}`),
    resolve: vi.fn(async () => {}),
    view: vi.fn(async () => ({
      sessionId: 'session',
      reviewers: [],
      escalations: [],
      accepted: [],
      totals: { handled: 0, suggestions: 0, needsYou: escalations.length },
      updatedAt: Date.now(),
    })),
  };
  return { service, escalations, rounds };
}

async function fixture(overrides: Partial<SessionReviewOptions> = {}, cwd = root) {
  const entries: { type: string; customType: string; data: unknown }[] = [];
  const activity = createTestReviewActivity();
  const complete = vi.fn(async (_prompt: string) => '{"violations":[]}');
  const listeners = new Set<(event: DelegationResult) => void>();
  const request = vi.fn(async (input: DelegationRequest) => {
    const output = await complete(input.prompt);
    for (const listener of listeners)
      listener({ requestId: input.requestId, runId: 'run', status: 'completed', output, model: input.model });
  });
  let reviewAgent: ReviewAgentBinding | undefined = {
    scope: {
      on: (_name: string, listener: (event: DelegationResult) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    service: { sessionId: 'session', generation: 'g', request, cancel: vi.fn() },
  } as unknown as ReviewAgentBinding;
  const admitMessage = vi.fn(async (_message: unknown, _delivery?: string, _requestId?: string) => {});
  const views: CodeReviewView[] = [];
  const appendCustomEntry = vi.fn(async (customType: string, data: unknown) => {
    entries.push({ type: 'custom', customType, data });
  });
  const execution = {
    sessionId: 'session',
    cwd,
    repoRoot: root,
    environment: {},
    session: { entries: async () => entries, appendCustomEntry, admitMessage },
  } as unknown as PoHeadlessExecutionContext;
  const options = {
    path: testPath,
    moduleLoader: testModuleLoader,
    fs: createNodePlatform().env(root),
    execution,
    homeDirectory: home,
    workspace: createReviewState(),
    global: createReviewLimiter(),
    signal: new AbortController().signal,
    reviewActivity: () => activity.service,
    reviewAgent: () => reviewAgent,
    publish: (view: CodeReviewView) => views.push(view),
    ...overrides,
  };
  const runtime = await createSessionReview(options);
  runtimes.push(runtime);
  const hook = async <E extends PoHeadlessEventName>(event: E, payload: PoHeadlessHookEvent<E>) => {
    if (event === 'session_start') return runtime.restore();
    const selected = runtime.hooks.find((item) => item.event === event) as PoHeadlessHook<E>;
    const handle = selected.handle as (value: PoHeadlessHookEvent<E>, context: PoHeadlessExecutionContext) => unknown;
    const result = await handle(payload, execution);
    // The settled hook only starts the review; wait for the background work it holds the session with.
    if (event === 'agent_settled') await vi.waitFor(() => expect(runtime.listActiveWork()).toEqual([]));
    return result;
  };
  const afterTool = (toolName: string, args: Record<string, unknown>, content: { type: 'text'; text: string }[] = []) =>
    hook('operation_after', {
      operation: { kind: 'tool', name: toolName },
      callId: 'call',
      args: [args],
      outcome: 'executed',
      result: { content },
    });
  const dropReviewAgent = () => {
    reviewAgent = undefined;
  };
  return {
    runtime,
    options,
    hook,
    afterTool,
    complete,
    request,
    admitMessage,
    views,
    appendCustomEntry,
    entries,
    dropReviewAgent,
  };
}

describe('native session review', () => {
  it('reuses exact code reviews and keeps per-rule budgets across edits without approval', async () => {
    const cache = new Map<string, ReviewResult>();
    const binding = {
      version: 1 as const,
      owner: 'po-lint',
      purpose: 'code',
      targetHash: 'target',
      contentHash: 'content',
      reviewDigest: 'review',
      policyRevision: 'config',
    };
    const service: PoReviewFreshnessService = {
      async prepare(input) {
        const token = computeReviewDigest({ ...input });
        const result = cache.get(token);
        return result ? { state: 'hit', result } : { state: 'reserved', token, binding };
      },
      async commit(token, result) {
        const attemptsUsed = cache.size + 1;
        const reviewed: ReviewResult = {
          ...result,
          freshness: {
            binding,
            lineageId: 'code',
            lineageMatch: 'target',
            source: 'evaluated',
            budgets: [
              {
                ruleId: 'prefer-strict-types',
                attemptsUsed,
                attemptsRemaining: 3 - attemptsUsed,
                escalationDue: attemptsUsed === 3,
                duplicate: false,
              },
            ],
          },
        };
        cache.set(token, reviewed);
        return reviewed;
      },
      release: vi.fn(),
      inspect: vi.fn(),
    };
    const prepare = vi.spyOn(service, 'prepare');
    const commit = vi.spyOn(service, 'commit');
    const { runtime, complete, options } = await fixture({ reviewFreshness: () => service });
    complete.mockResolvedValue(
      JSON.stringify({
        violations: [{ file: 'a.ts', ruleId: 'prefer-strict-types', severity: 'error', message: 'Use a type' }],
      }),
    );
    const check = () => runtime.check({ files: ['a.ts'] }, options.signal);
    for (const attemptsRemaining of [2, 1, 0]) {
      fs.appendFileSync(path.join(root, 'a.ts'), ' ');
      const result = await check();
      expect(result.violations[0], result.degradedReason).toMatchObject({
        attemptsRemaining,
        escalationDue: attemptsRemaining === 0,
      });
      expect((await check()).violations).toEqual(result.violations);
    }
    expect(prepare).toHaveBeenCalledTimes(6);
    expect(prepare.mock.calls[0][0].request.freshness).toMatchObject({
      targetKey: 'a.ts',
      humanApproval: 'none',
      reuse: 'review',
    });
    for (const [input] of prepare.mock.calls) {
      expect(input.rules).toContainEqual(expect.objectContaining({ id: 'prefer-strict-types', escalateAfter: 3 }));
      expect(input.request.freshness.targetKey).toBe('a.ts');
      expect(input.policyRevision).toBe(prepare.mock.calls[0][0].policyRevision);
    }
    expect(commit).toHaveBeenCalledTimes(3);
    expect(complete).toHaveBeenCalledTimes(3);
  });

  it('reports only bounded startup timings and survives a failed diagnostic logger', async () => {
    const records: unknown[] = [];
    const logger = Logger.make(({ message, fiber, logLevel }) => {
      if (String(message) !== 'po_lint.restore') return;
      records.push([logLevel, fiber.getRef(References.CurrentLogAnnotations)]);
      throw new Error('diagnostics unavailable');
    });
    const { hook, runtime } = await fixture({
      invocation: {
        runExit: (program, options) =>
          Effect.runPromiseExit(
            program.pipe(
              Effect.provideService(Logger.CurrentLoggers, new Set([logger])),
              Effect.provideService(References.MinimumLogLevel, 'Debug'),
            ),
            options,
          ),
      },
    });
    await runtime.observeChanges(['a.ts']);
    await hook('turn_end', {});
    await hook('session_start', {});
    expect(runtime.status().files).toHaveLength(1);
    expect(records).toEqual([
      [
        'Debug',
        {
          session_id: 'session',
          load_saved_ms: expect.any(Number),
          validate_files_ms: expect.any(Number),
          recompute_ms: expect.any(Number),
          persist_ms: expect.any(Number),
        },
      ],
    ]);
  });

  it('fans out strict reviewers under a shared permit and retries only incomplete coverage', async () => {
    let models = ['z/b', 'a/a'];
    const feature = { enabled: true, enabledOrigin: 'host', modelsOrigin: 'host' } as const;
    const global = createReviewLimiter();
    const release = global.register('test', 1);
    const built = await fixture({
      global,
      reviewConfig: {
        resolve: async () => ({ identity: 'policy', candidates: [] }),
        resolveFeature: () => ({ ...feature, models }),
      },
    });
    const answer = JSON.stringify({
      violations: [{ file: 'a.ts', ruleId: 'prefer-strict-types', severity: 'error', message: 'Use a type' }],
    });
    built.complete
      .mockImplementationOnce(async () => {
        await vi.waitFor(() => expect(global.status()).toMatchObject({ active: 1, queued: 1 }));
        return answer;
      })
      .mockResolvedValueOnce('malformed')
      .mockResolvedValue(answer);
    const { runtime, options, request } = built;
    await runtime.observeChanges(['a.ts']);
    const [partial] = await runtime.reviewPending(options.signal);
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[0][0].prompt).toEqual(request.mock.calls[1][0].prompt);
    for (const [call] of request.mock.calls)
      expect(call).toMatchObject({ strictModel: true, context: 'fresh', internal: true });
    const [success, failure] = request.mock.calls.map(([call]) => call.model!);
    expect(partial.degradedReason).toContain(failure);
    expect(partial.violations[0].reviewers).toEqual([success]);
    expect((await runtime.view()).failed).toBe(1);
    const [retry] = await runtime.reviewPending(options.signal);
    expect(request.mock.calls.map(([call]) => call.model)).toEqual([success, failure, failure]);
    expect(retry.degraded).toBeUndefined();
    expect(retry.violations).toHaveLength(1);
    expect((await runtime.view()).findings[0].reviewers).toEqual(['a/a', 'z/b']);
    const explicit = await runtime.check({ files: ['a.ts'] }, options.signal);
    expect(explicit.violations[0].reviewers).toEqual(['a/a', 'z/b']);
    expect(request).toHaveBeenCalledTimes(3);
    await built.hook('turn_end', {});
    await built.hook('session_start', {});
    expect((await runtime.view()).findings[0].reviewers).toEqual(['a/a', 'z/b']);
    models = ['a/a', 'z/b'];
    await runtime.reviewPending(options.signal);
    expect(request).toHaveBeenCalledTimes(3);
    models = ['a/c'];
    await runtime.reviewPending(options.signal);
    expect(request).toHaveBeenCalledTimes(4);
    expect(request.mock.calls[3][0].model).toBe('a/c');
    release();
  });

  it('expands tier names in review.features.code.models and falls through the tier chain', async () => {
    const resolve = vi.fn(async () => ({
      choices: [
        { model: 'p/first', source: { kind: 'tier' as const, tier: 'fast' as const } },
        { model: 'p/second', source: { kind: 'tier' as const, tier: 'fast' as const } },
      ],
      skipped: [],
    }));
    const report = vi.fn();
    const built = await fixture({
      reviewConfig: {
        resolve: async () => ({ identity: 'policy', candidates: [] }),
        resolveFeature: () => ({
          enabled: true,
          models: ['fast'],
          trigger: 'artifact',
          fallbackModels: [],
          enabledOrigin: 'host',
          modelsOrigin: 'host',
          triggerOrigin: 'default',
          fallbackModelsOrigin: 'default',
        }),
      },
      modelTiers: () => ({ resolve, report, health: () => ({ now: 0, entries: [] }) }) as never,
    });
    const answer = JSON.stringify({
      violations: [{ file: 'a.ts', ruleId: 'prefer-strict-types', severity: 'error', message: 'Use a type' }],
    });
    built.complete.mockRejectedValueOnce(new Error('429 rate limit')).mockResolvedValueOnce(answer);
    const { runtime, options, request } = built;
    await runtime.observeChanges(['a.ts']);
    const [result] = await runtime.reviewPending(options.signal);
    expect(resolve).toHaveBeenCalledWith(
      expect.objectContaining({ consumer: 'po-review', tier: 'fast', session: 'never' }),
    );
    expect(request.mock.calls.map(([call]) => call.model)).toEqual(['p/first', 'p/second']);
    expect(report).toHaveBeenCalledWith('p/first', { error: '429 rate limit' });
    expect(report).toHaveBeenCalledWith('p/second', { ok: true });
    expect(result.degraded).toBeUndefined();
    expect(result.violations).toHaveLength(1);
  });
  it('cancels active review on Plan entry and suppresses automatic and explicit reviewers until exit', async () => {
    let changed!: () => void;
    const { runtime, options, request, hook, admitMessage } = await fixture({
      subscribeSelection(listener) {
        changed = listener;
        return vi.fn();
      },
    });
    const mode: string[] = [];
    Object.assign(options.execution, { selection: { state: { mode } } });
    await runtime.observeChanges(['a.ts']);
    request.mockResolvedValueOnce(undefined);
    const settling = hook('agent_settled', {});
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
    mode.push('plan', 'plan:debug');
    changed();
    await settling;
    await vi.waitFor(() => expect(options.reviewAgent()?.service.cancel).toHaveBeenCalledOnce());
    await runtime.observeChanges(['b.ts']);
    await hook('agent_settled', {});
    expect(runtime.status().reviewer).toBe('disabled');
    expect(runtime.status().files).toHaveLength(1);
    expect(await runtime.reviewPending(options.signal)).toEqual([]);
    expect((await runtime.check({ files: ['b.ts'] }, options.signal)).summary).toContain('disabled');
    expect(request).toHaveBeenCalledOnce();
    expect(admitMessage).not.toHaveBeenCalled();
    mode.length = 0;
    changed();
    await hook('agent_settled', {});
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('keeps disabled work out of the queue, explicit checks, restored drains and automatic delivery', async () => {
    let enabled = true;
    const { runtime, options, request, hook, admitMessage } = await fixture({
      reviewConfig: {
        resolve: async () => ({ identity: 'policy', candidates: [] }),
        resolveFeature: () => ({ enabled, models: [], enabledOrigin: 'host', modelsOrigin: 'default' }),
      },
    });
    await runtime.observeChanges(['a.ts']);
    await hook('turn_end', {});
    enabled = false;
    await hook('session_start', {});
    await runtime.observeChanges(['b.ts']);
    expect(runtime.status().files).toHaveLength(1);
    await hook('agent_settled', {});
    expect(await runtime.reviewPending(options.signal)).toEqual([]);
    expect((await runtime.check({ files: ['b.ts'] }, options.signal)).summary).toContain('disabled');
    expect(await runtime.view()).toMatchObject({ reviewer: 'disabled', reviewed: 0 });
    expect(request).not.toHaveBeenCalled();
    expect(admitMessage).not.toHaveBeenCalled();
  });

  it.each(['read', 'write', 'edit'])('handles files.%s without replacing its result', async (name) => {
    const config = path.join(root, 'po-lint.config.yaml');
    fs.writeFileSync(config, fs.readFileSync(config, 'utf8').replace('prefer-strict-types', 'file-naming-convention'));
    fs.writeFileSync(path.join(root, 'bad-name.ts'), 'export const a = 1;');
    const { hook, runtime } = await fixture();
    const result = await hook('operation_after', {
      operation: { kind: 'codemode', name: `files.${name}` },
      callId: name,
      args: [{ path: './bad-name.ts' }],
      outcome: 'executed',
      result: { content: [] },
    });
    expect(runtime.status().files).toHaveLength(name === 'read' ? 0 : 1);
    const expected = name === 'read' ? 'Keep side effects explicit.' : 'file-naming-convention';
    expect(result).toEqual({ notes: [expect.stringContaining(expected)] });
  });

  it.each(['writeFile', 'appendFile', 'copyFile', 'rename'])(
    'queues canonical fs.%s destination without replacing its value',
    async (name) => {
      const { hook, runtime } = await fixture();
      const value = { unchanged: true };
      const result = await hook('operation_after', {
        operation: { kind: 'codemode', name: `fs.${name}` },
        callId: 'fs-call',
        args: ['copyFile', 'rename'].includes(name) ? ['b.ts', './a.ts'] : ['./a.ts', 'text'],
        outcome: 'executed',
        result: value,
      });
      expect(runtime.status().files.map((file) => file.path)).toEqual([path.join(root, 'a.ts')]);
      expect(JSON.stringify(result)).toContain('Keep side effects explicit.');
      expect(result).not.toHaveProperty('result');
      await hook('operation_after', {
        operation: { kind: 'codemode', name: `fs.${name}` },
        callId: 'failed',
        args: ['b.ts', 'b.ts'],
        outcome: 'failed',
      });
      expect(runtime.status().files).toHaveLength(1);
    },
  );

  it('logs failed cockpit views privately and only notifies the client of incomplete reviews', async () => {
    const warnings: string[] = [];
    const logger = Logger.make(({ message }) => {
      warnings.push(String(message));
    });
    const flush = async () => {
      throw new Error('scan failed');
    };
    const built = await fixture({
      invocation: {
        runExit: (program, options) =>
          Effect.runPromiseExit(Effect.provideService(program, Logger.CurrentLoggers, new Set([logger])), options),
      },
      publish: () => {
        throw new Error('view failed');
      },
      fileChanges: () => ({ sessionId: 'session', flush, subscribe: () => () => {} }),
    });
    const notify = withClient(built).mockRejectedValue(new TypeError('private transport details'));
    built.runtime.publishView();
    await built.hook('agent_settled', {});
    await vi.waitFor(() =>
      expect(warnings).toEqual(
        expect.arrayContaining([
          'Lint cockpit view failed (Error).',
          'Lint incomplete notification failed (TypeError).',
        ]),
      ),
    );
    expect(notify).toHaveBeenCalledOnce();
  });

  it('drains the existing scan before settling, deduplicates aliases and survives missing paths', async () => {
    let runtime: SessionReviewRuntime;
    const flush = vi.fn(async () => {
      await runtime.observeChanges(['missing.ts', 'a.ts', './a.ts', path.join(home, 'outside.ts'), 'b.ts']);
    });
    const built = await fixture({ fileChanges: () => ({ sessionId: 'session', flush, subscribe: () => () => {} }) });
    runtime = built.runtime;
    await built.hook('agent_settled', {});
    expect(flush).toHaveBeenCalledOnce();
    expect(
      runtime
        .status()
        .files.map((file) => file.path)
        .sort(),
    ).toEqual([path.join(root, 'a.ts'), path.join(root, 'b.ts')]);
    expect(runtime.status().files.every((file) => file.status === 'reviewed')).toBe(true);
  });

  it('releases limiter registrations if session attachment or checkpoint restore fails', async () => {
    const { options, runtime } = await fixture();
    runtime.dispose();
    const register = options.global.register.bind(options.global);
    vi.spyOn(options.global, 'register').mockImplementation((owner) => register(owner, 1));
    const attach = vi.spyOn(options.workspace, 'attach');
    attach.mockImplementationOnce(() => {
      throw new Error('attachment failed');
    });
    await expect(createSessionReview(options)).rejects.toThrow('attachment failed');
    expect(options.workspace.local.status().limit).toBeNull();
    const saved = path.join(home, '.po', 'agent', 'po-lint', 'sessions', 'session.json');
    fs.mkdirSync(path.dirname(saved), { recursive: true });
    fs.writeFileSync(saved, '{"version":42}');
    await expect(
      createSessionReview({
        ...options,
        execution: { ...options.execution, session: { ...options.execution.session, started: true } },
      }),
    ).rejects.toThrow('checkpoint is invalid');
    expect(options.workspace.local.status().limit).toBeNull();
    expect(options.global.status().limit).toBeNull();
    runtimes.push(await createSessionReview(options));
  });

  it('cancels explicit and eager reviews on navigation without accepting old findings', async () => {
    const { runtime, options, complete, hook } = await fixture();
    let release!: (value: string) => void;
    const gate = new Promise<string>((resolve) => {
      release = resolve;
    });
    complete.mockImplementation(() => gate);
    await runtime.observeChanges(['a.ts', 'b.ts']);
    const pending = runtime.check({ files: ['b.ts'] }, options.signal).catch((error: unknown) => error);
    await vi.waitFor(() => expect(complete).toHaveBeenCalledTimes(2));
    await hook('session_tree', { status: 'started' });
    expect(options.workspace.local.status()).toMatchObject({ active: 0, queued: 0 });
    expect(options.global.status()).toMatchObject({ active: 0, queued: 0 });
    await hook('session_tree', { status: 'completed' });
    release('{"violations":[]}');
    expect(await pending).toBeInstanceOf(Error);
    expect(runtime.status().files).toEqual([]);
    const operationAfter = runtime.hooks.find((item) => item.name === 'lint-track-file-operations');
    expect(operationAfter?.after).toEqual(['observe-edit-presence']);
  });

  it('joins an invalidated explicit check and releases both permit queues on reload', async () => {
    const { runtime, options, complete } = await fixture();
    const release = options.global.register('strict-session', 1);
    let finish!: () => void;
    const gate = new Promise<string>((resolve) => {
      finish = () => resolve('{"violations":[]}');
    });
    complete.mockImplementation(() => gate);
    const pending = runtime.check({ files: ['a.ts', 'b.ts'] }, options.signal).catch((error: unknown) => error);
    await vi.waitFor(() => expect(options.global.status()).toMatchObject({ active: 1, queued: 1 }));
    expect(complete).toHaveBeenCalledTimes(1);
    await runtime.reload(options.signal);
    expect(options.workspace.local.status()).toMatchObject({ active: 0, queued: 0 });
    expect(options.global.status()).toMatchObject({ active: 0, queued: 0 });
    finish();
    release();
    expect(await pending).toBeInstanceOf(Error);
    expect(runtime.status().files).toEqual([]);
  });

  it('holds the session while a settled review runs, reruns once for a later settle, and joins it on shutdown', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holdChanged = vi.fn();
    const { runtime, afterTool, complete, appendCustomEntry, options } = await fixture({ holdChanged });
    complete.mockImplementation(async () => {
      await gate;
      return '{"violations":[]}';
    });
    await afterTool('edit', { path: 'a.ts' });
    const raw = (event: PoHeadlessEventName) =>
      (runtime.hooks.find((item) => item.event === event)!.handle as (value: unknown) => unknown)({});
    expect(raw('agent_settled')).toBeUndefined();
    // Published before the hook returned, so no idle check can see the session finished in between.
    expect(runtime.listActiveWork()).toEqual([
      { id: 'review', sessionId: 'session', label: 'Code review', status: 'running' },
    ]);
    expect(holdChanged).toHaveBeenCalledOnce();
    raw('agent_settled');
    expect(holdChanged).toHaveBeenCalledOnce();
    release();
    await vi.waitFor(() => expect(runtime.listActiveWork()).toEqual([]));
    expect(holdChanged).toHaveBeenCalledTimes(2);
    expect(runtime.status().files.every((file) => file.status === 'reviewed')).toBe(true);

    let finish: (() => void) | undefined;
    complete.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          finish = () => resolve('{"violations":[]}');
        }),
    );
    fs.writeFileSync(path.join(root, 'a.ts'), 'export const a = 2;');
    await afterTool('edit', { path: 'a.ts' });
    raw('agent_settled');
    await vi.waitFor(() => expect(finish).toBeDefined());
    appendCustomEntry.mockClear();
    const shutdown = raw('session_shutdown') as Promise<void>;
    finish!();
    await shutdown;
    expect(runtime.listActiveWork()).toEqual([]);
    expect(options.workspace.local.status()).toEqual({ active: 0, queued: 0, limit: null });
    expect(options.global.status()).toEqual({ active: 0, queued: 0, limit: null });
    // The shutdown write is the last one: an aborted review never persists after it.
    const writes = appendCustomEntry.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(appendCustomEntry.mock.calls.length).toBe(writes);
  });

  it('keeps native tool result UI details and non-text content when appending patterns', async () => {
    const { hook } = await fixture();
    const original = {
      content: [{ type: 'image', data: 'png', mimeType: 'image/png' }],
      details: { widget: 'file' },
      custom: true,
    };
    const patched = await hook('operation_after', {
      operation: { kind: 'tool', name: 'read' },
      callId: 'read',
      args: [{ path: 'a.ts' }],
      outcome: 'executed',
      result: original,
    });
    expect(patched).toMatchObject({
      result: {
        details: original.details,
        custom: true,
        content: [original.content[0], { type: 'text', text: expect.stringContaining('Keep side effects explicit.') }],
      },
    });
    expect(original.content).toHaveLength(1);
  });

  it('appends patterns once without discarding the existing read result', async () => {
    const { afterTool } = await fixture();
    const result = await afterTool('read', { path: 'a.ts' }, [{ type: 'text', text: 'original' }]);
    expect(JSON.stringify(result)).toContain('original');
    expect(JSON.stringify(result)).toContain('Keep side effects explicit.');
    expect(await afterTool('read', { path: 'a.ts' })).toBeUndefined();
  });

  it('leaves tool results for files outside the session workspace untouched', async () => {
    const { afterTool } = await fixture();
    const outside = path.join(home, 'log.txt');
    fs.writeFileSync(outside, 'hello');
    for (const toolName of ['read', 'write', 'edit'])
      expect(await afterTool(toolName, { path: outside })).toBeUndefined();
  });

  async function warningFixture(track = true) {
    const configFile = path.join(root, 'po-lint.config.yaml');
    fs.writeFileSync(
      configFile,
      fs.readFileSync(configFile, 'utf8').replace('prefer-strict-types: error', 'prefer-strict-types: warn'),
    );
    const warnings = Array.from({ length: 12 }, (_, index) => ({
      file: 'a.ts',
      line: index + 1,
      ruleId: 'prefer-strict-types',
      severity: 'warn',
      message: `Loose type number ${index + 1}.`,
    }));
    fs.writeFileSync(path.join(root, 'a.ts'), warnings.map(({ line }) => 'export const a' + line + ' = 1;').join('\n'));
    const built = await fixture();
    built.complete.mockResolvedValue(JSON.stringify({ violations: warnings }));
    if (track) await built.runtime.observeChanges(['a.ts']);
    return built;
  }

  const codeCall = {
    operation: { kind: 'codemode', name: 'shell.bash' },
    callId: 'shell',
    args: ['pwd'],
    outcome: 'executed',
    result: { stdout: 'original', exitCode: 0 },
  } as const;
  const messages = (patch: unknown) => JSON.stringify(patch)?.match(/Loose type number \d+\./g) ?? [];

  it('folds warnings ten at a time without replacing direct tool content or code-mode values', async () => {
    const { runtime, hook, admitMessage } = await warningFixture();
    await hook('agent_settled', {});
    expect(admitMessage).not.toHaveBeenCalled();
    const original = { content: [{ type: 'text', text: 'original' }], details: { widget: 'shell' } };
    const first = await hook('operation_after', {
      ...codeCall,
      operation: { kind: 'tool', name: 'bash' },
      result: original,
    });
    expect(first).toMatchObject({
      result: { details: original.details, content: [original.content[0], { type: 'text', text: expect.any(String) }] },
    });
    expect(original.content).toHaveLength(1);
    expect(messages(first)).toHaveLength(10);
    const second = await hook('operation_after', codeCall);
    expect(second).toEqual({ notes: [expect.any(String)] });
    expect(codeCall.result).toEqual({ stdout: 'original', exitCode: 0 });
    expect(messages(second)).toHaveLength(2);
    expect(new Set([...messages(first), ...messages(second)]).size).toBe(12);
    expect(await hook('operation_after', codeCall)).toBeUndefined();
    expect((await runtime.view()).findings).toHaveLength(12);
  });

  it.each(['check', 'reviewPending'])('folds only warnings omitted by %s', async (method) => {
    const { runtime, options, hook } = await warningFixture();
    const checked =
      method === 'check'
        ? await runtime.check({ files: ['a.ts'] }, options.signal)
        : (await runtime.reviewPending(options.signal))[0];
    expect(checked.violations).toHaveLength(10);
    expect(checked.summary).toContain('2 warning(s) not shown.');
    const remaining = messages(await hook('operation_after', codeCall));
    expect(remaining).toHaveLength(2);
    expect(new Set([...checked.violations.map(({ message }) => message), ...remaining]).size).toBe(12);
    expect(await hook('operation_after', codeCall)).toBeUndefined();
  });

  it('leaves an unchanged file out of the review list and never repeats what check() returned once it is edited', async () => {
    const { runtime, options, hook } = await warningFixture(false);
    const checked = await runtime.check({ files: ['a.ts'] }, options.signal);
    expect(checked.violations).toHaveLength(10);
    expect(runtime.status().files).toEqual([]);
    expect((await runtime.view()).findings).toEqual([]);
    expect(await hook('operation_after', codeCall)).toBeUndefined();
    await runtime.observeChanges(['a.ts']);
    await hook('agent_settled', {});
    const later = messages(await hook('operation_after', codeCall));
    expect(later).toHaveLength(2);
    expect(new Set([...checked.violations.map(({ message }) => message), ...later]).size).toBe(12);
  });

  it('skips child and background calls and saves parallel claims across a restart', async () => {
    const { runtime, hook } = await warningFixture();
    await hook('agent_settled', {});
    expect(await hook('operation_after', { ...codeCall, caller: 'child' })).toBeUndefined();
    expect(await hook('operation_after', { ...codeCall, background: true })).toBeUndefined();
    const patches = await Promise.all(
      ['one', 'two', 'three'].map((callId) => hook('operation_after', { ...codeCall, callId })),
    );
    const folded = patches.flatMap(messages);
    expect(folded).toHaveLength(12);
    expect(new Set(folded).size).toBe(12);
    await hook('turn_end', {});
    runtime.dispose();
    const resumed = await fixture();
    await resumed.runtime.restore();
    expect((await resumed.runtime.view()).findings).toHaveLength(12);
    expect(await resumed.hook('operation_after', codeCall)).toBeUndefined();
  });

  it('loads a checkpoint from before folded findings were saved', async () => {
    const { runtime, hook } = await warningFixture();
    await hook('agent_settled', {});
    runtime.dispose();
    const checkpoint = saved();
    delete checkpoint.folded;
    fs.writeFileSync(checkpointPath(), JSON.stringify(checkpoint));
    const resumed = await fixture();
    await resumed.runtime.restore();
    expect(messages(await resumed.hook('operation_after', codeCall))).toHaveLength(10);
  });

  it('folds an eager error once but wakes for a later edit that moved the same offending line', async () => {
    const { runtime, complete, hook, admitMessage } = await fixture();
    const line = 'export const a = 1;';
    for (const number of [1, 2]) {
      fs.writeFileSync(path.join(root, 'a.ts'), number === 1 ? line : '// unrelated\n' + line);
      // Crossing boundaries starts the a.ts review before settle.
      fs.writeFileSync(path.join(root, 'b.ts'), 'export const b = ' + number + ';');
      complete.mockImplementation(async (prompt) =>
        !prompt.includes('a.ts')
          ? '{"violations":[]}'
          : JSON.stringify({
              violations: [
                {
                  file: 'a.ts',
                  line: number,
                  anchor: number + '#' + hashLine(line),
                  ruleId: 'prefer-strict-types',
                  severity: 'error',
                  message: 'Loose type.',
                },
              ],
            }),
      );
      await runtime.observeChanges(['a.ts', 'b.ts']);
      await vi.waitFor(() =>
        expect(runtime.status().files.find((file) => file.path === path.join(root, 'a.ts'))?.status).toBe('reviewed'),
      );
      const patch = await hook('operation_after', codeCall);
      if (number === 1) expect(patch).toEqual({ notes: [expect.stringContaining('Loose type.')] });
      else expect(patch).toBeUndefined();
      await hook('agent_settled', {});
      expect(admitMessage).toHaveBeenCalledTimes(number - 1);
    }
    expect(admitMessage.mock.calls[0][0]).toMatchObject({
      text: expect.stringContaining('a.ts:2 [prefer-strict-types] Loose type.'),
    });
  });

  it('sends errors as a Po notice, never as the person speaking, and shows them sent', async () => {
    const { hook, afterTool, complete, admitMessage, views } = await fixture();
    complete.mockResolvedValue(
      JSON.stringify({
        violations: [
          {
            file: 'a.ts',
            line: 1,
            anchor: `1#${hashLine('export const a = 1;')}`,
            ruleId: 'prefer-strict-types',
            severity: 'error',
            message: 'Loose type.',
          },
        ],
      }),
    );
    await afterTool('edit', { path: 'a.ts' });
    await hook('agent_settled', {});
    expect(admitMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'po-lint/review',
        display: true,
        text: expect.stringContaining('[prefer-strict-types] Loose type.'),
        details: { notice: 'Code review · A · 1 error sent to Po' },
      }),
      'followUp',
      expect.any(String),
    );
    await vi.waitFor(() =>
      expect(views.at(-1)?.findings).toEqual([
        expect.objectContaining({ path: 'a.ts', delivery: 'sent', code: 'export const a = 1;' }),
      ]),
    );
    await hook('agent_settled', {});
    expect(admitMessage).toHaveBeenCalledOnce();
  });

  it('holds warnings for the person, takes their request, and notices a moved line', async () => {
    const configFile = path.join(root, 'po-lint.config.yaml');
    fs.writeFileSync(
      configFile,
      fs.readFileSync(configFile, 'utf8').replace('prefer-strict-types: error', 'prefer-strict-types: warn'),
    );
    const { runtime, hook, afterTool, complete, admitMessage, views } = await fixture();
    complete.mockResolvedValue(
      JSON.stringify({
        violations: [
          {
            file: 'a.ts',
            line: 1,
            anchor: `1#${hashLine('export const a = 1;')}`,
            ruleId: 'prefer-strict-types',
            severity: 'warn',
            message: 'One.',
          },
          { file: 'a.ts', ruleId: 'prefer-strict-types', severity: 'warn', message: 'Two.' },
        ],
      }),
    );
    await afterTool('edit', { path: 'a.ts' });
    await hook('agent_settled', {});
    expect(admitMessage).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(views.at(-1)?.findings).toHaveLength(2));
    const anchored = views.at(-1)!.findings.find((finding) => finding.message === 'One.')!;
    expect(anchored).toMatchObject({
      severity: 'warn',
      delivery: 'held',
      code: 'export const a = 1;',
      context: [{ line: 1, text: 'export const a = 1;' }],
    });

    await expect(runtime.request({ kind: 'fix', keys: [anchored.key] })).resolves.toEqual({ requested: 1 });
    expect(admitMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: 'po-lint/request',
        text: expect.stringContaining('a.ts:1 [prefer-strict-types] One.'),
        details: { notice: 'You asked Po to fix 1 finding' },
      }),
      'followUp',
      expect.any(String),
    );
    await vi.waitFor(() =>
      expect(views.at(-1)?.findings.find((finding) => finding.key === anchored.key)?.delivery).toBe('requested'),
    );
    await runtime.request({ kind: 'rules', keys: [anchored.key], comment: '  Casts at the SDK edge are fine.  ' });
    expect(admitMessage.mock.calls.at(-1)?.[0]).toMatchObject({
      text: expect.stringMatching(/The person's note:\nCasts at the SDK edge are fine\.$/),
      details: { notice: 'You asked Po to update 1 rule (prefer-strict-types)' },
    });
    await expect(runtime.request({ kind: 'fix', keys: [anchored.key], comment: 'x'.repeat(2001) })).rejects.toThrow();
    await expect(runtime.request({ kind: 'fix', keys: ['gone'] })).rejects.toThrow('current');
    await expect(runtime.request({ kind: 'fix', keys: [] })).rejects.toThrow();
    await expect(runtime.request({ kind: 'fix', keys: [anchored.key], extra: true })).rejects.toThrow();

    // A Bash edit the hooks never saw: the anchor no longer names line 1.
    fs.writeFileSync(path.join(root, 'a.ts'), 'export const a = 2;');
    const after = await runtime.view();
    expect(after.findings.find((finding) => finding.key === anchored.key)).toMatchObject({ changed: true });
    expect(after.findings.find((finding) => finding.key === anchored.key)).not.toHaveProperty('code');
  });
  it('keeps a valid finding visible and retries only the malformed sibling chunk', async () => {
    const { runtime, options, hook, complete, admitMessage } = await fixture();
    const names = ['a.ts', 'also.ts'];
    for (const name of names) fs.writeFileSync(path.join(root, name), 'x'.repeat(210000));
    complete.mockImplementation(async (prompt) =>
      prompt.includes('also.ts')
        ? 'malformed'
        : JSON.stringify({
            violations: [
              { file: 'a.ts', line: 1, ruleId: 'prefer-strict-types', severity: 'error', message: 'Unsafe cast.' },
            ],
          }),
    );
    await runtime.observeChanges(names);
    await hook('agent_settled', {});
    expect(complete).toHaveBeenCalledTimes(2);
    expect(admitMessage).toHaveBeenCalledWith(
      expect.objectContaining({ text: expect.stringContaining('Unsafe cast.') }),
      'followUp',
      expect.any(String),
    );
    expect(runtime.status().files.map((file) => file.status)).toEqual(['reviewed', 'failed']);
    complete.mockResolvedValue('{"violations":[]}');
    await runtime.reviewPending(options.signal);
    expect(complete).toHaveBeenCalledTimes(3);
    expect(complete.mock.calls.at(-1)?.[0]).toContain('also.ts');
    expect(runtime.status().files.map((file) => file.status)).toEqual(['reviewed', 'reviewed']);
    expect((await runtime.view()).findings).toHaveLength(1);
  });

  it('drops an unattributed replacement during an explicit review without hiding a current sibling', async () => {
    const { runtime, options, complete } = await fixture();
    fs.writeFileSync(path.join(root, 'also.ts'), 'export const also = 1;');
    complete.mockImplementationOnce(async () => {
      fs.writeFileSync(path.join(root, 'also.ts'), 'export const also = 2;');
      return JSON.stringify({
        violations: ['a.ts', 'also.ts'].map((file) => ({
          file,
          line: 1,
          ruleId: 'prefer-strict-types',
          severity: 'error',
          message: 'Unsafe cast.',
        })),
      });
    });
    const result = await runtime.check({ files: ['a.ts', 'also.ts'] }, options.signal);
    expect(result.violations.map(({ file }) => file)).toEqual([path.join(root, 'a.ts')]);
    expect(result.degraded).toBe(true);
    expect(runtime.status().files).toEqual([]);
    await runtime.reviewPending(options.signal);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(runtime.status().files).toEqual([]);
  });

  it('explicit full checks acknowledge only current versions and survive journal restore', async () => {
    const { runtime, options, hook, afterTool, complete } = await fixture();
    await afterTool('edit', { path: 'a.ts' });
    expect(runtime.status().files[0].status).toBe('pending');
    await runtime.check({ files: ['a.ts'] }, options.signal);
    expect(runtime.status().files[0].status).toBe('reviewed');
    await hook('agent_settled', {});
    expect(complete).toHaveBeenCalledTimes(1);
    runtime.dispose();
    const resumed = await createSessionReview({
      ...options,
      workspace: createReviewState(),
      global: createReviewLimiter(),
    });
    runtimes.push(resumed);
    await resumed.restore();
    expect(resumed.status().files[0].status).toBe('reviewed');
    fs.writeFileSync(path.join(root, 'a.ts'), 'export const a = 2;');
    await resumed.restore();
    expect(resumed.status().files).toEqual([]);
  });

  it('defers the first cockpit frame until Po admits work, without a failure notice', async () => {
    let mounted = false;
    const built = await fixture({
      invocation: {
        runExit: (program, request) =>
          mounted ? Effect.runPromiseExit(program, request) : Promise.resolve(Exit.interrupt()),
      },
    });
    const notify = withClient(built);
    built.views.length = 0;
    built.runtime.publishView();
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(built.views).toEqual([]);
    mounted = true;
    await vi.waitFor(() => expect(built.views.length).toBeGreaterThan(0));
    expect(notify).not.toHaveBeenCalled();
  });

  it('waits for mount without probing and drops pending frames at admission close', async () => {
    const owner = new AbortController();
    let calls = 0;
    const built = await fixture({
      invocation: {
        background: { ready: Effect.never, signal: owner.signal },
        runExit: (program, request) => {
          calls++;
          return Effect.runPromiseExit(program, request);
        },
      },
    });
    built.runtime.publishView();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    owner.abort();
    built.runtime.publishView();
    built.runtime.dispose();
    await built.runtime.join?.();
    expect(calls).toBe(0);
    expect(built.views).toEqual([]);
  });

  it('does not spin on a coalesced frame when a retired generation refuses admission', async () => {
    let calls = 0;
    let retired = true;
    const built = await fixture({
      invocation: {
        runExit: (program, request) => {
          // Bound the broken implementation so the test itself cannot starve the event loop.
          if (retired && ++calls <= 20) return Promise.resolve(Exit.die(new Error('Plugin reloading')));
          return Effect.runPromiseExit(program, request);
        },
      },
    });
    built.views.length = 0;
    built.runtime.publishView();
    built.runtime.publishView();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    // At most two attempts (probe and frame each) plus one diagnostic.
    expect(calls).toBeLessThanOrEqual(5);
    expect(built.views).toEqual([]);
    retired = false;
    built.runtime.publishView();
    await vi.waitFor(() => expect(built.views).toHaveLength(1));
  });

  it('cancels a frame waiting for admission when the session is disposed', async () => {
    const controller = new AbortController();
    const built = await fixture({
      signal: controller.signal,
      invocation: { runExit: () => Promise.resolve(Exit.interrupt()) },
    });
    const notify = withClient(built);
    built.views.length = 0;
    built.runtime.publishView();
    controller.abort(new Error('closed'));
    built.runtime.dispose();
    await built.runtime.join?.();
    expect(built.views).toEqual([]);
    expect(notify).not.toHaveBeenCalled();
  });

  it('keeps repeated cockpit failures out of the conversation and resumes publishing after recovery', async () => {
    const warnings: string[] = [];
    const logger = Logger.make(({ message }) => warnings.push(String(message)));
    let failing = true;
    const publish = vi.fn(() => {
      if (failing) throw new Error('The plugin is reloading. Try again.');
    });
    const built = await fixture({
      invocation: {
        runExit: (program, request) =>
          Effect.runPromiseExit(Effect.provideService(program, Logger.CurrentLoggers, new Set([logger])), request),
      },
      publish,
    });
    const notify = withClient(built);
    for (let count = 1; count <= 3; count++) {
      built.runtime.publishView();
      await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(count));
    }
    expect(warnings).toEqual(['Lint cockpit view failed (Error).']);
    failing = false;
    built.runtime.publishView();
    await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(4));
    failing = true;
    built.runtime.publishView();
    await vi.waitFor(() => expect(warnings).toHaveLength(2));
    expect(notify).not.toHaveBeenCalled();
  });
  it('publishes cockpit views outside the invocation boundary so publish throws cannot fault the generation', async () => {
    const warnings: string[] = [];
    const logger = Logger.make(({ message }) => warnings.push(String(message)));
    let activeInvocations = 0;
    const seenActiveDuringPublish: number[] = [];
    const publish = vi.fn(() => {
      seenActiveDuringPublish.push(activeInvocations);
      throw new Error('bus failed');
    });
    const built = await fixture({
      invocation: {
        runExit: async (program, request) => {
          activeInvocations += 1;
          try {
            return await Effect.runPromiseExit(
              Effect.provideService(program, Logger.CurrentLoggers, new Set([logger])),
              request,
            );
          } finally {
            activeInvocations -= 1;
          }
        },
      },
      publish,
    });
    built.runtime.publishView();
    await vi.waitFor(() => expect(publish).toHaveBeenCalledOnce());
    expect(seenActiveDuringPublish).toEqual([0]);
    await vi.waitFor(() => expect(warnings).toEqual(['Lint cockpit view failed (Error).']));
  });
  it.each([true, false])(
    'bounds reload validation and keeps unverified checks pending (recovers: %s)',
    async (recovers) => {
      const seed = await fixture();
      const files = ['a.ts', 'b.ts'];
      await seed.runtime.observeChanges(files);
      await seed.runtime.check({ files }, seed.options.signal);
      seed.runtime.dispose();
      await seed.runtime.join?.();
      const warnings: string[] = [];
      const logger = Logger.make(({ message }) => warnings.push(String(message)));
      const built = await fixture({
        invocation: {
          runExit: (program, request) =>
            Effect.runPromiseExit(Effect.provideService(program, Logger.CurrentLoggers, new Set([logger])), request),
        },
      });
      const fault = Object.assign(new Error('private'), { name: 'PluginGenerationFaultError' });
      const resolve = built.options.fs.canonicalPath.bind(built.options.fs);
      let failures = 0;
      vi.spyOn(built.options.fs, 'canonicalPath').mockImplementation(async (...args) => {
        if (!recovers || failures < files.length) {
          failures++;
          throw fault;
        }
        return resolve(...args);
      });
      await built.runtime.restore();
      expect(failures).toBe(recovers ? 2 : 4);
      const status = recovers ? 'reviewed' : 'pending';
      expect(built.runtime.status().files.map((file) => file.status)).toEqual([status, status]);
      if (!recovers) {
        const reviewer = vi.spyOn(built.options, 'reviewAgent').mockImplementation(() => {
          throw fault;
        });
        built.runtime.publishView();
        await vi.waitFor(() => expect(reviewer).toHaveBeenCalledTimes(2));
        reviewer.mockRestore();
        built.runtime.publishView();
        await vi.waitFor(() => expect(built.views).toHaveLength(1));
      }
      expect(warnings).toEqual(recovers ? [] : ['Lint restore validation failed (PluginGenerationFaultError).']);
    },
  );

  it('retries cockpit readiness without requiring another edit', async () => {
    const built = await fixture();
    vi.spyOn(built.options, 'reviewAgent').mockImplementationOnce(() => {
      throw new Error('Headless capability preparation is not ready.');
    });
    built.runtime.publishView();
    await vi.waitFor(() => expect(built.views).toHaveLength(1));
  });

  it('restores the journal when the package is replaced inside a started session', async () => {
    const { runtime, options } = await fixture();
    await runtime.observeChanges(['a.ts']);
    await runtime.check({ files: ['a.ts'] }, options.signal);
    runtime.dispose();
    let mounted = false;
    let calls = 0;
    const replaced = await createSessionReview({
      ...options,
      invocation: {
        runExit: (program, request) => {
          calls++;
          return mounted ? Effect.runPromiseExit(program, request) : Promise.resolve(Exit.interrupt());
        },
      },
      execution: { ...options.execution, session: { ...options.execution.session, started: true } },
      workspace: createReviewState(),
      global: createReviewLimiter(),
    });
    runtimes.push(replaced);
    expect(calls).toBe(0);
    mounted = true;
    expect(replaced.status().files.map((file) => file.status)).toEqual(['reviewed']);
    await replaced.check({ files: ['a.ts'] }, options.signal);
    expect(calls).toBeGreaterThan(0);
  });

  it.each(['restore', 'refresh'] as const)('forgets unattributed replacements during %s', async (mode) => {
    const { runtime, options, hook, request } = await fixture();
    const files = ['a.ts', 'b.ts'];
    await runtime.observeChanges(files);
    await runtime.reviewPending(options.signal);
    expect(runtime.status().files.map((file) => file.status)).toEqual(['reviewed', 'reviewed']);
    request.mockClear();
    for (const file of files) fs.appendFileSync(path.join(root, file), '\n// changed while not reviewing\n');

    if (mode === 'restore') await hook('session_start', {});
    else await runtime.reload(options.signal);

    expect(runtime.status().files).toEqual([]);
    expect(request).not.toHaveBeenCalled();
    await hook('agent_settled', {});
    await runtime.reviewPending(options.signal);
    expect(request).not.toHaveBeenCalled();
  });
  it('tracks, reviews, validates finding lines and rehashes large text on restore', async () => {
    const line = 'export const a = 1;';
    const content = '// ' + 'x'.repeat(135700 - line.length - 4) + '\n' + line;
    const file = path.join(root, 'a.ts');
    fs.writeFileSync(file, content);
    const { runtime, hook, afterTool, complete, admitMessage } = await fixture();
    complete.mockImplementation(async (prompt) => {
      expect(prompt).toContain(`2#${hashLine(line)}|${line}`);
      return JSON.stringify({
        violations: [
          {
            file: 'a.ts',
            anchor: `2#${hashLine(line)}`,
            ruleId: 'prefer-strict-types',
            severity: 'error',
            message: 'Loose type.',
          },
        ],
      });
    });
    await afterTool('edit', { path: 'a.ts' });
    expect(runtime.status().files[0].status).toBe('pending');
    await hook('agent_settled', {});
    expect(complete).toHaveBeenCalledTimes(1);
    const reviewed = runtime.status().files[0];
    expect(reviewed).toMatchObject({ status: 'reviewed', reviewedHash: reviewed.contentHash });
    const finding = (await runtime.view()).findings[0];
    expect(finding).toMatchObject({ line: 2, code: line });
    expect(finding.changed).not.toBe(true);
    await runtime.request({ kind: 'fix', keys: [finding.key] });
    expect(admitMessage.mock.calls.at(-1)?.[0]).toMatchObject({ text: expect.stringContaining('a.ts:2') });
    await hook('session_start', {});
    expect(runtime.status().files[0].status).toBe('reviewed');
    fs.writeFileSync(file, content.replace(line, 'export const a = 2;'));
    expect((await runtime.view()).findings[0]).toMatchObject({ changed: true });
    await hook('session_start', {});
    expect(runtime.status().files).toEqual([]);
    await hook('agent_settled', {});
    expect(complete).toHaveBeenCalledOnce();
  });

  it('reviews through a silent inline agent run and refreshes after rule changes', async () => {
    const { runtime, options, hook, afterTool, request } = await fixture();
    await runtime.observeChanges(['a.ts']);
    await runtime.check({ files: ['a.ts'] }, options.signal);
    // A fresh child lane: the reviewer never starts from the parent's history.
    expect(request.mock.calls[0]?.[0]).toMatchObject({
      inlineAgent: { systemPrompt: expect.any(String) },
      internal: true,
      cwd: root,
      context: 'fresh',
    });
    expect(request.mock.calls[0]?.[0].prompt).toMatch(/1#[a-z]{3}\|export const a = 1;/);
    const previousFingerprint = runtime.status().files[0].configFingerprint;
    const configFile = path.join(root, 'po-lint.config.yaml');
    fs.writeFileSync(
      configFile,
      fs.readFileSync(configFile, 'utf8').replace('prefer-strict-types: error', 'prefer-strict-types: warn'),
    );
    await afterTool('edit', { path: 'po-lint.config.yaml' });
    const refreshed = runtime.status().files.find((file) => file.path.endsWith('a.ts'))!;
    expect(refreshed.configFingerprint).not.toBe(previousFingerprint);
    expect(['pending', 'reviewing']).toContain(refreshed.status);
    await hook('agent_settled', {});
    expect(runtime.status().files.find((file) => file.path.endsWith('a.ts'))?.status).toBe('reviewed');
  });

  it('drops a tracked file deleted from disk on reload and on resume instead of failing', async () => {
    const { runtime, options, hook, afterTool } = await fixture();
    await afterTool('edit', { path: 'a.ts' });
    await afterTool('edit', { path: 'b.ts' });
    await hook('turn_end', {});
    fs.rmSync(path.join(root, 'a.ts'));
    const reloaded = await runtime.reload(options.signal);
    expect(reloaded.files.map((file) => path.basename(file.path))).toEqual(['b.ts']);
    // A config edit refreshes the same way, so it reports no incomplete review either.
    const edited = await afterTool('edit', { path: 'po-lint.config.yaml' });
    expect(JSON.stringify(edited ?? '')).not.toContain('Lint incomplete');
    fs.rmSync(path.join(root, 'b.ts'));
    await hook('session_start', {});
    expect(runtime.status().files).toEqual([]);
  });

  it('stays at rules and preflight without a review agent', async () => {
    const { runtime, options, hook, afterTool, complete, dropReviewAgent } = await fixture();
    dropReviewAgent();
    await afterTool('edit', { path: 'a.ts' });
    await hook('agent_settled', {});
    expect(runtime.status()).toMatchObject({ files: [], reviewer: 'unavailable' });
    await expect(runtime.reviewPending(options.signal)).rejects.toThrow('No review agent is bound');
    const checked = await runtime.check({ files: ['a.ts'] }, options.signal);
    expect(checked.degradedReason).toContain('Review agent unavailable.');
    expect(complete).not.toHaveBeenCalled();
  });
  it('skips symlink escapes and rejects oversized files without reading unbounded content', async () => {
    const { runtime, options, complete } = await fixture();
    const external = path.join(home, 'secret.ts');
    fs.writeFileSync(external, 'secret');
    fs.symlinkSync(external, path.join(root, 'escape.ts'));
    await expect(runtime.check({ files: ['escape.ts'] }, options.signal)).resolves.toMatchObject({
      filesReviewed: [],
      skipped: [{ file: 'escape.ts', reason: 'outside the review workspace' }],
    });
    expect(complete).not.toHaveBeenCalled();
    await expect(runtime.patterns({ files: ['escape.ts'] }, options.signal)).rejects.toThrow('outside');
    fs.writeFileSync(path.join(root, 'large.ts'), 'x'.repeat(256 * 1024 + 1));
    await expect(runtime.check({ files: ['large.ts'] }, options.signal)).rejects.toThrow();
    // Rules mode resolves rules from the path alone, so a large file still lists them.
    await expect(runtime.check({ files: ['large.ts'], mode: 'rules' }, options.signal)).resolves.toMatchObject({
      filesReviewed: [path.join(root, 'large.ts')],
    });
  });

  it('reviews in-workspace files and lists outside ones as skipped', async () => {
    const { runtime, options } = await fixture();
    const outside = path.join(home, 'RESEARCH.md');
    fs.writeFileSync(outside, '# notes');
    const checked = await runtime.check({ files: ['a.ts', outside] }, options.signal);
    expect(checked.filesReviewed).toEqual([path.join(root, 'a.ts')]);
    expect(checked.skipped).toEqual([{ file: outside, reason: 'outside the review workspace' }]);
    expect(checked.degraded).toBeFalsy();
  });

  it('serializes concurrent checkpoints, skips identical writes and joins an interrupted replacement', async () => {
    const { runtime, options, hook } = await fixture({ invocation: { runExit: Effect.runPromiseExit } });
    const original = options.fs.renameFile.bind(options.fs);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const rename = vi.spyOn(options.fs, 'renameFile').mockImplementationOnce(async (...args) => {
      await gate;
      return original(...args);
    });
    await runtime.observeChanges(['a.ts']);
    const first = hook('turn_end', {});
    await vi.waitFor(() => expect(rename).toHaveBeenCalledOnce());
    const second = hook('turn_end', {});
    release();
    await Promise.all([first, second]);
    expect(rename).toHaveBeenCalledOnce();
    const final = new Promise<void>((resolve) => {
      release = resolve;
    });
    rename.mockImplementationOnce(async (...args) => {
      await final;
      return original(...args);
    });
    fs.writeFileSync(path.join(root, 'a.ts'), 'export const a=2;');
    await runtime.observeChanges(['a.ts']);
    const save = hook('turn_end', {}).catch((error: unknown) => error);
    await vi.waitFor(() => expect(rename).toHaveBeenCalledTimes(2));
    runtime.dispose();
    let joined = false;
    const closing = runtime.join!().then(() => {
      joined = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(joined).toBe(false);
    release();
    await closing;
    expect(await save).toBeInstanceOf(Error);
    expect(rename).toHaveBeenCalledTimes(2);
  });

  it('retries a failed state write on the next checkpoint', async () => {
    const { runtime, options, hook } = await fixture();
    const rename = vi.spyOn(options.fs, 'renameFile');
    rename.mockRejectedValueOnce(new Error('disk busy'));
    await runtime.observeChanges(['a.ts']);
    await expect(runtime.check({ files: ['a.ts'] }, options.signal)).rejects.toThrow('disk busy');
    await expect(hook('turn_end', {})).resolves.toBeUndefined();
    expect(rename).toHaveBeenCalledTimes(2);
  });

  it('keeps review state in its session file, never in the transcript', async () => {
    const { runtime, options, hook, afterTool, appendCustomEntry } = await fixture();
    await afterTool('edit', { path: 'a.ts' });
    await runtime.check({ files: ['a.ts'] }, options.signal);
    await hook('turn_end', {});
    // The transcript copy reached hundreds of megabytes, and every context read loaded it.
    expect(appendCustomEntry).not.toHaveBeenCalled();
    const saved = path.join(home, '.po', 'agent', 'po-lint', 'sessions', 'session.json');
    expect(JSON.parse(fs.readFileSync(saved, 'utf8'))).toMatchObject({ files: [expect.objectContaining({})] });
  });

  it('has no edge hooks and refuses another namespace session', async () => {
    const { runtime, options } = await fixture();
    const edge = await createEdgeReview(options);
    expect(edge.hooks).toEqual([]);
    await expect(edge.check({ files: ['a.ts'] }, options.signal)).rejects.toThrow('unsupported');
    const namespace = createLintNamespace('session', runtime, options.signal);
    expect(() => namespace.bind({ sessionId: 'foreign', signal: options.signal, onDispose: () => {} })).toThrow(
      'another session',
    );
  });
});

const looseError = JSON.stringify({
  violations: [{ file: 'a.ts', line: 1, ruleId: 'prefer-strict-types', severity: 'error', message: 'Loose type.' }],
});
const checkpointPath = () => path.join(home, '.po', 'agent', 'po-lint', 'sessions', 'session.json');
const saved = () =>
  JSON.parse(fs.readFileSync(checkpointPath(), 'utf8')) as {
    folded?: string[];
    followUps?: number;
    pauseNotified?: boolean;
  };
/** A Bash-style change the tool hooks never see, so nothing reaches the agent inline. */
async function changeAndSettle(built: Awaited<ReturnType<typeof fixture>>, value: number) {
  fs.writeFileSync(path.join(root, 'a.ts'), `export const a = ${value};`);
  await built.runtime.observeChanges(['a.ts']);
  await built.hook('agent_settled', {});
}
const withClient = (built: Awaited<ReturnType<typeof fixture>>) => {
  const notify = vi.fn(async (_notice: unknown) => {});
  (built.options.execution as unknown as { client?: unknown }).client = { notify };
  return notify;
};

describe('agent feedback and review activity rounds', () => {
  it('tells the agent what to do, with relative paths and each pattern described once', async () => {
    const configFile = path.join(root, 'po-lint.config.yaml');
    fs.writeFileSync(
      configFile,
      fs
        .readFileSync(configFile, 'utf8')
        .replace(
          'boundaries:',
          '  twin:\n    description: Keep side effects explicit.\n    includes: ["**/*.ts"]\nboundaries:',
        ),
    );
    const built = await fixture();
    const read = await built.afterTool('read', { path: 'a.ts' });
    const text = JSON.stringify(read);
    expect(text).toContain('Lint patterns for a.ts:');
    expect(text.split('Keep side effects explicit.')).toHaveLength(2);

    built.complete.mockResolvedValue(looseError);
    await changeAndSettle(built, 2);
    const sent = (built.admitMessage.mock.calls.at(-1)![0] as { text: string }).text;
    expect(sent).toMatch(/^Po's architectural review found these errors in files you changed\./);
    expect(sent).toContain('\na.ts:1 [prefer-strict-types] Loose type.');
    expect(sent).not.toContain(root);
    expect(sent).not.toContain('could not finish');

    built.complete.mockRejectedValue(new Error('model offline'));
    await changeAndSettle(built, 3);
    expect(built.admitMessage).toHaveBeenCalledOnce();
    expect(saved().followUps).toBeUndefined();
  });

  it('keeps grouped failures silent without losing either retry', async () => {
    const activity = createTestReviewActivity();
    const built = await fixture({ reviewActivity: () => activity.service });
    built.complete.mockRejectedValue(new Error('Pi extension support is closed'));
    await built.runtime.observeChanges(['a.ts', 'b.ts']);
    await built.hook('agent_settled', {});
    expect(built.admitMessage).not.toHaveBeenCalled();
    expect(activity.service.beginRound).not.toHaveBeenCalled();
    expect(built.runtime.status().files.map((file) => file.status)).toEqual(['failed', 'failed']);
    built.complete.mockResolvedValue('{"violations":[]}');
    await built.hook('agent_settled', {});
    expect(built.runtime.status().files.map((file) => file.status)).toEqual(['reviewed', 'reviewed']);
    expect(built.admitMessage).not.toHaveBeenCalled();
    expect(activity.service.beginRound).toHaveBeenCalledWith('code', []);
  });

  it('escalates the same error once after 3 delivered rounds without sending a legacy pause notice', async () => {
    const activity = createTestReviewActivity(3);
    const built = await fixture({ reviewActivity: () => activity.service });
    const notify = withClient(built);
    built.complete.mockResolvedValue(looseError);
    for (const value of [2, 3, 4]) await changeAndSettle(built, value);
    expect(built.admitMessage).toHaveBeenCalledTimes(3);
    expect(activity.service.delivered).toHaveBeenCalledTimes(3);
    expect(activity.escalations).toHaveLength(0);

    await changeAndSettle(built, 5);
    expect(built.admitMessage).toHaveBeenCalledTimes(3);
    expect(activity.escalations).toHaveLength(1);
    expect(notify).not.toHaveBeenCalled();
    expect((await built.runtime.view()).followUpsPaused).toBeUndefined();

    await changeAndSettle(built, 6);
    expect(built.admitMessage).toHaveBeenCalledTimes(3);
    expect(activity.escalations).toHaveLength(1);
  });

  it('does not escalate 3 different errors across 3 rounds', async () => {
    const activity = createTestReviewActivity(3);
    const built = await fixture({ reviewActivity: () => activity.service });
    const errorFor = (message: string) =>
      JSON.stringify({
        violations: [{ file: 'a.ts', line: 1, ruleId: 'prefer-strict-types', severity: 'error', message }],
      });
    built.complete.mockResolvedValueOnce(errorFor('First problem.'));
    await changeAndSettle(built, 2);
    built.complete.mockResolvedValueOnce(errorFor('Second problem.'));
    await changeAndSettle(built, 3);
    built.complete.mockResolvedValueOnce(errorFor('Third problem.'));
    await changeAndSettle(built, 4);
    expect(built.admitMessage).toHaveBeenCalledTimes(3);
    expect(activity.escalations).toHaveLength(0);

    built.complete.mockResolvedValueOnce(errorFor('Fourth problem.'));
    await changeAndSettle(built, 5);
    expect(built.admitMessage).toHaveBeenCalledTimes(4);
    expect(activity.escalations).toHaveLength(0);
  });

  it('does not start a round for warning-only findings', async () => {
    const configFile = path.join(root, 'po-lint.config.yaml');
    fs.writeFileSync(
      configFile,
      fs.readFileSync(configFile, 'utf8').replace('prefer-strict-types: error', 'prefer-strict-types: warn'),
    );
    const activity = createTestReviewActivity();
    const built = await fixture({ reviewActivity: () => activity.service });
    built.complete.mockResolvedValue(looseError.replace('"error"', '"warn"'));
    await changeAndSettle(built, 2);
    expect((await built.runtime.view()).findings).toEqual([expect.objectContaining({ severity: 'warn' })]);
    expect(built.admitMessage).not.toHaveBeenCalled();
    expect(activity.service.delivered).not.toHaveBeenCalled();
  });

  it('releases failed admission, commits delivery, admits only ticket.deliver keys, and tolerates temporary absence', async () => {
    const activity = createTestReviewActivity(3);
    let available = true;
    const built = await fixture({ reviewActivity: () => (available ? activity.service : undefined) });
    built.complete.mockResolvedValue(looseError);
    built.admitMessage.mockRejectedValueOnce(new Error('admission refused'));
    await changeAndSettle(built, 2);
    expect(activity.service.released).toHaveBeenCalledOnce();
    expect(activity.service.delivered).not.toHaveBeenCalled();

    await changeAndSettle(built, 3);
    expect(activity.service.delivered).toHaveBeenCalledOnce();

    available = false;
    await changeAndSettle(built, 4);
    expect(built.admitMessage).toHaveBeenCalledTimes(2);
    expect(activity.service.delivered).toHaveBeenCalledOnce();
  });

  it('reuses the requestCodeReview path for reviewer.act fix-suggestions and change-rule', async () => {
    const configFile = path.join(root, 'po-lint.config.yaml');
    fs.writeFileSync(
      configFile,
      fs.readFileSync(configFile, 'utf8').replace('prefer-strict-types: error', 'prefer-strict-types: warn'),
    );
    const built = await fixture();
    built.complete.mockResolvedValue(looseError.replace('"error"', '"warn"'));
    await changeAndSettle(built, 2);
    const snapshot = await built.runtime.reviewer!.snapshot();
    expect(snapshot.findings).toHaveLength(1);
    const fingerprint = snapshot.findings[0]!.fingerprint;

    await built.runtime.reviewer!.act!({ kind: 'fix-suggestions', fingerprints: [fingerprint] });
    expect(built.admitMessage).toHaveBeenCalledTimes(1);
    expect((built.admitMessage.mock.calls[0]![0] as { text: string }).text).toContain('fix these lint findings');

    await built.runtime.reviewer!.act!({
      kind: 'change-rule',
      fingerprints: [fingerprint],
      ruleId: 'prefer-strict-types',
    });
    expect(built.admitMessage).toHaveBeenCalledTimes(2);
    expect((built.admitMessage.mock.calls[1]![0] as { text: string }).text).toContain('adjust the vibe-lint rules');
  });

  it('ignores legacy followUps and pauseNotified fields when restoring an old ledger', async () => {
    const built = await fixture();
    built.complete.mockResolvedValue(looseError);
    await changeAndSettle(built, 2);
    const raw = JSON.parse(fs.readFileSync(checkpointPath(), 'utf8')) as Record<string, unknown>;
    fs.writeFileSync(checkpointPath(), JSON.stringify({ ...raw, followUps: 3, pauseNotified: true }));
    built.runtime.dispose();

    const resumed = await createSessionReview({
      ...built.options,
      workspace: createReviewState(),
      global: createReviewLimiter(),
    });
    runtimes.push(resumed);
    await resumed.restore();
    expect((await resumed.view()).followUpsPaused).toBeUndefined();
  });
  it('preflights a scaffold.add target relative to the workspace, not nested cwd', async () => {
    fs.writeFileSync(
      path.join(root, 'po-lint.config.yaml'),
      'root: true\nplugins: [core]\nrules:\n  file-naming-convention: error\n',
    );
    // scaffold.list infers this projectPath for the intended service in the nested package.
    const projectPath = 'packages/x';
    const cwd = path.join(root, projectPath, 'src');
    const target = `${projectPath}/src/services/foo/bad-name.ts`;
    const landed = path.join(root, target);
    const decoy = path.join(cwd, target);
    for (const file of [landed, decoy]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'export const value = 1;');
    }
    const built = await fixture({}, cwd);
    const result = (await built.hook('operation_after', {
      operation: { kind: 'codemode', name: 'scaffold.add' },
      callId: 'nested',
      args: [{ projectPath }],
      outcome: 'executed',
      result: { projectPath, createdFiles: [target], skippedFiles: [] },
    } as never)) as { notes?: string[] };
    expect(built.runtime.status().files.map(({ path }) => path)).toEqual([landed]);
    expect(result?.notes?.join('\n')).toContain(`${target} [file-naming-convention]`);
  });

  it('returns rules for a future path from nested cwd, without admitting it for checks', async () => {
    const cwd = path.join(root, 'packages/x');
    fs.mkdirSync(cwd, { recursive: true });
    const { runtime, options } = await fixture({}, cwd);
    const files = ['src/services/foo/index.ts'];
    await expect(runtime.patterns({ files }, options.signal)).resolves.toEqual({
      [path.join(cwd, files[0]!)]: [expect.objectContaining({ description: 'Keep side effects explicit.' })],
    });
    await expect(runtime.check({ files, mode: 'rules' }, options.signal)).rejects.toThrow('Cannot resolve');
    expect(runtime.status().files).toEqual([]);
  });

  it('preflights all 257 distinct scaffolded files, including a finding in the final batch', async () => {
    fs.writeFileSync(
      path.join(root, 'po-lint.config.yaml'),
      'root: true\nplugins: [core]\nrules:\n  file-naming-convention: error\n',
    );
    const built = await fixture();
    const createdFiles = Array.from({ length: 257 }, (_, index) => `bad-name-${index}.ts`);
    for (const file of createdFiles) fs.writeFileSync(path.join(root, file), 'export const value = 1;');
    const result = (await built.hook('operation_after', {
      operation: { kind: 'codemode', name: 'scaffold.add' },
      callId: 'batched',
      args: [{ projectPath: '.' }],
      outcome: 'executed',
      result: { destination: 'workspace', createdFiles: [createdFiles[0], ...createdFiles] },
    } as never)) as { notes?: string[] };
    const findings = result.notes?.join('\n').split('\n\n')[0]?.split('\n').slice(1);
    expect(findings?.map((line) => line.split(' [file-naming-convention] ')[0])).toEqual(createdFiles);
    expect(
      built.runtime
        .status()
        .files.map(({ path }) => path)
        .sort(),
    ).toEqual(createdFiles.map((file) => path.join(root, file)).sort());
  });

  it('skips artifact results by destination and deduplicates and caps workspace scaffold hints', async () => {
    const patterns = Array.from(
      { length: 12 },
      (_, index) =>
        `  hint${index}:\n    description: Hint ${index}.\n    includes: ["${index === 0 ? '*.ts' : index < 7 ? 'a.ts' : 'b.ts'}"]\n`,
    ).join('');
    fs.writeFileSync(path.join(root, 'po-lint.config.yaml'), `root: true\npatterns:\n${patterns}`);
    const built = await fixture();
    const run = (destination: 'workspace' | 'artifact', createdFiles: string[]) =>
      built.hook('operation_after', {
        operation: { kind: 'codemode', name: 'scaffold.create' },
        callId: destination,
        args: [{}],
        outcome: 'executed',
        result: { destination, createdFiles },
      } as never) as Promise<{ notes?: string[] } | undefined>;
    expect(await run('artifact', ['a.ts'])).toBeUndefined();
    expect(built.runtime.status().files).toEqual([]);
    const result = await run('workspace', ['a.ts', 'b.ts']);
    expect(result?.notes?.join('\n').match(/^Hint \d+\.$/gm)).toEqual(
      Array.from({ length: 10 }, (_, index) => `Hint ${index}.`),
    );
    expect(
      built.runtime
        .status()
        .files.map(({ path }) => path)
        .sort(),
    ).toEqual([path.join(root, 'a.ts'), path.join(root, 'b.ts')]);
  });

  it('tracks scaffold.create, scaffold.add, no-ops and partial writes', async () => {
    fs.writeFileSync(
      path.join(root, 'po-lint.config.yaml'),
      'root: true\nplugins: [core]\nrules:\n  file-naming-convention: error\n',
    );
    const built = await fixture();
    const cleanFile = path.join(root, 'created.ts');
    const dirtyFile = path.join(root, 'bad-name.ts');
    fs.writeFileSync(cleanFile, 'export const ok = 1;\n');
    fs.writeFileSync(dirtyFile, 'export const bad = 1;\n');

    // No-op scaffold write produces no notes.
    const noop = await built.hook('operation_after', {
      operation: { kind: 'codemode', name: 'scaffold.create' },
      callId: 'c1',
      args: [{}],
      outcome: 'executed',
      result: { createdFiles: [], skippedFiles: ['a.ts'] },
    } as never);
    expect(noop).toBeUndefined();

    // scaffold.create and partial writes track createdFiles and report preflight findings.
    const partial = (await built.hook('operation_after', {
      operation: { kind: 'codemode', name: 'scaffold.create' },
      callId: 'c2',
      args: [{}],
      outcome: 'executed',
      result: { createdFiles: [cleanFile, dirtyFile], skippedFiles: [], incomplete: { reason: 'disk full' } },
    } as never)) as { notes?: string[] };
    expect(partial?.notes?.join('\n')).toContain('file-naming-convention');

    // scaffold.add also tracks and runs preflight.
    const added = (await built.hook('operation_after', {
      operation: { kind: 'codemode', name: 'scaffold.add' },
      callId: 'c3',
      args: [{}],
      outcome: 'executed',
      result: { createdFiles: [dirtyFile], skippedFiles: [] },
    } as never)) as { notes?: string[] };
    expect(added?.notes?.join('\n')).toContain('file-naming-convention');
  });

  it('enforces fail-closed lint on extensions.enable across clean, dirty, stale, mixed, and rules-changed cases', async () => {
    const pkgRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-lint-pkg-')));
    try {
      const writePkgConfig = (naming: 'error' | 'off' = 'error') =>
        fs.writeFileSync(
          path.join(pkgRoot, 'po-lint.config.yaml'),
          `root: true\nplugins: [core]\nrules:\n  file-naming-convention: ${naming}\n`,
        );
      writePkgConfig('error');
      fs.writeFileSync(path.join(pkgRoot, 'goodName.ts'), 'export const value = 1;\n');
      // An unrelated dirty file in the session workspace must not block enabling the package.
      fs.writeFileSync(path.join(root, 'bad-name.ts'), 'export const unrelated = 1;\n');

      let offered: Record<string, unknown> = {
        layer: 'my-layer',
        packages: [
          {
            packageName: '@acme/pkg',
            contentRevision: 'rev-1',
            source: { kind: 'local', root: pkgRoot, buildCurrent: true, sourceStamp: 'stamp-1' },
          },
          {
            packageName: '@acme/reg',
            contentRevision: 'reg-1',
            source: { kind: 'registry' },
          },
        ],
      };

      const built = await fixture({
        inspectSessionExtension: async (layer) => (layer === offered.layer ? (offered as never) : undefined),
      });
      const callEnable = (approved = false) =>
        built.hook('operation_before', {
          operation: { kind: 'codemode', name: 'extensions.enable' },
          callId: 'enable-1',
          args: [{ layer: 'my-layer' }],
          ...(approved ? { approvedCall: { approvalId: 'a1' } } : {}),
        } as never) as Promise<{ block?: { code?: string; reason: string } } | undefined>;

      // Clean local package passes even with unrelated dirty workspace file, and records a verdict.
      expect(await callEnable()).toBeUndefined();
      const verdict = built.runtime.lintVerdict?.currentVerdict('@acme/pkg', 'rev-1', 'stamp-1');
      expect(verdict).toMatchObject({ sourceStamp: 'stamp-1' });
      expect(verdict?.files).toBeGreaterThanOrEqual(1);

      // Out-of-band edit making package dirty blocks even with an empty session queue.
      fs.writeFileSync(path.join(pkgRoot, 'bad-name.ts'), 'export const bad = 1;\n');
      expect(await callEnable()).toMatchObject({ block: { code: 'lint/unresolved' } });

      // Stale build blocks with lint/stale-build even when source is clean.
      fs.rmSync(path.join(pkgRoot, 'bad-name.ts'));
      offered = {
        layer: 'my-layer',
        packages: [
          {
            packageName: '@acme/pkg',
            contentRevision: 'rev-1',
            source: { kind: 'local', root: pkgRoot, buildCurrent: false, sourceStamp: 'stamp-2' },
          },
        ],
      };
      expect(await callEnable()).toMatchObject({ block: { code: 'lint/stale-build' } });

      // Missing source blocks fail-closed.
      offered = {
        layer: 'my-layer',
        packages: [{ packageName: '@acme/pkg', contentRevision: 'rev-1' }],
      };
      expect(await callEnable()).toMatchObject({ block: { code: 'lint/unresolved' } });

      // Unresolvable rules config throws inside checker and blocks fail-closed.
      offered = {
        layer: 'my-layer',
        packages: [
          {
            packageName: '@acme/pkg',
            contentRevision: 'rev-1',
            source: { kind: 'local', root: pkgRoot, buildCurrent: true, sourceStamp: 'stamp-2' },
          },
        ],
      };
      fs.writeFileSync(path.join(pkgRoot, 'po-lint.config.yaml'), 'root: true\nplugins: [nonexistent-plugin-xyz]\n');
      expect(await callEnable()).toMatchObject({ block: { code: 'lint/unresolved' } });

      // Rules change while a clean card is pending blocks the approved replay.
      writePkgConfig('off');
      fs.writeFileSync(path.join(pkgRoot, 'bad-name.ts'), 'export const bad = 1;\n');
      expect(await callEnable()).toBeUndefined();
      writePkgConfig('error');
      expect(await callEnable(true)).toMatchObject({ block: { code: 'lint/unresolved' } });
    } finally {
      fs.rmSync(pkgRoot, { recursive: true, force: true });
    }
  });
});

describe('delegated reviewer policy', () => {
  const gemini = 'google/gemini-3.6-flash';
  const haiku = 'anthropic/claude-haiku-4-5';
  const luna = 'openai-codex/gpt-6-luna';
  const astra = 'openai-codex/gpt-6.3-astra';
  const review = 'custom/reviewer';
  const nested = 'packages/services/demo';
  async function configured() {
    fs.mkdirSync(path.join(root, '.po'));
    fs.writeFileSync(
      path.join(root, '.po/presets.yaml'),
      `layers:
  coding:
    packages:
      - name: '@agimon-ai/po-lint'
        config: {reviewModel: [missing/first, '${luna}:medium']}`,
    );
    fs.appendFileSync(
      path.join(root, 'po-lint.config.yaml'),
      `llm:
  providers:
    - {model: gemini-3.6-flash-medium, timeout: 180000}
    - {model: claude-haiku-4-5-20251001}
`,
    );
    fs.mkdirSync(path.join(root, nested), { recursive: true });
    fs.writeFileSync(path.join(root, nested, 'a.ts'), 'export const a = 1;');
    const config = createPoConfigService({
      settings: parsePoConfig(
        `review: {model: ${review}, timeoutMs: 5000}\nsubagents: {model: ${astra}, thinking: low}`,
        'config.yaml',
      ),
      requiresRelaunch: false,
      harness: {
        root,
        preset: 'dev',
        layers: ['coding'],
        domains: [],
        profileEnvironment: {},
        skillDirectories: [],
        agentDirectories: [],
        additionalDirectories: [],
        childExtensions: [],
        pluginDirectories: [],
        allowProtectedWrites: false,
        agents: false,
        mcp: false,
      },
    });
    const reviewConfig = createReviewConfigService({
      fs: createNodePlatform().env(root),
      path: testPath,
      environment: {},
      homeDirectory: home,
      getConfigService: () => config,
    });
    const built = await fixture({ reviewConfig, snapshot: config.getSnapshot() });
    const getAvailableModels = vi.fn(async () =>
      catalog.map((name) => {
        const [provider, id] = name.split('/');
        return { provider, id };
      }),
    );
    let catalog = [gemini, haiku, luna, astra];
    Object.assign(built.options.execution, { getAvailableModels });
    const check = (files = ['a.ts']) => built.runtime.check({ files, mode: 'full' }, built.options.signal);
    return {
      ...built,
      check,
      getAvailableModels,
      available: (models: string[]) => {
        catalog = models;
      },
    };
  }
  it('selects the first authenticated candidate across all tiers, updating both caches on live changes', async () => {
    const built = await configured();
    await built.runtime.observeChanges(['a.ts']);
    const fingerprints = new Set<string>();
    for (const [models, winner] of [
      [[gemini, haiku, luna, astra], `${gemini}:medium`],
      [[haiku, luna, astra], haiku],
      [[luna, astra], `${luna}:medium`],
      [[review, astra], review],
      [[astra], `${astra}:low`],
      [[], undefined],
    ] as const) {
      built.available([...models]);
      await built.check();
      expect(built.request.mock.calls.at(-1)?.[0].model).toBe(winner);
      fingerprints.add(built.runtime.status().files[0].configFingerprint);
    }
    expect(fingerprints.size).toBe(6);
    await built.check();
    expect(built.request).toHaveBeenCalledTimes(6);
    fs.appendFileSync(path.join(root, 'po-lint.config.yaml'), '    - {model: missing}\n');
    await built.check();
    expect(built.request).toHaveBeenCalledTimes(7);
    built.dropReviewAgent();
    expect((await built.check()).degradedReason).toContain('Review agent unavailable');
  });
  it('inherits, replaces and clears nested providers independently in a mixed check', async () => {
    const built = await configured();
    const file = `${nested}/a.ts`;
    const policy = path.join(root, nested, 'po-lint.config.yaml');
    fs.writeFileSync(policy, 'ignore: []');
    await built.check([file]);
    expect(built.request.mock.calls.at(-1)?.[0]).toMatchObject({ model: `${gemini}:medium`, timeoutMs: 180000 });
    fs.writeFileSync(policy, `llm: {providers: [{model: ${haiku}, timeout: 900000}]}`);
    await built.check(['a.ts', file]);
    // Concurrent policies may dispatch in either order. Assert each file's policy instead.
    expect(built.request).toHaveBeenCalledTimes(3);
    expect(built.request.mock.calls.slice(-2).map(([r]) => [r.model, r.timeoutMs, r.prompt.includes(file)])).toEqual(
      expect.arrayContaining([
        [`${gemini}:medium`, 180000, false],
        [haiku, 600000, true],
      ]),
    );
    fs.writeFileSync(policy, 'llm: {providers: []}');
    await built.check([file]);
    expect(built.request.mock.calls.at(-1)?.[0]).toMatchObject({ model: `${luna}:medium`, timeoutMs: 5000 });
  });
  it('resolves the reviewer once per directory while collecting a notification and reselects at settle', async () => {
    const built = await configured();
    const files = ['a.ts', 'also.ts', './also.ts'];
    fs.writeFileSync(path.join(root, 'also.ts'), 'export const also = 1;');
    await built.runtime.observeChanges(files);
    expect(built.getAvailableModels).toHaveBeenCalledTimes(1);
    await built.runtime.reviewPending(built.options.signal);
    expect(built.getAvailableModels).toHaveBeenCalledTimes(2);
    expect(built.request).toHaveBeenCalledTimes(1);
    expect(built.runtime.status().files).toHaveLength(2);
  });

  it('reselects at settle and never installs a 120s outer deadline on a 180s review', async () => {
    const built = await configured();
    for (const mode of ['preflight', 'rules'] as const)
      await built.runtime.check({ files: ['a.ts'], mode }, built.options.signal);
    expect(built.getAvailableModels).not.toHaveBeenCalled();
    built.available([astra]);
    await built.runtime.observeChanges(['a.ts']);
    built.available([gemini]);
    const timer = vi.spyOn(AbortSignal, 'timeout');
    try {
      await built.runtime.reviewPending(built.options.signal);
      await built.check(['b.ts']);
      expect(built.request.mock.calls.map(([r]) => [r.model, r.timeoutMs])).toEqual(
        Array(2).fill([`${gemini}:medium`, 180000]),
      );
      expect(timer).toHaveBeenCalledWith(180000);
      expect(timer).not.toHaveBeenCalledWith(120000);
    } finally {
      timer.mockRestore();
    }
  });
});
