import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import type { PoDelegationAuthorityService, PoOrgChartPeerProjection } from '@agimon-ai/po-core/hubChannel';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { expect, it, vi } from 'vitest';

/**
 * One assistant journey across packages, sharing one task, dispatch key and request ids: orientation, delegation,
 * message bursts, the child's return, the overdue wake, escalation, restart, the stall alert, review and completion.
 * Model replies and device rendering are outside this test.
 */
const REPO_ROOT = resolve(fileURLToPath(new URL('../../../../../', import.meta.url)));
/** Packages may not import each other's sources, so the real modules load by path with the shapes used here. */
async function load<T>(path: string): Promise<T> {
  return (await import(pathToFileURL(resolve(REPO_ROOT, path)).href)) as T;
}

type Fields = Readonly<Record<string, unknown>>;
type Make<T> = (options: Fields) => T;
interface Doc {
  readonly tasks: readonly Fields[];
  readonly completionEvents?: readonly Fields[];
}
interface Tasks {
  mutate(change: (doc: object) => { document: object; value: null }): Promise<unknown>;
  readAsync(): Promise<Doc>;
  readFresh(): Promise<Doc>;
}
interface Obligations {
  recordIntent(input: Fields): Promise<{ readonly created: boolean }>;
  confirmAdmitted(input: Fields): Promise<unknown>;
  markReturnReceived(input: Fields): Promise<unknown>;
  verify(input: Fields): Promise<unknown>;
}
interface Wake {
  readonly taskId?: number;
  readonly due?: boolean;
}
interface Lane {
  readonly id: string;
  submit(input: Fields, context: unknown): Promise<{ readonly id: number }>;
  commit<T>(work: (tx: unknown) => Promise<T>, context: unknown): Promise<T>;
  abort(context: unknown, options: Fields): Promise<unknown>;
}
interface Harness {
  readonly harness: { close(context: unknown): Promise<unknown> };
  readonly lane: Lane;
}
interface Saved {
  readonly id: string;
  readonly revision: number;
}
interface Requests {
  insert(record: Fields): Promise<Saved>;
  get(id: string): Promise<Saved | undefined>;
  list(query: Fields): Promise<readonly Saved[]>;
  close(): Promise<void>;
}
interface Approvals {
  escalate(input: Fields): Promise<{ readonly id: string }>;
  attachEvidence(sessionId: string, input: Fields): Promise<Saved>;
  decide(id: string, revision: number, decision: string, note: undefined, caller: Fields): Promise<unknown>;
  dispose(): void;
}
interface Feedback {
  ask(sessionId: string, callId: string, params: Fields): Promise<{ readonly id: string }>;
  answer(sessionId: string, id: string, revision: number, answers: unknown): Promise<void>;
  dispose(): Promise<void>;
}
interface Progress {
  read(inputs: readonly Fields[], caller: Fields): Promise<{ readonly items: readonly (Saved & Fields)[] }>;
}
interface Fence {
  bind(scope: Fields, current: () => boolean): () => void;
  capture(call: Fields): unknown;
}
interface IdleCheck {
  started(): void;
  settled(): void;
  attention(event: Fields): void;
  idle(): Promise<void>;
  dispose(): void;
}
type Database = (file: string) => Promise<unknown>;

const CORE = 'packages/core/po-core/src/';
const AGENT = 'packages/core/po-agent/';
const TASK = 'layers/agent/po-task/';
const FEEDBACK = 'layers/agent/po-user-feedback/';
const APPROVAL = 'packages/foundations/po-approval/';
const [
  { formatOrgChartPromptMetadata },
  { TaskStore },
  { createTaskObligationService },
  { createTimeboxWakeProvider, overdueReviews },
  { taskProgressReaders },
  { projectTasks },
  { observeTaskCommit },
  { testPath },
  { ctx, openHarness, reply },
  { applyBoundary, prepareBoundary },
  { createApprovalStore },
  { createApprovalRoot },
  { createApprovalProgress },
  { database: approvalDatabase },
  { createFeedbackStore },
  { createFeedbackRoot },
  { createFeedbackProgress },
  { database: feedbackDatabase },
  { ScopedWaitExecutionFence },
  { dispatchOperation },
  { createGrantLedger },
  { wakePlacement },
  { createIdleCheck },
  { resolveOrgActionTarget },
  { trustedSessionTap },
] = await Promise.all([
  load<{ formatOrgChartPromptMetadata: (chart: PoOrgChartPeerProjection) => string | undefined }>(
    'packages/foundations/po-network/src/services/sessionSurface/orgChartPrompt.ts',
  ),
  load<{ TaskStore: new (options: Fields) => Tasks }>(TASK + 'src/services/taskStore/index.ts'),
  load<{ createTaskObligationService: (store: Tasks, available: () => boolean) => Obligations }>(
    TASK + 'src/services/taskObligation/index.ts',
  ),
  load<{
    createTimeboxWakeProvider: Make<{ records(now: number, since: number): Promise<readonly Wake[]> }>;
    overdueReviews: (tasks: readonly Fields[], at: number) => readonly Fields[];
  }>(TASK + 'src/services/timeboxWake/index.ts'),
  load<{
    taskProgressReaders: () => { attach(reader: () => Fields): unknown; read(inputs: readonly Fields[]): unknown };
  }>(TASK + 'src/services/taskCredits/progress.ts'),
  load<{ projectTasks: (document: Doc, generation: string) => unknown }>(TASK + 'src/services/taskProjection/index.ts'),
  load<{ observeTaskCommit: (before: Doc, after: Doc, emit: (name: string, fields: Fields) => void) => void }>(
    TASK + 'src/services/logSinkTelemetry/autonomy.ts',
  ),
  load<{ testPath: unknown }>(TASK + 'tests/testPath.ts'),
  load<{
    ctx: unknown;
    openHarness: (turns: readonly unknown[]) => Promise<Harness>;
    reply: (text: string, extra: Fields) => unknown;
  }>(AGENT + 'tests/harnessFixture.ts'),
  load<{
    applyBoundary: (
      tx: unknown,
      boundary: unknown,
      at: string,
      now: number,
    ) => Promise<{ readonly users: readonly number[] }>;
    prepareBoundary: (tx: unknown, id: string, modes: Fields) => Promise<unknown>;
  }>(AGENT + 'src/exports/index.ts'),
  load<{ createApprovalStore: Make<Promise<Requests>> }>(APPROVAL + 'src/services/approvalStore/index.ts'),
  load<{ createApprovalRoot: Make<Approvals> }>(APPROVAL + 'tests/support/approvalRoot.ts'),
  load<{ createApprovalProgress: (root: Approvals) => Progress }>(
    APPROVAL + 'src/extensions/(backend)/_lib/progress.ts',
  ),
  load<{ database: Database }>(APPROVAL + 'tests/support/database.ts'),
  load<{ createFeedbackStore: Make<Promise<Requests>> }>(FEEDBACK + 'src/services/feedbackStore/index.ts'),
  load<{ createFeedbackRoot: Make<Promise<Feedback>> }>(FEEDBACK + 'src/services/feedbackRoot/index.ts'),
  load<{ createFeedbackProgress: (root: Feedback) => Progress }>(
    FEEDBACK + 'src/extensions/(backend)/_lib/progress.ts',
  ),
  load<{ database: Database }>(FEEDBACK + 'tests/services/feedbackDatabase.ts'),
  load<{ ScopedWaitExecutionFence: new () => Fence }>(CORE + 'systems/main/adapters/scopedWaitExecutionFence.ts'),
  load<{ dispatchOperation: Make<Promise<unknown>> }>(CORE + 'services/operationDispatch/index.ts'),
  load<{ createGrantLedger: () => unknown }>(CORE + 'services/grantLedger/index.ts'),
  load<{ wakePlacement: (state: Fields, now: number) => { readonly kind: string } }>(
    'packages/foundations/po-wake/src/services/wake/admission.ts',
  ),
  load<{ createIdleCheck: Make<IdleCheck> }>('packages/foundations/po-notification/src/services/idleCheck/index.ts'),
  load<{ resolveOrgActionTarget: (hostId: string, ref: Fields, sessions: Fields) => unknown }>(
    'packages/core/po-web-dashboard/src/web/lib/resolveOrgActionTarget.ts',
  ),
  load<{ trustedSessionTap: (target: Fields, known: () => boolean) => unknown }>(
    'packages/clients/po-native/src/services/sessionTap.ts',
  ),
]);

const SESSION = 'writer';
const WORKSPACE = 'workspace';
const KEY = 'writer:delegation';
const seat = { workspaceId: WORKSPACE, sessionId: SESSION, positionId: 'position', tenureId: '1' };
const owner = { hostOwner: true, actor: { kind: 'host' }, canInteract: () => true };
const fail = (error: unknown) => {
  throw error;
};

it('carries one delegation from orientation to verified completion, across bursts, a dormant lead and a restart', async ({
  onTestFinished,
}) => {
  const home = mkdtempSync(join(tmpdir(), 'po-autonomy-'));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const openTasks = () =>
    new TaskStore({
      path: testPath,
      fileSystem: createNodePlatform().env(home),
      storePath: join(home, 'tasks.json'),
      completionOrigin: () => seat,
    });

  // TP1-TP3: structure and lookup pointers only. The dormant lead stays the supervisor.
  const chart = {
    selfWorkspaceId: WORKSPACE,
    selfPositionAssigned: true,
    selfPositionId: seat.positionId,
    selfIsCoordinator: false,
    selfHasDecisionBoundary: true,
    selfDecisionBoundaryRevision: 4,
    selfIsDelegationAuthorityNominee: true,
    effectiveSupervisor: { kind: 'local-coordinator', workspaceId: WORKSPACE, seatState: 'dormant' },
    workspaces: [{ workspaceId: WORKSPACE, name: 'PRIVATE NAME', decisionBoundary: 'PRIVATE PROSE' }],
  } as unknown as PoOrgChartPeerProjection;
  const orientation = formatOrgChartPromptMetadata(chart);
  expect(orientation).toContain('Decision boundary: set (revision 4)');
  expect(orientation).toContain('local-coordinator (workspace: workspace, seat: dormant)');
  expect(orientation).toContain('brain.node({ id: "workspace:workspace" })');
  expect(orientation).not.toContain('PRIVATE');

  // TP5: the obligation is saved before anything is sent, and a repeat of the send finds the same one.
  let store = openTasks();
  await store.mutate((doc: object) => ({
    document: {
      ...doc,
      nextId: 3,
      tasks: [
        { id: 1, status: 'in_progress', subject: 'Draft the notes' },
        { id: 2, status: 'pending', subject: 'Publish', blockedBy: [1] },
        { id: 3, status: 'pending', subject: 'Unrelated' },
      ],
    },
    value: null,
  }));
  const before = await store.readAsync();
  const followUpAt = new Date(Date.now() + 60_000).toISOString();
  const intent = { taskId: 1, dispatchKey: KEY, kind: 'subagent', expectedOutcome: 'Notes', followUpAt };
  const tasks = createTaskObligationService(store, () => true);
  expect((await tasks.recordIntent(intent)).created).toBe(true);
  expect((await createTaskObligationService(openTasks(), () => true).recordIntent(intent)).created).toBe(false);
  await tasks.confirmAdmitted(intent);

  // TP4: ten network messages and ten team reports wait a turn, and a person's message goes before all of them.
  const hang = (stream: { push(event: unknown): void }, options?: { signal?: AbortSignal }) =>
    options?.signal?.addEventListener('abort', () =>
      stream.push({ type: 'error', reason: 'aborted', error: reply('', { stopReason: 'aborted', content: [] }) }),
    );
  const { harness, lane } = await openHarness([hang]);
  const context = { type: 'input', whenBusy: 'followUp' };
  await lane.submit({ type: 'input', content: 'work' }, ctx);
  const peers: unknown[] = [];
  for (let index = 0; index < 20; index++) {
    const content = (index % 2 ? 'team ' : 'network ') + String(index);
    peers.push((await lane.submit({ ...context, content, peerQueued: true }, ctx)).id);
  }
  const boundary = (at: string, followUpMode: string) =>
    lane.commit(async (tx: unknown) => {
      const prepared = await prepareBoundary(tx, lane.id, { steeringMode: 'all', followUpMode });
      return [...(await applyBoundary(tx, prepared, at, 1)).users];
    }, ctx);
  expect(await boundary('continuation', 'all')).toEqual([]);
  const person = await lane.submit({ ...context, content: 'person' }, ctx);
  expect(await boundary('final', 'one-at-a-time')).toEqual([person.id]);
  expect(await boundary('continuation', 'all')).toEqual(peers.slice(0, 10));
  expect(await boundary('continuation', 'all')).toEqual(peers.slice(10));
  await lane.abort(ctx, { wait: 'none' });
  await harness.close(ctx);

  // TP5: the child's return is not completion. The dependent stays blocked until the owner verifies it.
  await tasks.markReturnReceived(intent);
  const returned = await store.readAsync();
  expect(returned.tasks[0]).toMatchObject({ status: 'in_progress', outcomeObligations: [{ state: 'review_ready' }] });
  expect(returned.completionEvents ?? []).toEqual([]);
  const overdueAt = Date.parse(followUpAt);
  const wakes = await createTimeboxWakeProvider({ tasks: () => returned.tasks }).records(overdueAt, 0);
  expect(wakes.filter((row) => row.due)).toMatchObject([{ taskId: 1, deliveryKey: JSON.stringify([KEY, followUpAt]) }]);
  expect(wakes.find((row) => row.taskId === 2)?.due).not.toBe(true);

  // TP3/TP5: only the nominee escalates. The decision and the question live in separate stores.
  let clock = Date.now();
  const now = () => clock;
  const binding = { originWorkspaceId: WORKSPACE, originIncumbentSessionId: SESSION, coordinatorWorkspaceId: 'lead' };
  const authority = {
    withRegistryLock: (work: () => unknown) => work(),
    verifyEscalationCaller: (id: string) =>
      id === SESSION
        ? { ok: true, binding: { ...binding, delegationAuthorityEpoch: 1, coordinationRevision: 1 } }
        : { ok: false, reason: 'not_nominated', message: 'Not nominated.' },
    verifyEscalationBinding: (held: unknown) => ({ ok: true, binding: held }),
    onNominationChanged: () => () => undefined,
    sessionsReady: () => true,
    onSessionsReady: () => () => undefined,
  } as unknown as PoDelegationAuthorityService;
  const openRequests = async () => {
    const approvals = await createApprovalStore({
      database: await approvalDatabase(join(home, 'approval.sqlite')),
      now,
    });
    const answers = await createFeedbackStore({ database: await feedbackDatabase(join(home, 'feedback.sqlite')), now });
    const approval = createApprovalRoot({ store: approvals, now, onError: fail, delegationAuthority: authority });
    const feedback = await createFeedbackRoot({ store: answers, now, onError: fail });
    return {
      approvals,
      answers,
      approval,
      feedback,
      async close() {
        approval.dispose();
        await feedback.dispose();
        await approvals.close();
        await answers.close();
      },
    };
  };
  let requests = await openRequests();
  const link = { taskId: 1, dispatchKey: KEY, dormantSeatWorkspaceId: 'lead', expiresAt: clock + 3_600_000 };
  const proposal = { proposal: 'Publish the notes', target: 'changelog', risk: 'Public', recommendation: 'Publish' };
  await expect(
    requests.approval.escalate({ ...proposal, ...link, sessionId: 'other', caller: 'main' }),
  ).rejects.toMatchObject({ status: 403 });
  const gate = await requests.approvals.insert({
    sessionId: SESSION,
    toolCallId: 'publish',
    operation: { kind: 'tool', name: 'publish' },
    requirement: 'human',
    description: { title: 'Publish', summary: 'changelog' },
    input: {},
  });
  const escalated = await requests.approval.escalate({ ...proposal, ...link, sessionId: SESSION, caller: 'main' });
  const revised = await requests.approval.attachEvidence(SESSION, { id: escalated.id, note: 'Draft checked' });
  const option = (label: string) => ({ label, description: label });
  const question = await requests.feedback.ask(SESSION, 'tone', {
    questions: [{ question: 'Publish it?', header: 'Publish', options: [option('Yes'), option('No')] }],
    escalation: { ...link, action: 'Publish', impact: 'Public', evidenceRefs: ['draft:1'] },
  });

  // Restart: everything above is read back from disk.
  await requests.close();
  requests = await openRequests();
  store = openTasks();
  expect(await requests.approvals.get(escalated.id)).toMatchObject({ revision: revised.revision, state: 'pending' });
  expect(await requests.answers.get(question.id)).toMatchObject({ revision: 1, escalation: { dispatchKey: KEY } });

  // An answer, even "Yes", never satisfies a decision or an execution approval.
  await requests.feedback.answer(SESSION, question.id, 1, [{ questionIndex: 0, kind: 'option', answer: 'Yes' }]);
  expect(await requests.approvals.get(gate.id)).toMatchObject({ state: 'pending', revision: gate.revision });
  expect(await requests.approvals.get(escalated.id)).toMatchObject({ state: 'pending' });

  // TP6: a wait admits only unrelated work, and checks arguments after hooks have changed them.
  const scope = {
    supported: true,
    isolatedFromPendingApprovals: true,
    blockedTaskIds: ['1', '2'],
    eligibleUnblockedTaskIds: ['3'],
    frozenPendingApprovalIds: [gate.id],
    frozenPendingFeedbackIds: [],
    frozenOperations: [{ owner: 'guard', name: 'publish' }],
    attestationRevision: 'r1',
    attestedAt: clock,
    maxStaleMs: 60_000,
  };
  const waiting = { isIdle: true, hasPendingMessages: false, awaitingInput: false, pendingApprovalCount: 1 };
  expect(wakePlacement({ ...waiting, scopedWaitAdmission: scope }, clock).kind).toBe('scoped');
  // Cloud never supplies an attestation: a wake past a wait fails closed, a normal one still passes.
  expect(wakePlacement(waiting, clock)).toEqual({ kind: 'defer', reason: 'host_unattested' });
  expect(wakePlacement({ ...waiting, pendingApprovalCount: 0 }, clock)).toEqual({ kind: 'normal' });
  const fence = new ScopedWaitExecutionFence();
  const release = fence.bind(scope, () => true);
  const perform = vi.fn(async () => 'ran');
  const run = (name: string, args: readonly unknown[], patch?: readonly unknown[]) => {
    const call = { operation: { kind: 'codemode', name }, callId: name, args, effect: 'session' };
    return dispatchOperation({
      call,
      scopedWaitFence: fence.capture(call),
      perform,
      sessionId: SESSION,
      hooks: patch ? [{ owner: 'hook', event: 'operation_before', handle: () => ({ args: patch }) }] : [],
      ledger: createGrantLedger(),
      onError: fail,
    });
  };
  const blocked = { status: 'blocked', code: 'operation/scoped-wait' };
  expect(await run('tasks.upsert', [{ id: 1 }])).toMatchObject(blocked);
  expect(await run('tasks.upsert', [{ id: 3 }], [{ id: 1 }])).toMatchObject(blocked);
  expect(await run('unknown.write', [{ id: 3 }])).toMatchObject(blocked);
  expect(perform).not.toHaveBeenCalled();
  expect(await run('tasks.upsert', [{ id: 3 }])).toMatchObject({ status: 'executed' });
  release();

  // TP7: one alert for one overdue revision, with no model call and no task text.
  const notify = vi.fn(async (_request: unknown) => undefined);
  const complete = vi.fn();
  const check = createIdleCheck({
    invocation: { runExit: Effect.runPromiseExit },
    execution: {
      sessionId: SESSION,
      model: { provider: 'test', id: 'model' },
      toolCompletion: { complete },
      textCompletion: { available: () => false },
      client: { notify },
      session: {
        admissionReady: true,
        activity: async () => ({ isIdle: true, hasPendingMessages: false }),
        // oxlint-disable-next-line no-empty-function -- No transcript: the alert must not depend on one.
        entriesNewestFirst: async function* () {},
      },
    },
    enabled: () => true,
    eligible: () => true,
    backgroundWork: () => ({ items: [], errors: [] }),
    holdChanged: () => undefined,
    pollMs: 5,
    settleMs: () => 0,
    stalls: async () => overdueReviews((await store.readFresh()).tasks, overdueAt),
    onError: fail,
  });
  for (let pass = 0; pass < 2; pass++) {
    check.started();
    check.settled();
    check.attention({ phase: 'idle', awaitingInput: false, idleEpoch: 'run ' + String(pass) });
    await check.idle();
  }
  check.dispose();
  expect(notify).toHaveBeenCalledOnce();
  expect(JSON.stringify(notify.mock.calls)).not.toContain('Draft the notes');
  expect(complete).not.toHaveBeenCalled();

  // TP8: the chart's request opens as that exact id and revision on web and phone. Opening it decides nothing.
  const input = {
    ...seat,
    authorityPartition: JSON.stringify([WORKSPACE, SESSION]),
    live: true,
    current: () => true,
    timeZone: 'UTC',
    asOf: overdueAt,
  };
  const listed = await createApprovalProgress(requests.approval).read([input], owner);
  expect((await createFeedbackProgress(requests.feedback).read([input], owner)).items).toEqual([]);
  const item = listed.items.find((row) => row.id === escalated.id);
  if (!item) throw new Error('The escalation is missing from the chart.');
  expect(item).toMatchObject({ kind: 'approval', revision: revised.revision, canResolve: true });
  const ref = { ...item, expectedRevision: item.revision };
  const session = { canInteract: true, attach: 'attached', summary: { id: SESSION, workspaceId: WORKSPACE } };
  expect(resolveOrgActionTarget('local', ref, { [SESSION]: session })).toMatchObject({
    kind: 'home',
    intent: { sessionId: SESSION, requestId: escalated.id, revision: revised.revision },
  });
  const tap = { hostRef: 'local', sessionId: SESSION, refKind: 'approval', refId: ref.id, directReview: true };
  expect(trustedSessionTap({ ...tap, refRevision: ref.expectedRevision }, () => true)).toMatchObject({
    refId: escalated.id,
    refRevision: revised.revision,
    directReview: true,
  });
  expect(trustedSessionTap(tap, () => true)).toBeUndefined();
  expect(await requests.approvals.get(escalated.id)).toMatchObject({ state: 'pending', revision: revised.revision });

  // Deciding is a separate submission against the revision that was read, and leaves the execution approval waiting.
  await expect(requests.approval.decide(escalated.id, 1, 'approve', undefined, owner)).rejects.toMatchObject({
    status: 409,
  });
  await requests.approval.decide(escalated.id, revised.revision, 'approve', undefined, owner);
  clock = link.expiresAt;
  expect((await requests.approvals.list({ states: ['pending'] })).map((row) => row.id)).toEqual([gate.id]);
  await requests.close();

  // Verification, not the return or the approval, completes the task once and frees the dependent.
  const resumed = createTaskObligationService(store, () => true);
  await resumed.verify({ ...intent, passed: true, evidenceRef: 'draft:1' });
  await resumed.verify({ ...intent, passed: true, evidenceRef: 'draft:1' });
  const done = await openTasks().readAsync();
  expect(done.tasks[0]).toMatchObject({ status: 'completed', outcomeObligations: [{ state: 'verified' }] });
  expect(done.completionEvents).toMatchObject([{ ...seat, taskId: 1, kind: 'task_completed' }]);
  expect(overdueReviews(done.tasks, overdueAt)).toEqual([]);
  const readers = taskProgressReaders();
  readers.attach(() => ({ ...seat, project: () => projectTasks(done, 'g') }));
  expect(readers.read([input])).toMatchObject([{ thisWeek: { completedTasks: 1 }, overdue: 0 }]);
  const events: Fields[] = [];
  observeTaskCommit(before, done, (_name, fields) => events.push(fields));
  expect(events.map((event) => event['autonomy.kind'])).toEqual(
    expect.arrayContaining(['handoff', 'completion', 'verified']),
  );
  expect(JSON.stringify(events)).not.toMatch(/writer|Draft|changelog/u);
});
