import { PoHeadlessHost } from '@agimon-ai/po-core/headless';
import {
  PO_INTELLIGENCE_CONTRACT,
  type IntelligenceContributorDefinition,
  type PoIntelligenceService,
} from '@agimon-ai/po-core/intelligence';
import { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { PO_EVIDENCE_CHECK_CONTRACT, type PoReviewService } from '@agimon-ai/po-core/review';
import { PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { PO_TASK_CONTRACT, type Task, type TaskService, taskProgress } from '@agimon-ai/po-task/taskService';
import { type Context, Effect, Layer } from 'effect';
import { expect, it, vi } from 'vitest';

import { serverPlugin } from '../../../generated/server';
import root from '../../../src/extensions/workspaces/sessions/(backend)/root.server';
import { PO_ROUTINE_CONTRACT } from '../../../src/schemas/routineService';
import { mountRoutine } from '../../../src/services/routine';

it('requires the session task service even though the task package is an optional peer', async () => {
  expect(root.exclusive).toBe(true);
  expect(root.inject).toContainEqual(expect.objectContaining({ key: PO_TASK_CONTRACT.key, po: PO_TASK_CONTRACT.po }));
  type Scope = Context.Service.Shape<typeof PO_SERVER_SCOPE_CONTRACT>;
  const scope: Pick<Scope, 'resolve' | 'follow' | 'answer'> = {
    answer: vi.fn(),
    resolve: () => undefined,
    follow: () => () => {},
  };
  const unregister = vi.fn();
  const detach = vi.fn();
  const result = await Effect.runPromise(
    root.tag.pipe(
      Effect.flatMap((routine) => Effect.promise(() => routine.checkIn())),
      Effect.provide(root.layer),
      Effect.provideService(PoInvocation, { runExit: Effect.runPromiseExit }),
      Effect.provideService(PoHeadlessHost, {} as Context.Service.Shape<typeof PoHeadlessHost>),
      Effect.provideService(PO_SERVER_SCOPE_CONTRACT, scope as Scope),
      Effect.provideService(PO_TASK_CONTRACT, {
        inspect: vi.fn(),
        reconcile: vi.fn(),
        registerCompletionHook: () => unregister,
        registerCoverageHook: () => detach,
      }),
    ),
  );
  expect(result).toBe('');
  expect(unregister).toHaveBeenCalledOnce();
  expect(detach).toHaveBeenCalledOnce();
});

it('publishes routine inspection and evidence checks to other session plugins', () => {
  const services = serverPlugin.provides?.session?.map((contract) => contract.po.id);
  expect(services).toEqual(expect.arrayContaining([PO_ROUTINE_CONTRACT.po.id, PO_EVIDENCE_CHECK_CONTRACT.po.id]));
});

it('registers the evidence check, and answers unavailable while no reviewer runs', async () => {
  type Scope = Context.Service.Shape<typeof PO_SERVER_SCOPE_CONTRACT>;
  const scope: Pick<Scope, 'resolve' | 'follow' | 'answer'> = {
    answer: vi.fn(),
    resolve: () => undefined,
    follow: () => () => {},
  };
  const serviceLayer = Layer.provide(
    root.services![1] as Layer.Layer<unknown, never, Context.Service.Identifier<typeof root.tag>>,
    root.layer,
  );
  const request = { statement: 'Calls: 6', checks: [], since: 0, until: 2, citations: ['call-1'] };
  const answer = await Effect.runPromise(
    PO_EVIDENCE_CHECK_CONTRACT.pipe(
      Effect.flatMap((evidence) =>
        Effect.promise(async () => ({
          ready: evidence.ready(),
          result: await evidence.check(request, new AbortController().signal),
        })),
      ),
      Effect.provide(serviceLayer),
      Effect.provideService(PoInvocation, { runExit: Effect.runPromiseExit }),
      Effect.provideService(PoHeadlessHost, {
        context: { session: { entriesNewestFirst: () => [] } },
      } as unknown as Context.Service.Shape<typeof PoHeadlessHost>),
      Effect.provideService(PO_SERVER_SCOPE_CONTRACT, scope as Scope),
      Effect.provideService(PO_TASK_CONTRACT, {
        inspect: vi.fn(),
        reconcile: vi.fn(),
        registerCompletionHook: () => vi.fn(),
        registerCoverageHook: () => vi.fn(),
      }),
    ),
  );
  expect(answer).toEqual({ ready: false, result: { state: 'unavailable' } });
});

it('binds po/routine inspection service and fails closed after dispose', async () => {
  expect(root.services).toHaveLength(2);
  type Scope = Context.Service.Shape<typeof PO_SERVER_SCOPE_CONTRACT>;
  const scope: Pick<Scope, 'resolve' | 'follow' | 'answer'> = {
    answer: vi.fn(),
    resolve: () => undefined,
    follow: () => () => {},
  };
  const inspect = vi.fn(async () => []);
  const reconcile = vi.fn(async () => []);
  const serviceLayer = Layer.provide(
    root.services![0] as Layer.Layer<unknown, never, Context.Service.Identifier<typeof root.tag>>,
    root.layer,
  );
  const view = await Effect.runPromise(
    PO_ROUTINE_CONTRACT.pipe(
      Effect.flatMap((routine) => Effect.promise(() => routine.inspect())),
      Effect.provide(serviceLayer),
      Effect.provideService(PoInvocation, { runExit: Effect.runPromiseExit }),
      Effect.provideService(PoHeadlessHost, {} as Context.Service.Shape<typeof PoHeadlessHost>),
      Effect.provideService(PO_SERVER_SCOPE_CONTRACT, scope as Scope),
      Effect.provideService(PO_TASK_CONTRACT, {
        inspect,
        reconcile,
        registerCompletionHook: () => vi.fn(),
        registerCoverageHook: () => vi.fn(),
      }),
    ),
  );
  expect(view).toEqual({ applied: false, routines: [], bindings: [], tasks: [], progress: [] });
  expect(inspect).not.toHaveBeenCalled();
  expect(reconcile).not.toHaveBeenCalled();

  const routine = mountRoutine(
    {
      inspect,
      reconcile,
      registerCompletionHook: () => vi.fn(),
      registerCoverageHook: () => vi.fn(),
    },
    {
      taskProgress,
      invocation: { runExit: Effect.runPromiseExit },
      applied: () => undefined,
      reviewer: () => undefined,
      entries: async function* () {},
      now: () => 0,
    },
  );
  expect(await routine.inspect()).toEqual({ applied: false, routines: [], bindings: [], tasks: [], progress: [] });
  routine.dispose();
  await expect(routine.inspect()).rejects.toThrow('Routine session is unavailable.');
});

it('checks in independently, reuses the board and refuses unavailable review', async () => {
  const now = Date.parse('2026-04-05T03:00:00Z');
  const anchor = new Date(now).toISOString();
  const snapshot = {
    profileName: 'bot',
    signal: new AbortController().signal,
    generation: 1,
    settings: {
      routines: [
        {
          id: 'outreach',
          objective: 'Contact',
          checks: ['receipt'],
          kpis: ['X', 'Y'].map((action, i) => ({
            id: action,
            action,
            window: 'daily' as const,
            target: i + 2,
            timezone: 'Australia/Sydney',
          })),
        },
      ],
    },
  };
  const board: Task[] = [];
  const dispose = vi.fn();
  let verify!: Parameters<TaskService['registerCompletionHook']>[0];
  let coverage!: Parameters<TaskService['registerCoverageHook']>[0];
  const tasks: TaskService = {
    registerCoverageHook(hook) {
      coverage = hook;
      return vi.fn();
    },
    async inspect() {
      return board;
    },
    async reconcile(bindings, current) {
      expect(current()).toBe(true);
      for (const binding of bindings) {
        if (board.some((t) => t.binding?.key === binding.key)) continue;
        const task: Task = {
          id: board.length + 1,
          binding,
          subject: binding.subject,
          status: 'pending',
          timebox: { anchor, zone: binding.timezone, window: '1d', target: binding.target },
        };
        const count = board.length ? 2 : 3;
        task.runs = { total: count, count, lastDoneAt: anchor, window: 1 };
        board.push(task);
      }
      return board;
    },
    registerCompletionHook(hook) {
      verify = hook;
      return dispose;
    },
  };
  let reviewer: PoReviewService | undefined;
  const routine = mountRoutine(tasks, {
    invocation: { runExit: (program, options) => Effect.runPromiseExit(program, options) },
    applied: () => snapshot,
    reviewer: () => reviewer,
    entries: async function* () {
      yield {
        type: 'message',
        id: 'result',
        timestamp: now,
        message: {
          role: 'toolResult',
          toolName: 'send',
          toolCallId: 'call-id',
          isError: false,
          content: [{ type: 'text', text: 'Delivery receipt 123' }],
        },
      };
      yield {
        type: 'message',
        timestamp: now,
        message: {
          role: 'assistant',
          content: [{ type: 'toolCall', id: 'call-id', name: 'send', arguments: { recipient: 'Y' } }],
        },
      };
    },
    taskProgress,
    now: () => now,
  });
  expect(coverage(board)?.setup).toBeDefined();
  const report = await routine.checkIn();
  expect(report).toContain('X: 3/2 verified, 0 due');
  expect(report).toContain('Y: 2/3 verified, 1 due');
  expect(await routine.checkIn()).toEqual(report);
  expect(board).toHaveLength(2);
  expect(coverage(board)).toEqual({ fallbackCovered: true });
  const task = board[1];
  const input = { task, binding: task.binding!, startedAt: anchor, evidence: ['call-id'] };
  await expect(verify(input)).rejects.toThrow();
  await expect(
    verify({ ...input, startedAt: new Date(taskProgress(task, now)!.start - 1).toISOString() }),
  ).rejects.toThrow('Run or checks changed');
  const policy = { policyReadable: true, policyRevision: 'revision' };
  reviewer = {
    sessionId: 'bot',
    async matchRules(request) {
      return {
        ...policy,
        status: 'none',
        rendered: false,
        rules: (request.rules ?? []).map((rule) => ({ ...rule, source: 'inline' as const, phase: request.phase })),
      };
    },
    async review(request) {
      expect(request.strict).toBe(true);
      return { ...policy, status: 'reviewed', findings: [] };
    },
  };
  const verdict = await verify(input);
  expect(verdict.evidenceIds).toEqual(['call-id']);
  expect(verdict.isCurrent()).toBe(true);
  task.runs = { total: 3, count: 3, lastDoneAt: anchor, window: 1 };
  const updated = await routine.checkIn();
  expect(updated).toContain('Y: 3/3 verified, 0 due');
  expect(updated).not.toContain('Y: 2/3');
  expect(board).toHaveLength(2);
  snapshot.generation++;
  expect(verdict.isCurrent()).toBe(false);
  routine.dispose();
  expect(dispose).toHaveBeenCalledOnce();
});

it('registers read-only intelligence contributor via scope.follow and cancels on detachment/disposal', async () => {
  type Scope = Context.Service.Shape<typeof PO_SERVER_SCOPE_CONTRACT>;
  const now = Date.parse('2026-04-06T06:00:00Z');
  const anchor = '2026-04-06T00:00:00Z';
  const binding = {
    key: 'b-1',
    definition: 'def-1',
    subject: 'Daily check',
    description: 'Verify status',
    target: 2,
    timezone: 'UTC',
  };
  const snapshot = {
    profileName: 'assistant',
    signal: new AbortController().signal,
    generation: 1,
    settings: {
      routines: [
        {
          id: 'r-1',
          objective: 'Verify status',
          checks: ['receipt'],
          kpis: [{ id: 'k-1', action: 'Daily check', window: 'daily' as const, target: 2, timezone: 'UTC' }],
        },
      ],
    },
  };
  const registered: { contributor: IntelligenceContributorDefinition; disposed: boolean }[] = [];
  const disposeSpy = vi.fn();
  const fakeIntelligence: PoIntelligenceService = {
    generation: 'intel-gen-1',
    register(contributor) {
      const entry = { contributor, disposed: false };
      registered.push(entry);
      return {
        id: contributor.id,
        generation: 'intel-gen-1',
        dispose() {
          entry.disposed = true;
          disposeSpy();
        },
      };
    },
    describe: () => [],
  };
  let detachIntelligence: (() => void) | undefined;
  let attachIntelligence: ((service: PoIntelligenceService) => (() => void) | void) | undefined;
  const contractKey = (contract: object) => (contract as { key?: string }).key;
  const scope: Pick<Scope, 'resolve' | 'follow' | 'answer'> = {
    answer: vi.fn(),
    resolve: (contract) => {
      const key = contractKey(contract);
      if (key === 'po/profile-runtime') return { readApplied: () => snapshot } as never;
      if (key === 'po/profile-tenancy') {
        return {
          pinOrg: async () => {
            throw new Error('unexpected pinOrg');
          },
          readMember: async (_actor: unknown, id: string) => ({ ref: { scope: 'member' as const, id } }),
        } as never;
      }
      if (key === PO_SERVER_HOST_CONTRACT.key) {
        return {
          context: {
            startedBy: { issuer: 'https://issuer.example', subject: 'user-1', org: 'acme' },
            workspaceId: 'ws-1',
          },
        } as never;
      }
      return undefined;
    },
    follow: (contract, attach) => {
      if (contractKey(contract) === PO_INTELLIGENCE_CONTRACT.key) {
        attachIntelligence = attach as (service: PoIntelligenceService) => (() => void) | void;
        const cleanup = attach(fakeIntelligence as never);
        detachIntelligence = cleanup || undefined;
        return () => {
          cleanup?.();
        };
      }
      return () => {};
    },
  };

  let resolveInspect!: (tasks: Task[]) => void;
  let slowInspect = false;
  const inspect = vi.fn(async () => {
    if (slowInspect) {
      return new Promise<Task[]>((resolve) => {
        resolveInspect = resolve;
      });
    }
    return [
      {
        id: 1,
        binding,
        subject: binding.subject,
        status: 'pending' as const,
        timebox: { anchor, zone: 'UTC', window: '1d', target: 2 },
      },
    ];
  });
  const reconcile = vi.fn(async () => []);

  await Effect.runPromise(
    root.tag.pipe(
      Effect.flatMap(() =>
        Effect.promise(async () => {
          expect(attachIntelligence).toBeDefined();
          expect(registered).toHaveLength(1);
          expect(registered[0].contributor.id).toBe('po-routine');
          expect(registered[0].disposed).toBe(false);

          // Start an in-flight collection, then detach before inspect resolves -> late result discarded
          slowInspect = true;
          const collectPromise = registered[0].contributor.collect({
            authority: {
              principalIssuer: 'https://issuer.example',
              principalSubject: 'user-1',
              identityKind: 'hosted',
              constituency: 'personal',
              lane: 'private',
              partitionKey: 'p-1',
              sessionId: 's-1',
              sessionGeneration: 'g-1',
              trustedAssistant: true,
              grants: [],
              permittedDestinations: ['s-1'],
              authorityFingerprint: 'fp-1',
            },
            now: new Date(now).toISOString(),
            signal: new AbortController().signal,
          });
          // Wait a tick for async readMember + inspect() to start
          await new Promise((resolve) => setTimeout(resolve, 10));
          detachIntelligence?.();
          expect(registered[0].disposed).toBe(true);
          resolveInspect?.([]);
          const lateBatch = await collectPromise;
          expect(lateBatch.items).toEqual([]);
          expect(reconcile).not.toHaveBeenCalled();
        }),
      ),
      Effect.provide(root.layer),
      Effect.provideService(PoInvocation, { runExit: Effect.runPromiseExit }),
      Effect.provideService(PoHeadlessHost, {
        context: { sessionId: 's-1' },
      } as Context.Service.Shape<typeof PoHeadlessHost>),
      Effect.provideService(PO_SERVER_SCOPE_CONTRACT, scope as Scope),
      Effect.provideService(PO_TASK_CONTRACT, {
        inspect,
        reconcile,
        registerCompletionHook: () => vi.fn(),
        registerCoverageHook: () => vi.fn(),
      }),
    ),
  );
  // Finalizer also ran cleanly and never double-registered.
  expect(disposeSpy).toHaveBeenCalled();
  expect(reconcile).not.toHaveBeenCalled();
});

it('production binding canary: enforces source tenancy before reads and rejects private routines in org lane', async () => {
  type Scope = Context.Service.Shape<typeof PO_SERVER_SCOPE_CONTRACT>;
  const now = new Date('2026-04-06T06:00:00Z').toISOString();
  const mutableRoutines = [
    {
      id: 'mutable-1',
      objective: 'Private objective',
      checks: ['receipt'],
      kpis: [{ id: 'k-m', action: 'Private check', window: 'daily' as const, target: 2, timezone: 'UTC' }],
    },
  ];
  let snapshot = {
    profileName: 'assistant',
    signal: new AbortController().signal,
    generation: 2,
    settings: { routines: mutableRoutines },
  };
  let tenancy: unknown = undefined;
  let serverHost: unknown = undefined;
  let registered: IntelligenceContributorDefinition | undefined;
  const fakeIntelligence: PoIntelligenceService = {
    generation: 'intel-gen-canary',
    register(contributor) {
      registered = contributor;
      return { id: contributor.id, generation: 'intel-gen-canary', dispose: () => {} };
    },
    describe: () => [],
  };
  const contractKey = (contract: object) => (contract as { key?: string }).key;
  const scope: Pick<Scope, 'resolve' | 'follow' | 'answer'> = {
    answer: vi.fn(),
    resolve: (contract) => {
      const key = contractKey(contract);
      if (key === 'po/profile-runtime') return { readApplied: () => snapshot } as never;
      if (key === 'po/profile-tenancy') return tenancy as never;
      if (key === PO_SERVER_HOST_CONTRACT.key) return serverHost as never;
      return undefined;
    },
    follow: (contract, attach) => {
      if (contractKey(contract) === PO_INTELLIGENCE_CONTRACT.key) {
        return attach(fakeIntelligence as never) || (() => {});
      }
      return () => {};
    },
  };
  const inspect = vi.fn(async () => []);
  const reconcile = vi.fn(async () => []);

  await Effect.runPromise(
    root.tag.pipe(
      Effect.flatMap(() =>
        Effect.promise(async () => {
          expect(registered).toBeDefined();

          // 1. Hosted request with NO tenancy contract -> fail closed before inspect
          const hostedNoTenancy = await registered!.collect({
            authority: {
              principalIssuer: 'https://issuer.example',
              principalSubject: 'user-1',
              identityKind: 'hosted',
              constituency: 'personal',
              lane: 'private',
              partitionKey: 'p-1',
              sessionId: 's-1',
              sessionGeneration: 'g-1',
              trustedAssistant: true,
              grants: [],
              permittedDestinations: ['s-1'],
              authorityFingerprint: 'fp-1',
            },
            now,
            signal: new AbortController().signal,
          });
          expect(hostedNoTenancy.items).toEqual([]);
          expect(inspect).not.toHaveBeenCalled();

          // 2. Local host organizational evaluation -> fail closed before inspect
          const localOrg = await registered!.collect({
            authority: {
              principalIssuer: 'local',
              principalSubject: 'owner',
              identityKind: 'local-owner',
              constituency: 'org-seat',
              lane: 'organizational',
              partitionKey: 'org-1',
              workspaceId: 'ws-1',
              seatId: 'seat-1',
              sessionId: 's-1',
              sessionGeneration: 'g-1',
              trustedAssistant: true,
              grants: [],
              permittedDestinations: ['s-1'],
              authorityFingerprint: 'fp-2',
            },
            now,
            signal: new AbortController().signal,
          });
          expect(localOrg.items).toEqual([]);
          expect(inspect).not.toHaveBeenCalled();

          // 3. Hosted org evaluation against private routine (pinOrg rejects) -> denied before inspect
          serverHost = {
            context: {
              startedBy: { issuer: 'https://issuer.example', subject: 'user-1', org: 'acme' },
              workspaceId: 'ws-1',
            },
          };
          const pinOrg = vi.fn(async () => {
            throw new Error('not an org profile');
          });
          tenancy = {
            pinOrg,
            readMember: vi.fn(async (_actor: unknown, id: string) => ({ ref: { scope: 'member' as const, id } })),
          };
          const privateInOrg = await registered!.collect({
            authority: {
              principalIssuer: 'https://issuer.example',
              principalSubject: 'user-1',
              identityKind: 'hosted',
              constituency: 'org-seat',
              lane: 'organizational',
              partitionKey: 'org-1',
              workspaceId: 'ws-1',
              seatId: 'seat-1',
              sessionId: 's-1',
              sessionGeneration: 'g-1',
              trustedAssistant: true,
              grants: [],
              permittedDestinations: ['s-1'],
              authorityFingerprint: 'fp-3',
            },
            now,
            signal: new AbortController().signal,
          });
          expect(privateInOrg.items).toEqual([]);
          expect(pinOrg).toHaveBeenCalledOnce();
          expect(inspect).not.toHaveBeenCalled();

          // 4. Mismatched workspaceId or sessionId -> denied before inspect and before pinOrg
          pinOrg.mockClear();
          const wsMismatch = await registered!.collect({
            authority: {
              principalIssuer: 'https://issuer.example',
              principalSubject: 'user-1',
              identityKind: 'hosted',
              constituency: 'org-seat',
              lane: 'organizational',
              partitionKey: 'org-1',
              workspaceId: 'ws-wrong',
              seatId: 'seat-1',
              sessionId: 's-1',
              sessionGeneration: 'g-1',
              trustedAssistant: true,
              grants: [],
              permittedDestinations: ['s-1'],
              authorityFingerprint: 'fp-4',
            },
            now,
            signal: new AbortController().signal,
          });
          expect(wsMismatch.items).toEqual([]);
          expect(pinOrg).not.toHaveBeenCalled();
          expect(inspect).not.toHaveBeenCalled();
        }),
      ),
      Effect.provide(root.layer),
      Effect.provideService(PoInvocation, { runExit: Effect.runPromiseExit }),
      Effect.provideService(PoHeadlessHost, {
        context: { sessionId: 's-1' },
      } as Context.Service.Shape<typeof PoHeadlessHost>),
      Effect.provideService(PO_SERVER_SCOPE_CONTRACT, scope as Scope),
      Effect.provideService(PO_TASK_CONTRACT, {
        inspect,
        reconcile,
        registerCompletionHook: () => vi.fn(),
        registerCoverageHook: () => vi.fn(),
      }),
    ),
  );
  expect(reconcile).not.toHaveBeenCalled();
});
