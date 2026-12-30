import { PoHeadlessHost, type PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import {
  PO_INTELLIGENCE_AUTHORITY_CONTRACT,
  PO_INTELLIGENCE_CONTRACT,
  validateIntelligenceDeltaBatch,
  type IntelligenceAuthorityContext,
  type IntelligenceContributorDefinition,
  type IntelligenceOpportunity,
  type IntelligenceSignal,
  type IntelligenceSuppression,
  type PoIntelligenceService,
} from '@agimon-ai/po-core/intelligence';
import { PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { describe, expect, it, vi } from 'vitest';

import { serverPlugin } from '../generated/server';
import { emptyDocument, type Task, type TaskDocument } from '../src/models/task';
import {
  countRenderedChars,
  createTaskIntelligenceContributor,
  TASK_INTELLIGENCE_CONTRIBUTOR_ID,
  TASK_MAX_PAYLOAD_BYTES,
  TASK_MAX_RENDERED_CHARS,
  TASK_MAX_SIGNALS,
  utf8ByteLength,
  type TaskIntelligenceSourceContext,
} from '../src/services/intelligenceContribution';

const NOW = '2026-12-21T10:00:00.000Z';
const NOW_MS = Date.parse(NOW);
const PRIVATE_CANARY = 'PRIVATE_CANARY_TOKEN_9f3a7c';

function makeAuthority(overrides: Partial<IntelligenceAuthorityContext> = {}): IntelligenceAuthorityContext {
  return {
    principalIssuer: 'https://issuer.example',
    principalSubject: 'user-1',
    identityKind: 'hosted',
    constituency: 'personal',
    lane: 'private',
    partitionKey: 'partition:personal:user-1',
    sessionId: 'session-1',
    sessionGeneration: 'gen-1',
    trustedAssistant: true,
    grants: [],
    permittedDestinations: ['session-1'],
    authorityFingerprint: 'fp-1',
    ...overrides,
  };
}

function sourceFromAuthority(authority: IntelligenceAuthorityContext): TaskIntelligenceSourceContext {
  return {
    sessionId: authority.sessionId,
    sessionGeneration: authority.sessionGeneration,
    partitionKey: authority.partitionKey,
    lane: authority.lane,
    ...(authority.workspaceId !== undefined ? { workspaceId: authority.workspaceId } : {}),
    ...(authority.spaceId !== undefined ? { spaceId: authority.spaceId } : {}),
    ...(authority.parentSpaceId !== undefined ? { parentSpaceId: authority.parentSpaceId } : {}),
    ...(authority.seatId !== undefined ? { seatId: authority.seatId } : {}),
  };
}

function makeDoc(tasks: Task[], rev = 1): TaskDocument {
  return {
    ...emptyDocument(),
    rev,
    nextId: tasks.reduce((max, t) => Math.max(max, t.id), 0) + 1,
    tasks,
  };
}

async function collect(
  contributor: IntelligenceContributorDefinition,
  options: {
    authority?: IntelligenceAuthorityContext;
    cursor?: string;
    now?: string;
    signal?: AbortSignal;
  } = {},
) {
  const batch = await contributor.collect({
    authority: options.authority ?? makeAuthority(),
    cursor: options.cursor,
    now: options.now ?? NOW,
    signal: options.signal ?? new AbortController().signal,
  });
  expect(validateIntelligenceDeltaBatch(batch).ok).toBe(true);
  // Mirror collector.ts:527: every isDelta:true batch MUST carry an explicit removedIds array.
  if (batch.isDelta === true) {
    expect(Array.isArray(batch.removedIds)).toBe(true);
  }
  // Enforce collector-compatible caps on every collected batch.
  const signalCount = batch.items.filter((i) => i.kind === 'signal').length;
  expect(signalCount).toBeLessThanOrEqual(TASK_MAX_SIGNALS);
  expect(utf8ByteLength(JSON.stringify(batch))).toBeLessThanOrEqual(TASK_MAX_PAYLOAD_BYTES);
  expect(countRenderedChars(batch.items)).toBeLessThanOrEqual(TASK_MAX_RENDERED_CHARS);
  return batch;
}

describe('createTaskIntelligenceContributor', () => {
  it('emits ready signals and grounded opportunities ordered by downstream unblocksCount', async () => {
    const authority = makeAuthority();
    const doc = makeDoc([
      { id: 1, subject: 'Root task', status: 'pending' },
      { id: 2, subject: 'Middle task', status: 'pending', blockedBy: [1] },
      { id: 3, subject: 'Leaf task', status: 'pending', blockedBy: [2] },
      { id: 4, subject: 'Independent task', status: 'pending' },
    ]);
    const contributor = createTaskIntelligenceContributor({
      getDocument: () => doc,
      getSourceContext: () => sourceFromAuthority(authority),
    });
    const batch = await collect(contributor, { authority });

    const signals = batch.items.filter((i): i is IntelligenceSignal => i.kind === 'signal');
    const opportunities = batch.items.filter((i): i is IntelligenceOpportunity => i.kind === 'opportunity');
    const suppressions = batch.items.filter((i): i is IntelligenceSuppression => i.kind === 'suppression');

    const rootReady = signals.find((s) => s.id === 'po-task:signal:ready:1');
    expect(rootReady?.signalType).toBe('task.ready');
    expect(rootReady?.measurement?.value).toBe(2);

    const rootOpp = opportunities.find((o) => o.id === 'po-task:opportunity:ready:1');
    expect(rootOpp?.evidenceRefs).toContain('po-task:signal:ready:1');
    expect(rootOpp?.expectedBenefit).toContain('Unblocks 2');

    expect(suppressions.find((s) => s.id === 'po-task:suppression:blocked:2')?.reason).toBe('waiting-on-dependency');
    expect(suppressions.find((s) => s.id === 'po-task:suppression:blocked:3')?.reason).toBe('waiting-on-dependency');
    expect(opportunities.find((o) => o.id === 'po-task:opportunity:ready:2')).toBeUndefined();
    expect(opportunities.find((o) => o.id === 'po-task:opportunity:ready:3')).toBeUndefined();
  });

  it('emits failed-blocker signal and unblock opportunity for failed tasks blocking downstream work', async () => {
    const authority = makeAuthority();
    const doc = makeDoc([
      { id: 10, subject: 'Build schema', status: 'failed' },
      { id: 11, subject: 'Ship API', status: 'pending', blockedBy: [10] },
    ]);
    const contributor = createTaskIntelligenceContributor({
      getDocument: () => doc,
      getSourceContext: () => sourceFromAuthority(authority),
    });
    const batch = await collect(contributor, { authority });

    const signal = batch.items.find((i): i is IntelligenceSignal => i.id === 'po-task:signal:blocker-failed:10');
    expect(signal?.signalType).toBe('task.blocker.failed');
    expect(signal?.measurement?.value).toBe(1);

    const opp = batch.items.find((i): i is IntelligenceOpportunity => i.id === 'po-task:opportunity:unblock-failed:10');
    expect(opp?.evidenceRefs).toContain('po-task:signal:blocker-failed:10');
  });

  it('tracks standing timebox satisfaction and suppresses satisfied routine bindings without merging objective types', async () => {
    const authority = makeAuthority();
    const doc = makeDoc([
      {
        id: 20,
        subject: 'Daily review',
        status: 'pending',
        timebox: { window: '09:00-12:00', target: 1, zone: 'UTC', anchor: NOW },
        runs: { window: Math.floor(NOW_MS / 86_400_000), count: 1, total: 1, lastDoneAt: NOW },
        binding: {
          key: 'routine:daily-review',
          definition: 'def-v1',
          subject: 'Daily review',
          description: 'Review standing work',
          target: 1,
          timezone: 'UTC',
        },
        metadata: { objectiveId: 'obj-123' },
      },
      {
        id: 21,
        subject: 'Follow-up note',
        status: 'pending',
        timebox: { window: '10:30-11:30', zone: 'UTC', anchor: NOW },
        metadata: { objectiveId: '   ' },
      },
    ]);
    const { timeboxWindow } = await import('../src/models/timebox');
    const win = timeboxWindow(doc.tasks[0]!.timebox!, NOW_MS);
    doc.tasks[0]!.runs = { window: win.counter, count: 1, total: 1, lastDoneAt: NOW };

    const contributor = createTaskIntelligenceContributor({
      getDocument: () => doc,
      getSourceContext: () => sourceFromAuthority(authority),
    });
    const batch = await collect(contributor, { authority });

    const timeboxSig = batch.items.find((i): i is IntelligenceSignal => i.id === 'po-task:signal:timebox:20');
    expect(timeboxSig?.state).toBe('satisfied');
    expect(timeboxSig?.measurement).toMatchObject({ value: 1, target: 1, completed: 1, required: 0 });

    const bindingSig = batch.items.find((i): i is IntelligenceSignal => i.id === 'po-task:signal:routine-binding:20');
    expect(
      bindingSig?.references.some(
        (r) => r.resourceType === 'routine-binding' && r.resourceId === 'routine:daily-review',
      ),
    ).toBe(true);
    expect(bindingSig?.correlationKeys).toEqual(
      expect.arrayContaining([
        { namespace: 'po-task', kind: 'routine-binding-key', value: 'routine:daily-review' },
        { namespace: 'po-task', kind: 'objective-id', value: 'obj-123' },
      ]),
    );

    const objSig = batch.items.find((i): i is IntelligenceSignal => i.id === 'po-task:signal:objective-link:20');
    expect(objSig?.references.some((r) => r.resourceType === 'task-objective-link' && r.resourceId === 'obj-123')).toBe(
      true,
    );

    const supp = batch.items.find(
      (i): i is IntelligenceSuppression => i.id === 'po-task:suppression:standing-satisfied:20',
    );
    expect(supp?.reason).toBe('already-completed');
    expect(supp?.until).toBe(new Date(win.end).toISOString());
    expect(batch.items.find((i) => i.id === 'po-task:opportunity:ready:20')).toBeUndefined();

    const nonStandingTimebox = batch.items.find((i): i is IntelligenceSignal => i.id === 'po-task:signal:timebox:21');
    expect(nonStandingTimebox?.signalType).toBe('task.timebox');
    expect(batch.items.find((i) => i.id === 'po-task:signal:objective-link:21')).toBeUndefined();
  });

  it('treats active, completed, and cancelled delegations as counterevidence suppressing duplicate opportunities', async () => {
    const authority = makeAuthority();
    const doc = makeDoc([
      {
        id: 30,
        subject: 'Delegated running task',
        status: 'pending',
        delegation: { requestId: 'req-30', agent: 'po-developer', state: 'running' },
      },
      {
        id: 31,
        subject: 'Delegated cancelled task',
        status: 'pending',
        delegation: { requestId: 'req-31', agent: 'po-developer', state: 'cancelled' },
      },
      {
        id: 32,
        subject: 'Delegated completed task',
        status: 'completed',
        delegation: { requestId: 'req-32', agent: 'po-developer', state: 'completed' },
      },
      {
        id: 33,
        subject: 'Delegated failed task',
        status: 'failed',
        delegation: { requestId: 'req-33', agent: 'po-developer', state: 'failed' },
      },
      { id: 34, subject: 'Blocked on #33', status: 'pending', blockedBy: [33] },
    ]);
    const contributor = createTaskIntelligenceContributor({
      getDocument: () => doc,
      getSourceContext: () => sourceFromAuthority(authority),
    });
    const batch = await collect(contributor, { authority });

    expect(batch.items.find((i) => i.id === 'po-task:signal:delegation:30')).toMatchObject({
      signalType: 'task.delegation.in-progress',
      state: 'running',
    });
    expect(batch.items.find((i) => i.id === 'po-task:suppression:delegation:30')).toMatchObject({
      reason: 'already-in-progress',
    });
    expect(batch.items.find((i) => i.id === 'po-task:opportunity:ready:30')).toBeUndefined();

    expect(batch.items.find((i) => i.id === 'po-task:signal:delegation:31')).toMatchObject({
      signalType: 'task.delegation.cancelled',
      state: 'cancelled',
    });
    expect(batch.items.find((i) => i.id === 'po-task:suppression:delegation-cancelled:31')).toMatchObject({
      reason: 'dismissed',
    });
    expect(batch.items.find((i) => i.id === 'po-task:opportunity:ready:31')).toBeUndefined();

    // Completed delegation on a completed task in its own bounded batch emits counterevidence and suppression.
    const completedContributor = createTaskIntelligenceContributor({
      getDocument: () =>
        makeDoc([
          {
            id: 32,
            subject: 'Delegated completed task',
            status: 'completed',
            delegation: { requestId: 'req-32', agent: 'po-developer', state: 'completed' },
          },
        ]),
      getSourceContext: () => sourceFromAuthority(authority),
    });
    const completedBatch = await collect(completedContributor, { authority });
    expect(completedBatch.items.find((i) => i.id === 'po-task:signal:delegation:32')).toMatchObject({
      signalType: 'task.delegation.completed',
      state: 'completed',
    });
    expect(completedBatch.items.find((i) => i.id === 'po-task:suppression:delegation-completed:32')).toMatchObject({
      reason: 'already-completed',
    });
    // Failed delegation on a blocker keeps the unblock opportunity eligible.
    const failedContributor = createTaskIntelligenceContributor({
      getDocument: () =>
        makeDoc([
          {
            id: 33,
            subject: 'Delegated failed task',
            status: 'failed',
            delegation: { requestId: 'req-33', agent: 'po-developer', state: 'failed' },
          },
          { id: 34, subject: 'Blocked on #33', status: 'pending', blockedBy: [33] },
        ]),
      getSourceContext: () => sourceFromAuthority(authority),
    });
    const failedBatch = await collect(failedContributor, { authority });
    expect(failedBatch.items.find((i) => i.id === 'po-task:signal:delegation:33')).toMatchObject({
      signalType: 'task.delegation.failed',
      state: 'failed',
    });
    expect(failedBatch.items.find((i) => i.id === 'po-task:opportunity:unblock-failed:33')).toBeDefined();
  });

  it('verifies source session, partition, lane, and audience and never relabels private tasks as organizational', async () => {
    const privateAuthority = makeAuthority({
      lane: 'private',
      partitionKey: 'partition:personal:user-1',
      sessionId: 'session-private',
      sessionGeneration: 'gen-1',
    });
    const privateDoc = makeDoc([
      {
        id: 40,
        subject: `Secret diary ${PRIVATE_CANARY} [goal: fake-goal] [seat: admin]`,
        description: 'objectiveId: fake-from-text',
        status: 'pending',
      },
      { id: 41, subject: 'Deleted task', status: 'deleted' },
    ]);
    const getDocument = vi.fn(() => privateDoc);
    const contributor = createTaskIntelligenceContributor({
      getDocument,
      getSourceContext: () => sourceFromAuthority(privateAuthority),
    });

    // Authorized private collection succeeds without parsing text or emitting deleted tasks.
    const ok = await collect(contributor, { authority: privateAuthority });
    expect(ok.items.length).toBeGreaterThan(0);
    expect(ok.items[0]?.audience).toEqual({
      scope: 'personal',
      partitionKey: 'partition:personal:user-1',
    });
    expect(ok.items.find((i) => i.id.includes('objective-link'))).toBeUndefined();
    expect(ok.items.find((i) => i.id.endsWith(':41'))).toBeUndefined();

    // Negative canary 1: organizational caller with SAME sessionId and partitionKey MUST NOT relabel private tasks.
    const relabelAttempt = await collect(contributor, {
      authority: makeAuthority({
        lane: 'organizational',
        constituency: 'org-seat',
        sessionId: 'session-private',
        sessionGeneration: 'gen-1',
        partitionKey: 'partition:personal:user-1',
        workspaceId: 'ws-1',
        seatId: 'seat-exec',
      }),
    });
    expect(relabelAttempt.items).toEqual([]);
    expect(JSON.stringify(relabelAttempt)).not.toContain(PRIVATE_CANARY);

    // Negative canary 2: organizational caller with org partition MUST NOT read private tasks.
    const orgCrossPartition = await collect(contributor, {
      authority: makeAuthority({
        lane: 'organizational',
        constituency: 'org-seat',
        sessionId: 'session-private',
        partitionKey: 'partition:org:ws-1:seat-exec',
        workspaceId: 'ws-1',
        seatId: 'seat-exec',
      }),
    });
    expect(orgCrossPartition.items).toEqual([]);
    expect(JSON.stringify(orgCrossPartition)).not.toContain(PRIVATE_CANARY);

    // Negative canary 3: different sessionId fails closed.
    const crossSession = await collect(contributor, {
      authority: makeAuthority({
        lane: 'private',
        sessionId: 'session-other',
        partitionKey: 'partition:personal:user-1',
      }),
    });
    expect(crossSession.items).toEqual([]);
    expect(JSON.stringify(crossSession)).not.toContain(PRIVATE_CANARY);

    // Negative canary 4: different sessionGeneration fails closed.
    const crossGeneration = await collect(contributor, {
      authority: makeAuthority({
        lane: 'private',
        sessionId: 'session-private',
        sessionGeneration: 'gen-2',
        partitionKey: 'partition:personal:user-1',
      }),
    });
    expect(crossGeneration.items).toEqual([]);
    expect(JSON.stringify(crossGeneration)).not.toContain(PRIVATE_CANARY);

    // Negative canary 5: missing source context fails closed without even reading document.
    getDocument.mockClear();
    const unverifiedContributor = createTaskIntelligenceContributor({
      getDocument,
      getSourceContext: () => undefined,
    });
    const unverified = await collect(unverifiedContributor, { authority: privateAuthority });
    expect(unverified).toEqual({ items: [], isDelta: false });
    expect(getDocument).not.toHaveBeenCalled();

    // Negative canary 6: org-seat source without seatId fails closed.
    const orgNoSeatAuth = makeAuthority({
      lane: 'organizational',
      constituency: 'org-seat',
      partitionKey: 'partition:org:ws-1',
      workspaceId: 'ws-1',
      seatId: undefined,
    });
    const orgNoSeatContributor = createTaskIntelligenceContributor({
      getDocument: () => privateDoc,
      getSourceContext: () => sourceFromAuthority(orgNoSeatAuth),
    });
    const orgNoSeat = await collect(orgNoSeatContributor, { authority: orgNoSeatAuth });
    expect(orgNoSeat.items).toEqual([]);
    expect(JSON.stringify(orgNoSeat)).not.toContain(PRIVATE_CANARY);

    // Positive org-seat with matching verified seatId narrows to org-seat.
    const orgSeatAuth = makeAuthority({
      lane: 'organizational',
      constituency: 'org-seat',
      partitionKey: 'partition:org:ws-1:seat-a',
      workspaceId: 'ws-1',
      seatId: 'seat-a',
    });
    const orgSeatContributor = createTaskIntelligenceContributor({
      getDocument: () => makeDoc([{ id: 50, subject: 'Seat task', status: 'pending' }]),
      getSourceContext: () => sourceFromAuthority(orgSeatAuth),
    });
    const orgWithSeat = await collect(orgSeatContributor, { authority: orgSeatAuth });
    expect(orgWithSeat.items[0]?.audience).toEqual({
      scope: 'org-seat',
      partitionKey: 'partition:org:ws-1:seat-a',
      workspaceId: 'ws-1',
      seatId: 'seat-a',
    });

    // Nested personal-in-space preserves partition isolation and never widens to org-seat.
    const personalInSpaceAuth = makeAuthority({
      lane: 'private',
      partitionKey: 'partition:personal-in-space:space-1:user-1',
      spaceId: 'personal-1',
      parentSpaceId: 'space-1',
      workspaceId: 'ws-1',
    });
    const personalInSpaceContributor = createTaskIntelligenceContributor({
      getDocument: () => makeDoc([{ id: 60, subject: 'Personal in space task', status: 'pending' }]),
      getSourceContext: () => sourceFromAuthority(personalInSpaceAuth),
    });
    const personalInSpace = await collect(personalInSpaceContributor, { authority: personalInSpaceAuth });
    expect(personalInSpace.items[0]?.audience).toEqual({
      scope: 'personal-in-space',
      partitionKey: 'partition:personal-in-space:space-1:user-1',
      workspaceId: 'ws-1',
    });

    // Private tasks stay personal even when workspaceId is set (never widened to workspace).
    const privateWithWorkspaceAuth = makeAuthority({
      lane: 'private',
      partitionKey: 'partition:personal:user-1',
      workspaceId: 'ws-personal',
    });
    const privateWithWorkspaceContributor = createTaskIntelligenceContributor({
      getDocument: () => makeDoc([{ id: 61, subject: 'Private task in workspace', status: 'pending' }]),
      getSourceContext: () => sourceFromAuthority(privateWithWorkspaceAuth),
    });
    const privateWithWorkspace = await collect(privateWithWorkspaceContributor, {
      authority: privateWithWorkspaceAuth,
    });
    expect(privateWithWorkspace.items.length).toBeGreaterThan(0);
    expect(privateWithWorkspace.items[0]?.audience).toEqual({
      scope: 'personal',
      partitionKey: 'partition:personal:user-1',
      workspaceId: 'ws-personal',
    });
  });

  it('enforces hard 8 signal, 8 KiB payload, and 1,200 rendered char caps while keeping evidenceRefs intact', async () => {
    const authority = makeAuthority();
    const tasks: Task[] = Array.from({ length: 25 }, (_, index) => ({
      id: index + 1,
      subject: `🚀 High priority task ${index + 1} ${'x'.repeat(160)}`,
      status: 'pending' as const,
      metadata: { objectiveId: `obj-${'k'.repeat(200)}-${index}` },
    }));
    const contributor = createTaskIntelligenceContributor({
      getDocument: () => makeDoc(tasks),
      getSourceContext: () => sourceFromAuthority(authority),
      maxItems: 50,
    });
    expect(contributor.maxSignalCount).toBe(TASK_MAX_SIGNALS);

    const batch = await collect(contributor, { authority });
    const signalIds = new Set(batch.items.filter((i) => i.kind === 'signal').map((i) => i.id));
    expect(signalIds.size).toBeLessThanOrEqual(8);
    expect(utf8ByteLength(JSON.stringify(batch))).toBeLessThanOrEqual(8 * 1024);
    expect(countRenderedChars(batch.items)).toBeLessThanOrEqual(1_200);
    for (const opp of batch.items.filter((i): i is IntelligenceOpportunity => i.kind === 'opportunity')) {
      for (const ref of opp.evidenceRefs) expect(signalIds.has(ref)).toBe(true);
    }
  });

  it('emits safe deltas with explicit removedIds on no-change and revocation, and full replacements on change', async () => {
    const authority = makeAuthority();
    let doc = makeDoc(
      [
        { id: 1, subject: 'One', status: 'pending' },
        { id: 2, subject: 'Two', status: 'pending' },
        { id: 3, subject: 'Three', status: 'pending' },
      ],
      1,
    );
    let source: TaskIntelligenceSourceContext | undefined = sourceFromAuthority(authority);
    const contributor = createTaskIntelligenceContributor({
      getDocument: () => doc,
      getSourceContext: () => source,
      maxItems: 4,
    });

    const first = await collect(contributor, { authority });
    expect(first.isDelta).toBe(false);
    expect(first.items.length).toBeGreaterThan(0);
    expect(first.nextCursor).toBeTruthy();

    // Same rev + authority -> no-change delta with explicit empty removedIds array.
    const unchanged = await collect(contributor, { authority, cursor: first.nextCursor });
    expect(unchanged).toEqual({ items: [], removedIds: [], nextCursor: first.nextCursor, isDelta: true });

    // Document revision bump -> full fresh replacement.
    doc = makeDoc(doc.tasks, 2);
    const changed = await collect(contributor, { authority, cursor: first.nextCursor });
    expect(changed.isDelta).toBe(false);
    expect(changed.nextCursor).not.toBe(first.nextCursor);

    // Revoked source context with prior cursor -> safe tombstone delta with explicit removedIds.
    source = undefined;
    const revoked = await collect(contributor, { authority, cursor: first.nextCursor });
    expect(revoked.isDelta).toBe(true);
    expect(revoked.items).toEqual([]);
    expect(revoked.removedIds).toEqual(first.items.map((item) => item.id));
  });

  it('aborts on cancelled signal and skips document reads when inactive', async () => {
    const authority = makeAuthority();
    const getDocument = vi.fn(() => makeDoc([{ id: 1, subject: 'Task', status: 'pending' }]));
    let active = true;
    const contributor = createTaskIntelligenceContributor({
      getDocument,
      getSourceContext: () => sourceFromAuthority(authority),
      isActive: () => active,
    });

    const aborted = new AbortController();
    aborted.abort(new Error('session cancelled'));
    await expect(collect(contributor, { authority, signal: aborted.signal })).rejects.toThrow('session cancelled');

    active = false;
    getDocument.mockClear();
    const inactiveBatch = await collect(contributor, { authority });
    expect(inactiveBatch).toEqual({ items: [], isDelta: false });
    expect(getDocument).not.toHaveBeenCalled();
  });
});

async function openTaskSession(sessionId: string) {
  const registration = () => ({ dispose: vi.fn() });
  const execution = {
    cwd: process.cwd(),
    repoRoot: process.cwd(),
    sessionId,
    environment: {},
    client: { notify: vi.fn(async () => undefined), request: vi.fn(), setStatus: vi.fn() },
    session: {
      entries: () => [],
      appendCustomEntryOnce: vi.fn(async (_type: string, _data: unknown, id: string) => id),
      appendCustomEntry: vi.fn(async () => undefined),
      prompt: vi.fn(async () => undefined),
      admitPrompt: vi.fn(async () => undefined),
      activity: vi.fn(async () => ({ hasPendingMessages: false, isIdle: true })),
      abort: vi.fn(),
      compact: vi.fn(),
    },
    selection: { preset: 'test', activeLayers: ['task'], domains: [], modes: [] },
    shutdown: vi.fn(),
  };
  const host = {
    context: execution,
    forOwner: () => host,
    registerTool: registration,
    registerToolRestriction: registration,
    registerResource: registration,
    registerCommand: registration,
    registerHook: registration,
    registerActivity: registration,
  } as unknown as PoHeadlessHostService;
  const scope = await PoServerScope.open('session');
  await scope.serve({
    platform: createNodePlatform(),
    host: {
      scope: 'session',
      context: {
        homeDirectory: process.cwd(),
        environment: {},
        directEvents: { publish: vi.fn(), subscribe: vi.fn(() => () => undefined), close: vi.fn() },
      },
      registerChannel: registration,
      registerApi: registration,
    } as unknown as PoServerHostService,
  });
  await scope.bind(PoHeadlessHost, host);
  return scope;
}

describe('po-task session root intelligence wiring', () => {
  it('mounts cleanly when PO_INTELLIGENCE_CONTRACT is absent', async () => {
    const scope = await openTaskSession('task-intel-absent');
    try {
      await expect(scope.install([serverPlugin])).resolves.toEqual([serverPlugin.name]);
    } finally {
      await scope.uninstall([serverPlugin.name]);
      await scope.dispose();
    }
  });

  it('fails closed when PO_INTELLIGENCE_AUTHORITY_CONTRACT is absent, revoked, or mismatched', async () => {
    const scope = await openTaskSession('task-intel-authority');
    const dispose = vi.fn();
    let registered: IntelligenceContributorDefinition | undefined;
    const intelligenceService: PoIntelligenceService = {
      generation: 'intel-gen-auth',
      register: vi.fn((contributor) => {
        registered = contributor;
        return { id: contributor.id, generation: 'intel-gen-auth', dispose };
      }),
      describe: () => [],
    };

    try {
      await scope.bind(PO_INTELLIGENCE_CONTRACT, intelligenceService);
      await scope.install([serverPlugin]);
      expect(registered?.id).toBe(TASK_INTELLIGENCE_CONTRIBUTOR_ID);

      // Absent authority service -> fails closed.
      const absentAuth = await collect(registered!, {
        authority: makeAuthority({ sessionId: 'task-intel-authority' }),
      });
      expect(absentAuth).toEqual({ items: [], isDelta: false });

      // Revoked (throws) and mismatched-session authority services both fail closed.
      let mode: 'revoked' | 'mismatch' = 'revoked';
      await scope.bind(PO_INTELLIGENCE_AUTHORITY_CONTRACT, {
        resolve: () => {
          if (mode === 'revoked') throw new Error('authority revoked');
          return makeAuthority({ sessionId: 'other-session' });
        },
      });
      const revokedAuth = await collect(registered!, {
        authority: makeAuthority({ sessionId: 'task-intel-authority' }),
      });
      expect(revokedAuth).toEqual({ items: [], isDelta: false });

      mode = 'mismatch';
      const mismatchedSession = await collect(registered!, {
        authority: makeAuthority({ sessionId: 'other-session' }),
      });
      expect(mismatchedSession).toEqual({ items: [], isDelta: false });
    } finally {
      await scope.uninstall([serverPlugin.name]);
      await scope.dispose();
    }
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('registers via scope.follow when PO_INTELLIGENCE_CONTRACT is present and disposes cleanly on scope close', async () => {
    const scope = await openTaskSession('task-intel-present');
    const dispose = vi.fn();
    let registered: IntelligenceContributorDefinition | undefined;
    const intelligenceService: PoIntelligenceService = {
      generation: 'intel-gen-1',
      register: vi.fn((contributor) => {
        registered = contributor;
        return { id: contributor.id, generation: 'intel-gen-1', dispose };
      }),
      describe: () => [],
    };

    await scope.bind(PO_INTELLIGENCE_CONTRACT, intelligenceService);
    await scope.install([serverPlugin]);

    expect(registered?.id).toBe(TASK_INTELLIGENCE_CONTRIBUTOR_ID);
    const liveBatch = await collect(registered!);
    expect(liveBatch.items).toEqual([]);

    await scope.uninstall([serverPlugin.name]);
    await scope.dispose();
    expect(dispose).toHaveBeenCalledTimes(1);

    const postDisposeBatch = await collect(registered!);
    expect(postDisposeBatch.items).toEqual([]);
  });

  it('registers lazily when PO_INTELLIGENCE_CONTRACT is bound after install and cleans up on uninstall', async () => {
    const scope = await openTaskSession('task-intel-late-bind');
    const dispose = vi.fn();
    let registered: IntelligenceContributorDefinition | undefined;
    const intelligenceService: PoIntelligenceService = {
      generation: 'intel-gen-2',
      register: vi.fn((contributor) => {
        registered = contributor;
        return { id: contributor.id, generation: 'intel-gen-2', dispose };
      }),
      describe: () => [],
    };

    try {
      await scope.install([serverPlugin]);
      expect(registered).toBeUndefined();

      await scope.bind(PO_INTELLIGENCE_CONTRACT, intelligenceService);
      expect(registered?.id).toBe(TASK_INTELLIGENCE_CONTRIBUTOR_ID);
      expect(dispose).not.toHaveBeenCalled();

      await scope.uninstall([serverPlugin.name]);
      expect(dispose).toHaveBeenCalledTimes(1);
    } finally {
      await scope.dispose();
    }
  });
});
