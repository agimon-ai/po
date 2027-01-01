import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import {
  PoHeadlessHost,
  PoHeadlessPromptAdmissionError,
  type PoHeadlessHook,
  type PoHeadlessHostService,
} from '@agimon-ai/po-core/headless';
import { PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { PO_WORKFLOW_CONTEXT_CONTRACT } from '@agimon-ai/po-core/workflow';
import { createTestPoDb } from '@agimon-ai/po-db/testing';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { PROFILE_RUNTIME_CONTRACT, PROFILE_ENRICHMENT_SESSION_HOOKS_CONTRACT } from '@agimon-ai/po-profile';
import profilePlugin from '@agimon-ai/po-profile/extensions/server';
import { Effect } from 'effect';
import { expect, it, onTestFinished, vi } from 'vitest';

import type { WakeRoot } from '../../src/services/wakeRoot/type';
import { createWakeSessionState } from '../../src/services/wakeSession';
import { openWakeDeadlines } from '../unit/services/openWakeDeadlines';

const owner = { workspaceId: 'workspace', sessionId: 'session' };
const integration = { provider: 'mail', organizationId: 'org', mailboxId: 'worker', credentialRef: 'ref' };
const browser = { profileName: 'late', allowedOrigins: ['https://example.org'] };
const registration = () => ({ mounted: true, dispose: vi.fn() });

function server(scope: 'host' | 'session', cwd: string): PoServerHostService {
  return {
    scope,
    context: { scope, cwd, ...owner, environment: {}, onNotice: vi.fn() },
    registerApi: registration,
    registerChannel: registration,
    registerMethod: registration,
    mounted: () => [],
    mountedChannels: () => [],
  };
}

it.each(['absent', 'throws', 'timeout', 'late', 'provider outage', 'workflow mismatch'])(
  'reopens a persisted self wake with a fresh profile session: %s',
  async (scenario) => {
    const repoRoot = await mkdtemp(resolve('.wake-profile-'));
    onTestFinished(() => rm(repoRoot, { recursive: true, force: true }));
    const file = join(repoRoot, 'wake.sqlite');
    const previous = await createTestPoDb(file);
    try {
      const store = await openWakeDeadlines(previous);
      await store.plan(owner, { at: 10, profile: 'worker', prompt: 'Check mail', origin: 'agent' });
    } finally {
      await previous.close();
    }
    const db = await createTestPoDb(file);
    onTestFinished(() => db.close());
    const deadlines = await openWakeDeadlines(db);
    const [row] = await deadlines.due(10);
    expect.assert(row);
    await mkdir(join(repoRoot, 'agents/worker'), { recursive: true });
    await writeFile(join(repoRoot, 'agents/worker/profile.md'), '# Worker');
    await mkdir(join(repoRoot, '.po'));
    await writeFile(
      join(repoRoot, '.po/profiles.yaml'),
      JSON.stringify({
        profiles: { worker: { persona: 'agents/worker', integration: { ...integration, secrets: {} } } },
      }),
    );
    const platform = createNodePlatform();
    const host = await PoServerScope.open('host');
    onTestFinished(() => host.dispose());
    await host.serve({ host: server('host', repoRoot), platform });
    await host.install([profilePlugin]);
    const scope = await PoServerScope.open('session', host);
    onTestFinished(() => scope.dispose());
    await scope.serve({ host: server('session', repoRoot), platform });
    let guard!: PoHeadlessHook<'before_agent_start'>;
    const dispatch = vi.fn();
    let available = false;
    const enrich = vi.fn(() => {
      if (scenario === 'throws') throw new Error('Browser offline');
      if (scenario === 'timeout') return new Promise<never>(() => {});
      return available ? { browser } : undefined;
    });
    const admitMessage = vi.fn(async () => {
      expect(enrich).not.toHaveBeenCalled();
      available = scenario === 'late';
      await guard.handle({}, agent.context);
      dispatch(runtime.readApplied?.()?.browser);
      return { settled: Promise.resolve() };
    });
    const agent = {
      context: {
        cwd: repoRoot,
        repoRoot,
        ...owner,
        environment: { HOME: join(repoRoot, 'home') },
        client: { notify: vi.fn() },
        selection: { preset: 'copilot', activeLayers: [], domains: [], state: {}, profile: 'worker' },
        session: {
          entries: () => [],
          customSnapshot: async () => ({ available: true }),
          appendCustomEntry: vi.fn(async () => undefined),
          admitMessage,
        },
      },
      registerHook(hook: PoHeadlessHook) {
        if (hook.event === 'before_agent_start') guard = hook as PoHeadlessHook<'before_agent_start'>;
        return registration();
      },
      registerCommand: registration,
      registerResource: registration,
      registerActivity: registration,
      registerInitialSelectionResolver: () => vi.fn(),
      subscribeSelection: () => vi.fn(),
    } as unknown as PoHeadlessHostService;
    await scope.bind(PoHeadlessHost, agent);
    await scope.install([profilePlugin]);
    const runtime = scope.resolve(PROFILE_RUNTIME_CONTRACT)!;
    const hook = scope.resolve(PROFILE_ENRICHMENT_SESSION_HOOKS_CONTRACT)!.register({ id: 'test.browser', enrich });
    onTestFinished(() => hook.dispose());
    await runtime.select('worker');
    if (scenario !== 'provider outage') {
      await runtime.attachProvider('mail', async () => ({ resolveSecret: vi.fn(), dispose: vi.fn() }));
    }
    if (scenario === 'workflow mismatch') {
      await scope.bind(PO_WORKFLOW_CONTEXT_CONTRACT, {
        identity: {
          kind: 'profile',
          profile: 'worker',
          provider: { ...integration, mailboxId: 'other' },
          scope: { workspaceId: owner.workspaceId, product: 'product', revision: '1' },
          definitionRevision: '1',
          roles: ['writer'],
          ref: 'stable-ref',
          contentDigest: 'a'.repeat(64),
          policyDigest: 'b'.repeat(64),
        },
      } as never);
    }
    let due: Parameters<WakeRoot['attach']>[2];
    const root: WakeRoot = {
      trustedAssistantSession: () => ({}),
      watch: () => vi.fn(),
      attach: (_id, _recover, deliver) => {
        due = deliver;
        return vi.fn();
      },
      readExecutionState: async () => ({
        isIdle: true,
        hasPendingMessages: false,
        awaitingInput: false,
        pendingApprovalCount: 0,
      }),
      evaluator: async () => ({ enabled: false, steeringPacketEnabled: false }),
      planner: async () => ({}),
      schedule: vi.fn(),
      cancel: vi.fn(),
      sessionChanged: vi.fn(),
      wakeSoon: vi.fn(),
      planned: vi.fn(),
      plan: vi.fn(),
      dropModelPlan: vi.fn(),
      deadlines: vi.fn(),
      setPlanner: vi.fn(),
      setEvaluator: vi.fn(),
    };
    const state = createWakeSessionState(agent, root, owner, Date.now, { runExit: Effect.runPromiseExit });
    onTestFinished(() => state.onDispose());
    for (const service of state.services) {
      const cleanup = service(scope);
      if (cleanup) onTestFinished(cleanup);
    }
    expect(runtime.readSelection().integration).toMatchObject(integration);
    expect(enrich).not.toHaveBeenCalled();
    const delivery = due!(row, () => deadlines.current(row));
    if (scenario === 'provider outage' || scenario === 'workflow mismatch') {
      if (scenario === 'provider outage') await expect(delivery).rejects.toThrow(/Wake profile provider readiness/);
      else await expect(delivery).rejects.toBeInstanceOf(PoHeadlessPromptAdmissionError);
      expect(admitMessage).toHaveBeenCalledTimes(scenario === 'provider outage' ? 0 : 1);
      expect(dispatch).not.toHaveBeenCalled();
      expect(enrich).not.toHaveBeenCalled();
      return;
    }
    await delivery;
    expect(admitMessage).toHaveBeenCalledTimes(1);
    expect(enrich).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(
      scenario === 'late'
        ? expect.objectContaining({
            profileName: browser.profileName,
            allowedOrigins: expect.arrayContaining(browser.allowedOrigins),
          })
        : undefined,
    );
  },
  10_000,
);
