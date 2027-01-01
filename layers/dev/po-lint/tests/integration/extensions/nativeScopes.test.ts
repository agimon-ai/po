import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { PO_CONFIG_CONTRACT, PO_REVIEW_CONFIG_CONTRACT, type IPoConfigService } from '@agimon-ai/po-config';
import { PO_CODEMODE_CONTRACT, type PoCodemodeNamespace, type PoCodemodeService } from '@agimon-ai/po-core/codemode';
import {
  PoHeadlessHost,
  type PoHeadlessActivity,
  type PoHeadlessExecutionContext,
  type PoHeadlessHostService,
  type PoHeadlessHook,
  type PoHeadlessResource,
} from '@agimon-ai/po-core/headless';
import { PO_LINT_VERDICT_CONTRACT } from '@agimon-ai/po-core/lintVerdict';
import type { PoApi, PoApiContext } from '@agimon-ai/po-core/packageApi';
import { PO_REVIEW_ACTIVITY_CONTRACT, type ReviewerRegistration } from '@agimon-ai/po-core/review';
import {
  createHostServicesRegistry,
  PO_HOST_SERVICES_CONTRACT,
  PoServerScope,
  type PoServerHostService,
} from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { PO_REVIEW_SETTINGS_REGISTRY_CONTRACT } from '@agimon-ai/po-review/reviewSettings';
import {
  PO_DELEGATION_FINISHED_EVENT,
  PO_DELEGATION_CONTRACT,
  type DelegationRequest,
  type PoDelegationService,
} from '@agimon-ai/po-session/delegation';
import { Logger, References, Tracer } from 'effect';
import { expect, it, vi } from 'vitest';

import { serverPlugin } from '../../../generated/server';
import { FILE_EDIT_CHANGES_CONTRACT, LINT_LIMITER_CONTRACT, LINT_STATE_CONTRACT } from '../../../src/schemas/contracts';

it.each([true, false])('composes session review with global install %s', async (installGlobal) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'po-vibe-scopes-'));
  const root = await PoServerScope.open('host');
  const namespaces: PoCodemodeNamespace[] = [];
  const hooks: PoHeadlessHook[] = [];
  const resources: PoHeadlessResource[] = [];
  const disposeNamespace = vi.fn();
  const disposeHook = vi.fn();
  const channels: string[] = [];
  const apis: PoApi[] = [];
  const published: { type: string; sessionId: string; payload: unknown }[] = [];
  const directEvents = {
    publish: (type: string, sessionId: string, payload: unknown) => published.push({ type, sessionId, payload }),
    subscribe: () => () => undefined,
  };
  const host = (scope: 'host' | 'workspace' | 'session') =>
    ({
      scope,
      context: { cwd: directory, workspaceRoot: directory, homeDirectory: directory, environment: {}, directEvents },
      registerChannel: (channel: { frameType: string }) => {
        channels.push(channel.frameType);
        return { mounted: true, dispose: () => undefined };
      },
      registerApi: (api: PoApi) => {
        apis.push(api);
        return { mounted: true, dispose: () => undefined };
      },
      registerMethod: () => ({ mounted: true, dispose: () => undefined }),
      mounted: () => [],
      mountedChannels: () => [],
    }) as unknown as PoServerHostService;
  const logs = vi.fn();
  const platform = {
    ...createNodePlatform({ homeDirectory: directory }),
    telemetry: {
      minimumLogLevel: 'debug' as const,
      logger: Logger.make(({ message, fiber }) => logs(message, fiber.getRef(References.CurrentLogAnnotations))),
      tracer: Tracer.nativeTracer,
      endpointSource: 'none' as const,
      flush: async () => undefined,
    },
  };
  try {
    await mkdir(path.join(directory, 'src'), { recursive: true });
    await writeFile(path.join(directory, 'src/example.ts'), 'export const example = 1;');
    await writeFile(
      path.join(directory, 'po-lint.config.yaml'),
      'root: true\nplugins: [core]\nrules:\n  prefer-strict-types: error\npatterns:\n  examples:\n    includes: ["src/*.ts"]\n    description: Example guidance\n',
    );
    const globalHost = host('host');
    const registry = createHostServicesRegistry({
      identify: (owner) => owner.scope,
      rank: (owner) => (owner === 'host' ? 0 : 1),
      open: async () => ({
        scope: root.service(),
        host: globalHost,
        provide: (contract, value) => root.bind(contract, value),
        dispose: async () => undefined,
      }),
      onNotice: (message) => {
        throw new Error(message);
      },
    });
    await root.serve({ host: globalHost, platform });
    await root.bind(PO_HOST_SERVICES_CONTRACT, registry);
    if (installGlobal) await root.install([serverPlugin]);
    const workspace = await PoServerScope.open('workspace', root);
    await workspace.serve({ host: host('workspace'), platform });
    await workspace.install([serverPlugin]);
    await registry.reconcile();
    expect(root.resolve(LINT_LIMITER_CONTRACT)).toBeDefined();
    expect(registry.owner('@agimon-ai/po-lint')).toBe(installGlobal ? 'host' : 'workspace');
    expect(workspace.resolve(LINT_STATE_CONTRACT)).toBeDefined();
    const unregister = vi.fn();
    const register = vi.fn(() => unregister);
    const withdrawRegistry = await root.bind(PO_REVIEW_SETTINGS_REGISTRY_CONTRACT, {
      register,
      registryRevision: 0,
      snapshot: () => [],
      lookup: () => undefined,
    });
    expect(register).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: 'code', maxModels: 3, selection: 'multiple', defaultEnabled: true }),
    );
    await withdrawRegistry();
    expect(unregister).toHaveBeenCalledOnce();
    const session = await PoServerScope.open('session', workspace);
    // Serving binds po/fs rooted at the host context's cwd, the review workspace.
    await session.serve({ host: host('session'), platform });
    await session.bind(PO_CONFIG_CONTRACT, {
      getSnapshot: () => ({ harness: { root: '', layers: [] } }),
    } as unknown as IPoConfigService);
    await session.bind(PO_REVIEW_CONFIG_CONTRACT, {
      resolveFeature: () => ({ enabled: true, models: [], enabledOrigin: 'default', modelsOrigin: 'default' }),
      resolve: async () => ({
        identity: 'test-policy',
        candidates: [{ model: 'provider/reviewer:medium', timeoutMs: 180000 }],
      }),
      dispose: vi.fn(),
    });
    await session.bind(PO_CODEMODE_CONTRACT, {
      register: (_source: string, namespace: PoCodemodeNamespace) => {
        namespaces.push(namespace);
        return { dispose: disposeNamespace };
      },
    } as unknown as PoCodemodeService);
    const delegated: DelegationRequest[] = [];
    // Finished on the session scope, so the reply has to cross real server scope event wiring.
    await session.bind(PO_DELEGATION_CONTRACT, {
      sessionId: 'test-session',
      generation: 'test',
      request: async (request: DelegationRequest) => {
        delegated.push(request);
        session.emit(PO_DELEGATION_FINISHED_EVENT, {
          requestId: request.requestId,
          runId: 'run',
          status: 'completed',
          output: 'Reviewed. {"violations": []}',
        });
      },
      cancel: vi.fn(),
    } as PoDelegationService);
    const execution = {
      sessionId: 'test-session',
      cwd: directory,
      repoRoot: directory,
      getAvailableModels: async () => [{ provider: 'provider', id: 'reviewer' }],
      environment: {},
      session: {
        entries: async () => [],
        appendCustomEntry: vi.fn(async () => undefined),
        onAdmissionReady: vi.fn(() => vi.fn()),
      },
    } as unknown as PoHeadlessExecutionContext;
    const agent = {
      context: execution,
      forOwner: () => agent,
      registerActivity: (activity: PoHeadlessActivity) => {
        // A session API mounts through an agent activity, as a live session starts it.
        if (activity.name.startsWith('api:')) void activity.start(execution);
        return { dispose: vi.fn() };
      },
      assertActive: vi.fn(),
      registerHook: (hook: PoHeadlessHook) => {
        hooks.push(hook);
        return { dispose: disposeHook };
      },
      registerResource: (resource: PoHeadlessResource) => {
        resources.push(resource);
        return { dispose: vi.fn() };
      },
    } as unknown as PoHeadlessHostService;
    await session.bind(PoHeadlessHost, agent);
    const registeredReviewers: ReviewerRegistration[] = [];
    const disposeReviewer = vi.fn();
    await session.bind(PO_REVIEW_ACTIVITY_CONTRACT, {
      register: (reviewer) => {
        registeredReviewers.push(reviewer);
        return { dispose: disposeReviewer };
      },
      beginRound: vi.fn(async () => ({ deliver: [], escalate: [], capped: false })),
      delivered: vi.fn(async () => {}),
      released: vi.fn(async () => {}),
      openEscalation: vi.fn(async () => 'esc-1'),
      resolve: vi.fn(async () => {}),
      view: vi.fn(async () => ({
        sessionId: 'test-session',
        reviewers: [],
        escalations: [],
        accepted: [],
        totals: { handled: 0, suggestions: 0, needsYou: 0 },
        updatedAt: Date.now(),
      })),
    });
    await session.install([serverPlugin]);
    expect(registeredReviewers).toEqual([expect.objectContaining({ id: 'code', label: 'Code', escalateAfter: 3 })]);
    await expect(registeredReviewers[0]!.snapshot()).resolves.toMatchObject({
      reviewerId: 'code',
      state: 'clean',
      findings: [],
    });
    // A session-only replacement conflicts with the still-running ancestor build.
    const failures: unknown[] = [];
    await session.install([{ ...serverPlugin }], {
      onNotice: () => undefined,
      onPackageFailed: (failure) => failures.push(failure),
    });
    expect(failures).toMatchObject([{ packageName: serverPlugin.name, previous: 'restored' }]);
    expect(disposeNamespace).not.toHaveBeenCalled();
    expect(namespaces.map((namespace) => namespace.name)).toEqual(['lint']);
    expect(namespaces[0]!.declarations).toContain('appliedRules?: LintAppliedRule[]');
    expect(hooks.map((hook) => hook.event)).toEqual(
      expect.arrayContaining(['operation_after', 'agent_settled', 'session_shutdown']),
    );
    expect(resources.map((resource) => resource.name).sort()).toEqual(['codemode-how-to-lint', 'help-how-to-lint']);
    const signal = new AbortController().signal;
    // po-lint provides po/lint-verdict (generic operation review moved to @agimon-ai/po-review).
    const lintVerdict = session.resolve(PO_LINT_VERDICT_CONTRACT)!;
    expect(lintVerdict).toBeDefined();
    expect(lintVerdict.sessionId).toBe(execution.sessionId);
    expect(lintVerdict.currentVerdict('@acme/pkg', 'rev-1', 'stamp-1')).toBeUndefined();
    const members = namespaces[0]!.bind({ sessionId: execution.sessionId, signal, onDispose: vi.fn() });
    const check = members.check as (input: {
      files: string[];
      mode: string;
    }) => Promise<{ filesReviewed: string[]; degraded?: boolean }>;
    const result = await check({ files: ['src/example.ts'], mode: 'full' });
    expect(result.filesReviewed).toEqual([await realpath(path.join(directory, 'src/example.ts'))]);
    expect(result.degraded).not.toBe(true);
    expect(delegated).toEqual([
      expect.objectContaining({
        inlineAgent: expect.any(Object),
        internal: true,
        model: 'provider/reviewer:medium',
        timeoutMs: 180000,
      }),
    ]);
    // The cockpit half: the hub channel mounts, the session publishes its view, the route reaches the runtime.
    expect(channels).toContain('lint_review');
    await vi.waitFor(() =>
      expect(published.at(-1)).toMatchObject({
        type: 'lint_review',
        sessionId: 'test-session',
        // The session never edited this file, so checking it leaves the review list empty.
        payload: { reviewer: 'available', reviewed: 0 },
      }),
    );
    const api = apis.find((item) => item.basePath === 'lint');
    expect(api).toBeDefined();
    const handler = api!.start({ scope: 'session', sessionId: 'test-session' } as PoApiContext);
    const post = async (body: unknown) => {
      const response = await handler.fetch(
        new Request('http://host/requests', { method: 'POST', body: JSON.stringify(body) }),
      );
      // An unread body keeps its lease on this generation, which would hold the uninstall below for its full drain.
      await response.text();
      return response;
    };
    logs.mockImplementationOnce(() => {
      throw new Error('Logger unavailable');
    });
    expect((await post({ kind: 'fix', keys: ['gone'] })).status).toBe(409);
    expect((await post({ kind: 'delete', keys: ['gone'] })).status).toBe(400);
    await vi.waitFor(() =>
      expect(logs.mock.calls).toEqual(Array.from({ length: 2 }, () => [['po_lint.request_finished'], {}])),
    );
    // Optional scan service can arrive after lint, and its subscription follows lint reload lifetime.
    const subscribers = new Set<(paths: readonly string[]) => Promise<void>>();
    const unsubscribe = vi.fn();
    const flush = vi.fn(async () => {
      for (const listener of subscribers) await listener(['src/feed.ts']);
    });
    await session.bind(FILE_EDIT_CHANGES_CONTRACT, {
      sessionId: execution.sessionId,
      subscribe(listener: (paths: readonly string[]) => Promise<void>) {
        subscribers.add(listener);
        return () => {
          subscribers.delete(listener);
          unsubscribe();
        };
      },
      flush,
    });
    await writeFile(path.join(directory, 'src/feed.ts'), 'export const feed = 1;');
    await vi.waitFor(() => expect(subscribers.size).toBe(1));
    const settled = hooks.find((hook) => hook.event === 'agent_settled')!;
    await settled.handle({}, execution);
    // The settled hook starts the review in the background.
    await vi.waitFor(() => expect(delegated).toHaveLength(2));
    // Wait for the background review to finish before replacing its scope.
    await vi.waitFor(() => expect(published.at(-1)).toMatchObject({ payload: { reviewed: 1, reviewing: [] } }));
    expect(flush).toHaveBeenCalledOnce();
    // A new plugin object models the replacement build returned by a live reload.
    const replacement = { ...serverPlugin };
    // Detach dependents before replacing their limiter to avoid restarting the stale generation.
    await session.uninstall([serverPlugin.name]);
    await workspace.uninstall([serverPlugin.name]);
    // One build must span the complete scope chain, including the optional host install.
    if (installGlobal) expect(await root.install([replacement])).toContain(serverPlugin.name);
    expect(await workspace.install([replacement])).toContain(serverPlugin.name);
    await registry.reconcile();
    expect(await session.install([replacement])).toContain(serverPlugin.name);
    expect(disposeNamespace).toHaveBeenCalledOnce();
    expect(disposeReviewer).toHaveBeenCalledOnce();
    expect(registeredReviewers).toHaveLength(2);
    expect(namespaces).toHaveLength(2);
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(subscribers.size).toBe(1);
    const reloaded = namespaces[1]!.bind({ sessionId: execution.sessionId, signal, onDispose: vi.fn() });
    const patterns = reloaded.patterns as (input: { files: string[] }) => Promise<Record<string, unknown>>;
    const files = ['src/example.ts'];
    await expect(patterns({ files })).resolves.toMatchObject({
      [result.filesReviewed[0]!]: [expect.objectContaining({ description: 'Example guidance' })],
    });
    await expect((reloaded.check as typeof check)({ files, mode: 'preflight' })).resolves.toMatchObject({
      filesReviewed: result.filesReviewed,
      violations: [],
    });
    await session.dispose();
    expect(disposeNamespace).toHaveBeenCalledTimes(2);
    expect(disposeReviewer).toHaveBeenCalledTimes(2);
    expect(unsubscribe).toHaveBeenCalledTimes(2);
    expect(subscribers.size).toBe(0);
    expect(disposeHook).toHaveBeenCalledTimes(hooks.length);
  } finally {
    await root.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});
