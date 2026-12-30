import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { PO_CONFIG_CONTRACT, PO_REVIEW_CONFIG_CONTRACT, type IPoConfigService } from '@agimon-ai/po-config';
import { createModelPromptService } from '@agimon-ai/po-config/modelPrompts';
import { PO_CODEMODE_CONTRACT, type PoCodemodeNamespace, type PoCodemodeService } from '@agimon-ai/po-core/codemode';
import {
  PoHeadlessHost,
  type PoHeadlessExecutionContext,
  type PoHeadlessHook,
  type PoHeadlessHostService,
} from '@agimon-ai/po-core/headless';
import { PO_LINT_REVIEW_CONTRACT } from '@agimon-ai/po-core/lintReview';
import { PO_MODEL_PROMPTS_CONTRACT } from '@agimon-ai/po-core/modelPrompts';
import { PO_OPERATION_REVIEWERS_CONTRACT } from '@agimon-ai/po-core/operationHook';
import { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { PO_REVIEW_ACTIVITY_CONTRACT, PO_REVIEW_CONTRACT, type ReviewRequest } from '@agimon-ai/po-core/review';
import { PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect, Exit, Layer, Logger, References, Tracer } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { serverPlugin } from '../../../generated/server';
import { PO_CODE_LINT_PROVIDER_QUERY } from '../../../src/schemas/codeLint';
import { PO_REVIEW_GUARD_CONTRACT } from '../../../src/schemas/reviewGuard';

const tempDirs: string[] = [];
const sessionScopes: PoServerScope[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (sessionScopes.length > 0) await sessionScopes.pop()!.dispose();
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function mountSession(
  cwd: string,
  {
    execution,
    platform = createNodePlatform(),
    plugin = serverPlugin,
    onNotice = vi.fn(),
    directEvents,
  }: {
    execution?: Partial<PoHeadlessExecutionContext>;
    platform?: ReturnType<typeof createNodePlatform>;
    plugin?: typeof serverPlugin;
    onNotice?: ReturnType<typeof vi.fn>;
    directEvents?: { publish: (type: string, sessionId: string, payload: unknown) => void };
  } = {},
) {
  // A session scope served at cwd binds po/fs to the Node platform there.
  const logs = vi.fn();
  const scope = await PoServerScope.open('session');
  sessionScopes.push(scope);
  await scope.serve({
    host: {
      scope: 'session',
      context: { scope: 'session', cwd, homeDirectory: cwd, onNotice, ...(directEvents ? { directEvents } : {}) },
      registerApi: () => ({ mounted: true, dispose: () => undefined }),
      registerChannel: () => ({ mounted: true, dispose: () => undefined }),
    } as unknown as PoServerHostService,
    platform: {
      ...platform,
      telemetry: {
        logger: Logger.make(({ message, fiber }) => logs(message, fiber.getRef(References.CurrentLogAnnotations))),
        tracer: Tracer.nativeTracer,
        minimumLogLevel: 'debug',
        endpointSource: 'none' as const,
        flush: async () => undefined,
      },
    },
  });
  const registeredNamespaces: { owner: string; ns: PoCodemodeNamespace }[] = [];
  const disposeNamespace = vi.fn();
  await scope.bind(PO_CODEMODE_CONTRACT, {
    register: (owner: string, ns: PoCodemodeNamespace) => {
      registeredNamespaces.push({ owner, ns });
      return { dispose: disposeNamespace };
    },
  } as unknown as PoCodemodeService);
  await scope.bind(
    PO_MODEL_PROMPTS_CONTRACT,
    createModelPromptService({
      layers: { read: async () => ({}), write: async () => undefined } as never,
      writable: true,
    }),
  );

  const hooks: PoHeadlessHook[] = [];
  // Tools, resources and activities register as no-ops; hooks are kept to drive session_start.
  const registration = () => ({ dispose: () => undefined });
  const agent = new Proxy(
    {
      context: { sessionId: 'sess-1', cwd, environment: {}, session: {}, ...execution },
      registerHook: (hook: PoHeadlessHook) => {
        hooks.push(hook);
        return registration();
      },
    },
    { get: (target, key) => (key in target ? Reflect.get(target, key) : registration) },
  );
  await scope.bind(PoHeadlessHost, agent as unknown as PoHeadlessHostService);
  expect(await scope.install([plugin])).toEqual([plugin.name]);
  return { scope, hooks, logs, onNotice, registeredNamespaces, disposeNamespace };
}

async function makeWorkspace() {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'po-review-scope-'));
  tempDirs.push(cwd);
  return cwd;
}

function bindHarness(scope: PoServerScope, root: string) {
  return scope.bind(PO_CONFIG_CONTRACT, {
    getSnapshot: () => ({ harness: { root, layers: [] }, settings: { review: { fallback: 'configured' } } }),
  } as unknown as IPoConfigService);
}

async function writePresets(root: string, model: string) {
  const presetPath = path.join(root, '.po', 'presets.yaml');
  await fs.mkdir(path.dirname(presetPath), { recursive: true });
  await fs.writeFile(
    presetPath,
    `
default:
  packages:
    - name: '@agimon-ai/po-lint'
      config: { reviewModel: '${model}', reviewTimeoutMs: 60000 }
`,
  );
  return presetPath;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function delayPresets(cwd: string, presetPath: string) {
  const platform = createNodePlatform();
  const env = platform.env(cwd);
  const readTextFile = env.readTextFile.bind(env);
  const entered = deferred<AbortSignal>();
  const finish = deferred<void>();
  vi.spyOn(env, 'readTextFile').mockImplementation(async (file, context) => {
    const result = await readTextFile(file, context);
    if (file === presetPath) {
      entered.resolve(context.abortSignal!);
      await finish.promise; // Deliberately ignore abort after acquiring the old file contents.
    }
    return result;
  });
  return { platform: { ...platform, env: () => env }, entered: entered.promise, finish };
}

const modelRequest: ReviewRequest = {
  subject: 'msg.send',
  phase: 'before',
  facts: {},
  content: { text: 'Fixture draft' },
  rules: [{ id: 'fixture', prose: 'Be kind.', severity: 'warn' }],
};

function modelRuntime() {
  const complete = vi.fn(async (_model: string) => ({
    toolCalls: [{ id: 'result', name: 'return_result', arguments: { findings: [] } }],
    usage: { totalTokens: 1 },
  }));
  const available = vi.fn(() => true);
  const getAvailableModels = vi.fn(async () => [{ provider: 'fixture', id: 'catalog' }]);
  return {
    complete,
    available,
    getAvailableModels,
    execution: { toolCompletion: { complete }, textCompletion: { available, complete: vi.fn() }, getAvailableModels },
  };
}

describe('po-review native session scope', () => {
  it('resets the runaway cap only on a plain durable person message', async () => {
    const readEntriesById = vi
      .fn()
      .mockResolvedValueOnce([{ durableKind: 'po.entry' }])
      .mockResolvedValueOnce([{ durableKind: 'pi.user' }]);
    const { scope, hooks } = await mountSession(await makeWorkspace(), {
      execution: { session: { readEntriesById } as unknown as PoHeadlessExecutionContext['session'] },
    });
    const activity = scope.resolve(PO_REVIEW_ACTIVITY_CONTRACT)!;
    const messageEnd = hooks.find((h) => h.event === 'message_end' && h.name === 'review-reset-runaway-cap')!
      .handle as (event: unknown) => Promise<void>;
    for (let index = 0; index < 6; index++) {
      const ticket = await activity.beginRound('story', ['f' + String(index)]);
      await activity.delivered(ticket.roundId!);
    }
    expect((await activity.beginRound('story', ['next'])).capped).toBe(true);
    // A cockpit request entry has no humanAuthor, so it does not reset the cap.
    await messageEnd({ entryId: '1', message: { role: 'user' } });
    expect((await activity.beginRound('story', ['next'])).capped).toBe(true);
    await messageEnd({ entryId: '2', message: { role: 'user' } });
    expect((await activity.beginRound('story', ['next'])).capped).toBe(false);
  });

  it('provides po/review, compatibility alias po/lint-review, review namespace, and code-lint migration notice', async () => {
    const cwd = await makeWorkspace();
    await fs.writeFile(
      path.join(cwd, 'po-lint.config.yaml'),
      `
plugins:
  - ./broken.mjs
reviews:
  check-msg:
    match: { subject: msg.send }
    severity: warn
    before: Be kind.
`,
      'utf8',
    );

    const { scope, hooks, logs, registeredNamespaces, disposeNamespace } = await mountSession(cwd);

    const review = scope.resolve(PO_REVIEW_CONTRACT);
    const lintAlias = scope.resolve(PO_LINT_REVIEW_CONTRACT);
    expect(scope.resolve(PO_REVIEW_ACTIVITY_CONTRACT)).toBeDefined();
    expect(review).toBeDefined();
    expect(lintAlias).toBeDefined();
    expect(review?.sessionId).toBe('sess-1');
    expect(lintAlias?.sessionId).toBe('sess-1');
    expect(registeredNamespaces.map((r) => `${r.owner}:${r.ns.name}`)).toEqual(['@agimon-ai/po-review:review']);
    // Operation hooks receive the same services as event.review and event.lint.
    expect(scope.resolve(PO_OPERATION_REVIEWERS_CONTRACT)).toEqual({ review, lint: lintAlias });

    const matched = await review!.matchRules({ subject: 'msg.send', phase: 'before', facts: {} });
    expect(matched.rules.map((r) => r.id)).toEqual(['check-msg']);
    await expect(
      review!.review(
        { subject: 'private.fixture', phase: 'before', facts: {}, content: { text: 'private text' } },
        new AbortController().signal,
      ),
    ).resolves.toMatchObject({ status: 'not-applicable', findings: [] });
    expect(logs).toHaveBeenCalledExactlyOnceWith(['review.finished'], {});

    // session_start notice fires when no code-lint provider answers and code-lint keys exist
    const startHook = hooks.find((h) => h.event === 'session_start');
    expect(startHook).toBeDefined();
    const start = startHook!.handle as (
      event: { type: 'session_start' },
      context: { signal: AbortSignal },
    ) => Promise<{ message?: string } | undefined>;
    const context = { signal: new AbortController().signal };
    const notice = await start({ type: 'session_start' }, context);
    expect(notice?.message).toContain('extensions.enable({ layer: "coding" })');

    // Once a code-lint provider answers, as po-lint does, the notice stays silent
    scope.answer(PO_CODE_LINT_PROVIDER_QUERY, () => true);
    const silent = await start({ type: 'session_start' }, context);
    expect(silent).toBeUndefined();

    await scope.dispose();
    expect(disposeNamespace).toHaveBeenCalledTimes(1);
  });

  it('uses live package settings for the first model review and resets them on detach', async () => {
    const cwd = await makeWorkspace();
    const root = path.join(cwd, 'configured');
    const slow = delayPresets(cwd, await writePresets(root, 'fixture/configured'));
    const { execution, complete, available, getAvailableModels } = modelRuntime();
    const { scope } = await mountSession(cwd, { execution, platform: slow.platform });
    const detach = await bindHarness(scope, root);
    const review = scope.resolve(PO_REVIEW_CONTRACT)!;
    const first = review.review(modelRequest, new AbortController().signal);
    await slow.entered;
    await expect(review.matchRules(modelRequest)).resolves.toMatchObject({ rules: [{ id: 'fixture' }] });
    await expect(review.review({ ...modelRequest, rules: [] }, new AbortController().signal)).resolves.toMatchObject({
      status: 'not-applicable',
    });
    expect(complete).not.toHaveBeenCalled();
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    slow.finish.resolve();
    await expect(first).resolves.toMatchObject({ status: 'reviewed', model: 'fixture/configured' });
    expect(timeout).toHaveBeenCalledWith(60_000);

    available.mockImplementation((model?: string) => model === 'fixture/catalog');
    await expect(review.review(modelRequest, new AbortController().signal)).resolves.toMatchObject({
      status: 'unavailable',
    });
    expect(getAvailableModels).not.toHaveBeenCalled();

    await detach();
    timeout.mockClear();
    await expect(review.review(modelRequest, new AbortController().signal)).resolves.toMatchObject({
      status: 'reviewed',
      model: 'fixture/catalog',
    });
    expect(timeout).toHaveBeenCalledWith(45_000);
  });

  it('tracks same-generation snapshot replacement and prioritizes the shared service until detached', async () => {
    const cwd = await makeWorkspace();
    const { execution, complete, getAvailableModels } = modelRuntime();
    const { scope } = await mountSession(cwd, { execution });
    const snapshot = (model: string) => ({ harness: { root: cwd, layers: [] }, settings: { review: { model } } });
    let current = snapshot('fixture/old');
    await scope.bind(PO_CONFIG_CONTRACT, {
      generation: 'same',
      getSnapshot: () => current,
    } as unknown as IPoConfigService);
    const review = scope.resolve(PO_REVIEW_CONTRACT)!;
    const run = () => review.review(modelRequest, new AbortController().signal);
    await expect(run()).resolves.toMatchObject({ model: 'fixture/old' });
    current = snapshot('fixture/new');
    await expect(run()).resolves.toMatchObject({ model: 'fixture/new' });
    const resolve = vi.fn(async () => ({
      identity: 'shared',
      candidates: [{ model: 'openai-codex/gpt-6-luna:medium' }],
    }));
    const detach = await scope.bind(PO_REVIEW_CONFIG_CONTRACT, { resolve, resolveFeature: vi.fn(), dispose: vi.fn() });
    await expect(run()).resolves.toMatchObject({ model: 'openai-codex/gpt-6-luna' });
    expect(resolve).toHaveBeenCalledWith({ directory: cwd, signal: expect.any(AbortSignal) });
    expect(complete).toHaveBeenLastCalledWith(
      'openai-codex/gpt-6-luna',
      expect.objectContaining({ thinkingLevel: 'medium' }),
    );
    await detach();
    await expect(run()).resolves.toMatchObject({ model: 'fixture/new' });
    expect(getAvailableModels).not.toHaveBeenCalled();
  });

  it.each(['success', 'failure'] as const)('ignores a slow superseded config read (%s)', async (settlement) => {
    const cwd = await makeWorkspace();
    const older = path.join(cwd, 'older');
    const newer = path.join(cwd, 'newer');
    const slow = delayPresets(cwd, await writePresets(older, 'fixture/old'));
    await writePresets(newer, 'fixture/new');
    const { execution } = modelRuntime();
    const { scope, onNotice } = await mountSession(cwd, { execution, platform: slow.platform });
    const detach = await bindHarness(scope, older);
    const review = scope.resolve(PO_REVIEW_CONTRACT)!;
    const stale = review.review(modelRequest, new AbortController().signal);
    const readSignal = await slow.entered;
    await detach();
    expect(readSignal.aborted).toBe(true);
    await bindHarness(scope, newer);
    await expect(review.review(modelRequest, new AbortController().signal)).resolves.toMatchObject({
      status: 'reviewed',
      model: 'fixture/new',
    });

    if (settlement === 'success') slow.finish.resolve();
    else slow.finish.reject(new Error('stale config read'));
    await expect(stale).resolves.toMatchObject({ status: 'unavailable' });
    await expect(review.review(modelRequest, new AbortController().signal)).resolves.toMatchObject({
      status: 'reviewed',
      model: 'fixture/new',
    });
    expect(onNotice).not.toHaveBeenCalled();
  });

  it.each(['caller', 'disposal'])('cancels pending config reads on %s cancellation', async (source) => {
    const cwd = await makeWorkspace();
    const slow = delayPresets(cwd, await writePresets(cwd, 'fixture/late'));
    const { execution, complete } = modelRuntime();
    const { scope, onNotice, logs } = await mountSession(cwd, { execution, platform: slow.platform });
    await bindHarness(scope, cwd);
    const review = scope.resolve(PO_REVIEW_CONTRACT)!;
    const caller = new AbortController();
    const waiting = review.review(modelRequest, caller.signal);
    const readSignal = await slow.entered;
    if (source === 'caller') {
      caller.abort(new Error('caller cancelled'));
      await expect(waiting).rejects.toThrow('caller cancelled');
    } else {
      const rejected = expect(waiting).rejects.toThrow();
      await scope.dispose();
      await rejected;
    }
    expect(readSignal.aborted).toBe(true);
    slow.finish.reject(new Error('late after disposal'));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(onNotice).not.toHaveBeenCalled();
    expect(logs).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
  });

  it('drops telemetry beyond 64 buffered verdicts and cancels the consumer on disposal', async () => {
    const cwd = await makeWorkspace();
    const stalled = () => ({ entered: deferred<AbortSignal>(), resume: deferred<void>() });
    let stall = stalled();
    const invoked = vi.fn();
    const intercept = Layer.effect(
      PoInvocation,
      Effect.gen(function* () {
        const host = yield* PoInvocation;
        // Stall host logging without blocking the event loop as a synchronous Logger would.
        const stalledInvocation: typeof host = {
          async runExit(program, options) {
            invoked();
            const current = stall;
            current.entered.resolve(options!.signal!);
            await current.resume.promise;
            if (options?.signal?.aborted) return Exit.interrupt();
            return host.runExit(program, options);
          },
        };
        return stalledInvocation;
      }),
    );
    const session = serverPlugin.session!;
    const plugin = {
      ...serverPlugin,
      session: {
        ...session,
        roots: session.roots.map((root) => ({
          ...root,
          services: root.services.map((service) =>
            Layer.provide(service as Layer.Layer<unknown, unknown, unknown>, intercept),
          ),
        })),
      },
    };
    const { scope, logs } = await mountSession(cwd, { plugin });
    const guard = scope.resolve(PO_REVIEW_GUARD_CONTRACT)!;
    const verdict = () =>
      guard.before({
        owner: 'fixture',
        event: { operation: { kind: 'tool', name: 'msg.send' }, callId: 'fixture', args: [], argsLossy: true },
        subject: 'msg.send',
        target: { key: 'message' },
        facts: {},
        content: { text: 'not telemetry' },
      });

    await expect(verdict()).resolves.toMatchObject({ block: { code: 'review/args-lossy' } });
    await stall.entered.promise;
    for (let i = 0; i < 70; i += 1) {
      await expect(verdict()).resolves.toMatchObject({ block: { code: 'review/args-lossy' } });
    }
    expect(invoked).toHaveBeenCalledTimes(1);
    expect(logs).not.toHaveBeenCalled();
    stall.resume.resolve();
    await vi.waitFor(() => expect(logs).toHaveBeenCalledTimes(65));
    expect(invoked).toHaveBeenCalledTimes(65);
    expect(
      logs.mock.calls.every(
        ([message, annotations]) =>
          JSON.stringify(message) === '["review_guard.verdict"]' && Object.keys(annotations).length === 0,
      ),
    ).toBe(true);

    stall = stalled();
    await verdict();
    const logSignal = await stall.entered.promise;
    await verdict();
    await scope.dispose();
    expect(logSignal.aborted).toBe(true);
    stall.resume.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(invoked).toHaveBeenCalledTimes(66);
    expect(logs).toHaveBeenCalledTimes(65);
  });

  it('ignores Host activation ended when publishing activity after revocation', async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'po-review-activity-fence-'));
    tempDirs.push(cwd);
    let publishError: Error | undefined = new Error('Host activation ended.');
    const publish = vi.fn(() => {
      if (publishError) throw publishError;
    });
    const { scope, logs } = await mountSession(cwd, { directEvents: { publish } });
    const activity = scope.resolve(PO_REVIEW_ACTIVITY_CONTRACT)!;
    await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(1));
    expect(logs).not.toHaveBeenCalledWith('review.activity_failed', expect.anything());

    publishError = new Error('bus offline');
    const registration = activity.register({
      id: 'fixture',
      label: 'Fixture',
      escalateAfter: 'never',
      snapshot: async () => ({
        reviewerId: 'fixture',
        state: 'clean',
        summary: 'Clean',
        findings: [],
        updatedAt: Date.now(),
      }),
      subscribe: () => () => undefined,
    });
    await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(2));
    registration.dispose();
    await vi.waitFor(() =>
      expect(logs).toHaveBeenCalledWith(
        expect.arrayContaining(['review.activity_failed', 'Error: bus offline']),
        expect.anything(),
      ),
    );
  });
});
