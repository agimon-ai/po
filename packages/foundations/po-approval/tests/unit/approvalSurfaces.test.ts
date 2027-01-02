import { buildContribution } from '@agimon-ai/po-core/pluginAbi';
import { Context, Effect } from 'effect';
import { Check } from 'typebox/value';
import { describe, expect, it, vi } from 'vitest';

import {
  createApprovalGlobalDecideMethod,
  createApprovalGlobalDismissMethod,
  createApprovalGlobalEvidenceMethod,
  createApprovalSnapshotMethod,
} from '../../src/extensions/(backend)/_lib/approval-methods.server';
import { createApprovalProgress } from '../../src/extensions/(backend)/_lib/progress';
import {
  createApprovalDecideMethod,
  createApprovalDismissMethod,
} from '../../src/extensions/workspaces/sessions/(backend)/method/_lib/approval-methods.server';
import approvalSessionRoot from '../../src/extensions/workspaces/sessions/(backend)/root.server';
import withdrawTool from '../../src/extensions/workspaces/sessions/(backend)/tool/approval-withdraw.server';
import {
  approvalGlobalDecideMethod,
  approvalGlobalDismissMethod,
  approvalSnapshotMethod,
} from '../../src/schemas/approvalMethods';
import type { ApprovalOpenRecord, ApprovalRoot } from '../../src/services/approvalRoot/type';
import { createApprovalSession } from '../../src/services/approvalSession';
import type { ApprovalSession, ApprovalSessionRoot } from '../../src/services/approvalSession/type';
import { createApprovalStore } from '../../src/services/approvalStore';
import { createApprovalRoot } from '../support/approvalRoot';
import { database } from '../support/database';

const SNAPSHOT_PAGE_SIZE = 50;
const rootOf = (session?: Partial<ApprovalSession>): ApprovalSessionRoot => ({
  current: () => session as ApprovalSession | undefined,
});

function handlerOf(method: ReturnType<typeof createApprovalDecideMethod>, caller: object = {}) {
  let handler: ((input: never, caller: object) => unknown) | undefined;
  method.register({ registerMethod: (_definition: unknown, fn: never) => (handler = fn) } as never);
  return (input: never) => handler!(input, caller);
}

describe('approval card methods', () => {
  it('answers only when the session keeps approvals, and turns a refusal into a message', async () => {
    const decide = vi.fn(async () => undefined);
    expect(
      await handlerOf(createApprovalDecideMethod(rootOf()))({ id: 'a', revision: 1, decision: 'approve' } as never),
    ).toMatchObject({ ok: false, message: 'Approvals are not kept in this session.' });
    expect(
      await handlerOf(createApprovalDecideMethod(rootOf({ decide })))({
        id: 'a',
        revision: 1,
        decision: 'deny',
      } as never),
    ).toEqual({ ok: true });
    expect(decide).toHaveBeenCalledWith('a', 1, 'deny', undefined, { hostOwner: false });
    await handlerOf(createApprovalDecideMethod(rootOf({ decide })))({
      id: 'a',
      revision: 1,
      decision: 'deny',
      feedback: 'Too long.',
    } as never);
    expect(decide).toHaveBeenLastCalledWith('a', 1, 'deny', 'Too long.', { hostOwner: false });
    await handlerOf(createApprovalDecideMethod(rootOf({ decide })), { hostOwner: true })({
      id: 'a',
      revision: 1,
      decision: 'approve',
    } as never);
    expect(decide).toHaveBeenLastCalledWith('a', 1, 'approve', undefined, { hostOwner: true });
    const message = 'Only an approved call that has not run can be dismissed.';
    const dismiss = vi.fn(async () => {
      throw new Error(message);
    });
    expect(await handlerOf(createApprovalDismissMethod(rootOf({ dismiss })))({ id: 'a' } as never)).toEqual({
      ok: false,
      message,
    });
    expect(await handlerOf(createApprovalDismissMethod(rootOf()))({ id: 'a' } as never)).toMatchObject({ ok: false });
  });
});

describe('approval_withdraw', () => {
  type WithdrawResult = { content: [{ type: 'text'; text: string }]; details: { withdrawn: boolean } };
  const run = async (root: ApprovalSessionRoot) => {
    // Builds the routed tool against this session root, as the host does beneath the session root.
    const tool = await Effect.runPromise(
      buildContribution(withdrawTool, Context.make(approvalSessionRoot.tag, root) as Context.Context<never>),
    );
    const result = (await tool.execute(
      'call',
      { id: 'a1' },
      undefined,
      undefined,
      undefined as never,
    )) as WithdrawResult;
    return { text: result.content[0].text, withdrawn: result.details.withdrawn };
  };

  it('withdraws a pending request and says plainly when there was nothing to withdraw', async () => {
    expect(await run(rootOf())).toEqual({ text: 'Approvals are not kept in this session.', withdrawn: false });
    expect((await run(rootOf({ withdraw: async () => undefined }))).text).toContain('nothing to withdraw');
    const withdrawn = await run(rootOf({ withdraw: async () => ({ operation: { name: 'mail_send' } }) as never }));
    expect(withdrawn).toEqual({ text: 'Withdrew approval a1. mail_send will not run.', withdrawn: true });
  });
});

describe('approval store', () => {
  it('filters by session, state and revision', async () => {
    let n = 0;
    const store = await createApprovalStore({ database: await database(), id: () => `r${++n}` });
    const base = {
      toolCallId: 't',
      operation: { kind: 'tool', name: 'x' },
      requirement: 'ask',
      description: { title: 'X' },
    };
    await store.insert({ ...base, sessionId: 's1' } as never);
    await store.insert({ ...base, sessionId: 's2' } as never);
    expect((await store.list({ sessionId: 's2' })).map((record) => record.id)).toEqual(['r2']);
    expect(await store.list({ states: [] })).toEqual([]);
    expect(await store.list({ states: ['pending'] })).toHaveLength(2);
    expect(await store.update('r1', ['pending'], { state: 'denied' }, 9)).toBeUndefined();
    expect(await store.update('missing', ['pending'], { state: 'denied' })).toBeUndefined();
    expect((await store.update('r1', ['pending'], { state: 'denied' }, 1))?.revision).toBe(2);
    await store.close();
  });

  it.each([
    'UNIQUE constraint failed: agimon_ai_po_approva_e6c1ec47_requests.session_id, agimon_ai_po_approva_e6c1ec47_requests.conflict_key',
    'duplicate key value violates unique constraint "approval_requests_session_pending_conflict"',
  ])('maps a concurrent pending approval to its domain conflict: %s', async (message) => {
    const db = await database();
    const store = await createApprovalStore({ database: db });
    vi.spyOn(db, 'transaction').mockRejectedValueOnce(new Error(message));
    await expect(
      store.insert({
        sessionId: 's',
        toolCallId: 'c',
        operation: { kind: 'tool', name: 'send' },
        requirement: 'ask',
        description: { title: 'Send?', summary: '' },
        input: {},
        conflictKey: 'send',
      }),
    ).rejects.toMatchObject({
      code: 'approval/conflict',
      message: expect.stringContaining('approval.withdraw({ id })'),
    });
    await store.close();
  });

  it('leaves the database open when it cannot be prepared', async () => {
    const close = vi.fn(async () => undefined);
    const broken = { ...(await database()), transaction: async () => Promise.reject(new Error('locked')), close };
    await expect(createApprovalStore({ database: broken as never })).rejects.toThrow('locked');
    expect(close).not.toHaveBeenCalled();
  });

  it('stores new calls in columns and conditions transitions on both state and revision', async () => {
    const db = await database();
    const store = await createApprovalStore({ database: db, id: () => 'new', now: () => 0 });
    try {
      const record = await store.insert({
        sessionId: 's',
        toolCallId: 'c',
        operation: { kind: 'tool', name: 'send' },
        requirement: 'ask',
        description: { title: 'Send?', summary: '' },
        input: undefined,
      });
      expect(await store.get(record.id)).toEqual(record);
      expect(await store.update(record.id, [], { state: 'denied' })).toBeUndefined();
      expect(await store.update(record.id, ['pending'], { state: 'approved', reason: 'waiting' }, 1)).toMatchObject({
        state: 'approved',
        revision: 2,
      });
      expect(await store.update(record.id, ['approved'], { state: 'denied' }, 1)).toBeUndefined();
      expect(await store.update(record.id, ['pending'], { state: 'denied' }, 2)).toBeUndefined();
      expect(
        await store.update(record.id, ['approved'], { state: 'failed', reason: undefined, result: null }, 2),
      ).toMatchObject({ state: 'failed', revision: 3, result: null });
      expect(
        await db.connection.get(
          'SELECT state, revision, reason, input_json, result_json FROM agimon_ai_po_approva_e6c1ec47_requests WHERE id = ?',
          record.id,
        ),
      ).toEqual({ state: 'failed', revision: 3, reason: null, input_json: null, result_json: 'null' });
    } finally {
      await store.close();
    }
  });

  it('never overwrites an existing receipt when an id collides', async () => {
    const store = await createApprovalStore({ database: await database(), id: () => 'same' });
    const request = {
      sessionId: 's',
      toolCallId: 'c',
      operation: { kind: 'tool' as const, name: 'send' },
      requirement: 'ask' as const,
      description: { title: 'Send?', summary: '' },
      input: { saved: true },
    };
    try {
      const original = await store.insert(request);
      await expect(store.insert({ ...request, sessionId: 'other' })).rejects.toThrow();
      expect(await store.get(original.id)).toEqual(original);
    } finally {
      await store.close();
    }
  });
});

describe('global persisted approval methods', () => {
  it('projects running and restarted uncertain outcomes, never replays them, and clears after delivery', async () => {
    const db = await database();
    const store = await createApprovalStore({ database: db });
    const root = createApprovalRoot({ store, onError: (error) => expect.fail(String(error)) });
    const { id } = await root.submit({
      sessionId: 'sleeping',
      toolCallId: 'in-flight',
      operation: { kind: 'tool', name: 'send' },
      requirement: 'human',
      description: { title: 'Send?', summary: 'To Ann' },
      input: { token: 'never-on-client' },
    });
    await store.update(id, ['pending'], { state: 'running' });
    const running = await handlerOf(createApprovalSnapshotMethod(root), { hostOwner: true })({ offset: 0 } as never);
    expect(running).toMatchObject({ cards: [{ id, state: 'running' }] });
    expect(Check(approvalSnapshotMethod.output, running)).toBe(true);
    root.dispose();

    const restartedStore = await createApprovalStore({ database: db });
    const restarted = createApprovalRoot({ store: restartedStore, onError: (error) => expect.fail(String(error)) });
    const snapshot = handlerOf(createApprovalSnapshotMethod(restarted), { hostOwner: true });
    const uncertain = await snapshot({ offset: 0 } as never);
    expect(uncertain).toMatchObject({
      cards: [{ id, state: 'interrupted', reason: expect.stringContaining('not retried') }],
    });
    expect(Check(approvalSnapshotMethod.output, uncertain)).toBe(true);
    expect(JSON.stringify(uncertain)).not.toContain('never-on-client');
    const run = vi.fn(async () => undefined);
    const admitMessage = vi.fn(async (_message: unknown) => undefined);
    const session = createApprovalSession({ root: restarted, sessionId: 'sleeping', session: { admitMessage } });
    session.service.registerExecutor('tool', run);
    session.start();
    await restarted.drain('sleeping');
    expect(run).not.toHaveBeenCalled();
    expect(admitMessage).toHaveBeenCalledOnce();
    expect(admitMessage.mock.calls[0]?.[0]).toMatchObject({ text: expect.stringContaining('Outcome uncertain') });
    expect(await snapshot({ offset: 0 } as never)).toEqual({ cards: [], nextOffset: null });
    session.dispose();
    restarted.dispose();
    await restartedStore.close();
  });

  it('projects a pending orphan without arguments, fences dismissal and never wakes or runs it', async () => {
    const store = await createApprovalStore({ database: await database() });
    const revive = vi.fn(async () => 'not_found' as const);
    let present = false;
    const root = createApprovalRoot({
      store,
      sessions: { isLive: () => present, dormant: () => [], revive },
      onError: (error) => expect.fail(String(error)),
    });
    try {
      const { id } = await root.submit({
        sessionId: 'gone',
        toolCallId: 'orphan',
        operation: { kind: 'tool', name: 'send' },
        requirement: 'human',
        description: { title: 'Send?', summary: '' },
        input: { token: 'never-on-client' },
      });
      const snapshot = await handlerOf(createApprovalSnapshotMethod(root), { hostOwner: true })({ offset: 0 } as never);
      expect(snapshot).toMatchObject({ cards: [{ id, state: 'pending', revision: 1, sessionGone: true }] });
      expect(Check(approvalSnapshotMethod.output, snapshot)).toBe(true);
      expect(JSON.stringify(snapshot)).not.toContain('never-on-client');
      const session = createApprovalSession({ root, sessionId: 'gone' });
      expect(await session.cards()).toMatchObject([{ id, sessionGone: true }]);
      const dismiss = handlerOf(createApprovalGlobalDismissMethod(root));
      expect(await dismiss({ sessionId: 'other', id, revision: 1 } as never)).toMatchObject({ ok: false });
      expect(await dismiss({ sessionId: 'gone', id, revision: 2 } as never)).toMatchObject({ ok: false });
      present = true;
      expect(await dismiss({ sessionId: 'gone', id, revision: 1 } as never)).toMatchObject({ ok: false });
      expect((await session.cards())[0]).not.toHaveProperty('sessionGone');
      present = false;
      expect(await dismiss({ sessionId: 'gone', id, revision: 1 } as never)).toEqual({ ok: true });
      expect(await dismiss({ sessionId: 'gone', id, revision: 1 } as never)).toMatchObject({ ok: false });
      expect(await root.open()).toEqual([]);
      expect(await store.get(id)).toMatchObject({ state: 'cancelled', revision: 2 });
      expect(revive).not.toHaveBeenCalled();
      session.dispose();
    } finally {
      root.dispose();
      await store.close();
    }
  });

  it('pages safe dormant cards without waking, rejects mismatched sessions and stale decisions', async () => {
    const store = await createApprovalStore({ database: await database() });
    const revive = vi.fn(async () => 'revived' as const);
    const root = createApprovalRoot({
      store,
      sessions: { isLive: () => false, dormant: () => [{ sessionId: 'sleeping' } as never], revive },
      onError: (error) => expect.fail(String(error)),
    });
    try {
      for (let n = 0; n <= SNAPSHOT_PAGE_SIZE; n++)
        await root.submit({
          sessionId: 'sleeping',
          toolCallId: `c${n}`,
          operation: { kind: 'tool', name: 'send' },
          requirement: 'human',
          description: { title: 'Send?', summary: 'To Ann' },
          input: { token: 'never-on-client' },
        });
      const snapshot = handlerOf(createApprovalSnapshotMethod(root), { hostOwner: true });
      const first = (await snapshot({ offset: 0 } as never)) as {
        cards: { id: string; revision: number }[];
        nextOffset: number;
      };
      expect(first.cards).toHaveLength(SNAPSHOT_PAGE_SIZE);
      expect(first.nextOffset).toBe(SNAPSHOT_PAGE_SIZE);
      expect(JSON.stringify(first)).not.toContain('never-on-client');
      expect(await snapshot({ offset: SNAPSHOT_PAGE_SIZE } as never)).toMatchObject({
        cards: [expect.any(Object)],
        nextOffset: null,
      });
      expect(revive).not.toHaveBeenCalled();
      const id = first.cards[0]!.id;
      const decide = handlerOf(createApprovalGlobalDecideMethod(root));
      expect(await decide({ sessionId: 'wrong', id, revision: 1, decision: 'approve' } as never)).toMatchObject({
        ok: false,
      });
      expect(await decide({ sessionId: 'sleeping', id, revision: 9, decision: 'approve' } as never)).toMatchObject({
        ok: false,
      });
      expect(revive).not.toHaveBeenCalled();
      expect(await decide({ sessionId: 'sleeping', id, revision: 1, decision: 'approve' } as never)).toEqual({
        ok: true,
      });
      await vi.waitFor(() => expect(revive).toHaveBeenCalledWith('sleeping', { automatic: true }));
      expect(await decide({ sessionId: 'sleeping', id, revision: 1, decision: 'approve' } as never)).toMatchObject({
        ok: false,
      });
      const dismiss = handlerOf(createApprovalGlobalDismissMethod(root));
      expect(await dismiss({ sessionId: 'wrong', id, revision: 2 } as never)).toMatchObject({ ok: false });
      expect(await dismiss({ sessionId: 'sleeping', id, revision: 1 } as never)).toMatchObject({ ok: false });
      expect(await dismiss({ sessionId: 'sleeping', id, revision: 2 } as never)).toMatchObject({
        ok: false,
        message: expect.stringContaining('session is gone'),
      });
    } finally {
      root.dispose();
      await store.close();
    }
  });
});

it('global methods keep unavailable queues empty and return a useful refusal', async () => {
  expect(await handlerOf(createApprovalSnapshotMethod(undefined))({ offset: 0 } as never)).toEqual({
    cards: [],
    nextOffset: null,
  });
  expect(
    await handlerOf(createApprovalGlobalDecideMethod(undefined))({
      sessionId: 's',
      id: 'a',
      revision: 1,
      decision: 'deny',
    } as never),
  ).toMatchObject({ ok: false, message: 'Approvals are not available on this host.' });
});

it('requires exact global session/id/revision inputs and bounds snapshot pages', () => {
  const decision = { sessionId: 'sleeping', id: 'a', revision: 1, decision: 'approve' };
  expect(approvalSnapshotMethod.scope).toBe('host');
  expect(Check(approvalGlobalDecideMethod.input, decision)).toBe(true);
  expect(Check(approvalGlobalDecideMethod.input, { ...decision, revision: 0 })).toBe(false);
  expect(Check(approvalGlobalDecideMethod.input, { ...decision, sessionId: undefined })).toBe(false);
  expect(Check(approvalGlobalDecideMethod.input, { ...decision, input: 'saved args' })).toBe(false);
  expect(Check(approvalGlobalDismissMethod.input, { sessionId: 's', id: 'a' })).toBe(false);
  expect(Check(approvalSnapshotMethod.input, { offset: -1 })).toBe(false);
  const card = {
    sessionId: 's',
    id: 'a',
    toolCallId: 'c',
    operation: { kind: 'tool', name: 'send' },
    requirement: 'human',
    title: 'Send?',
    summary: '',
    state: 'pending',
    revision: 1,
  };
  expect(
    Check(approvalSnapshotMethod.output, {
      cards: Array(SNAPSHOT_PAGE_SIZE).fill(card),
      nextOffset: SNAPSHOT_PAGE_SIZE,
    }),
  ).toBe(true);
  expect(
    Check(approvalSnapshotMethod.output, { cards: Array(SNAPSHOT_PAGE_SIZE + 1).fill(card), nextOffset: null }),
  ).toBe(false);
});

describe('denial feedback surfaces', () => {
  const pending = { sessionId: 's', toolCallId: 'c', operation: { kind: 'tool' as const, name: 'send' }, input: null };

  it('validates feedback at both decide method schemas', async () => {
    const { approvalDecideMethod } = await import('../../src/schemas/approvalMethods');
    const base = { id: 'a', revision: 1, decision: 'deny' };
    for (const [schema, extra] of [
      [approvalDecideMethod.input, {}],
      [approvalGlobalDecideMethod.input, { sessionId: 's' }],
    ] as const) {
      expect(Check(schema, { ...base, ...extra })).toBe(true);
      expect(Check(schema, { ...base, ...extra, feedback: 'ok' })).toBe(true);
      expect(Check(schema, { ...base, ...extra, feedback: 'x'.repeat(2001) })).toBe(false);
      expect(Check(schema, { ...base, ...extra, feedback: 3 })).toBe(false);
    }
  });

  it('passes feedback through the host method and refuses it with an approval', async () => {
    const store = await createApprovalStore({ database: await database() });
    const root = createApprovalRoot({ store, onError: (error) => expect.fail(String(error)) });
    try {
      const { id } = await root.submit({
        ...pending,
        requirement: 'human',
        description: { title: 'Send?', summary: '', content: 'verbatim text' },
      });
      const decide = handlerOf(createApprovalGlobalDecideMethod(root) as never);
      expect(
        await decide({ sessionId: 's', id, revision: 1, decision: 'approve', feedback: 'no' } as never),
      ).toMatchObject({ ok: false, message: expect.stringContaining('only come with a denial') });
      const snapshot = handlerOf(createApprovalSnapshotMethod(root) as never, { hostOwner: true });
      expect(await snapshot({ offset: 0 } as never)).toMatchObject({ cards: [{ id, content: 'verbatim text' }] });
      expect(
        await decide({ sessionId: 's', id, revision: 1, decision: 'deny', feedback: ' Rework it ' } as never),
      ).toEqual({
        ok: true,
      });
      expect((await store.get(id))?.feedback).toBe('Rework it');
    } finally {
      root.dispose();
      await store.close();
    }
  });

  it('keeps pending approvals visible to the app while refusing Voice reads and answers', async () => {
    const store = await createApprovalStore({ database: await database() });
    const root = createApprovalRoot({ store, onError: (error) => expect.fail(String(error)) });
    const session = createApprovalSession({ root, sessionId: 's' });
    try {
      const { id } = await session.service.submit({
        ...pending,
        requirement: 'ask',
        description: { title: 'Send?', summary: '', content: 'verbatim text' },
      });
      const authority = { actor: { kind: 'host' as const }, recheck: async () => true };
      expect(await session.voiceCurrent()).toBeUndefined();
      expect(await session.voiceCurrent(authority)).toBeUndefined();
      expect(await session.voiceAnswer(id, 'denied')).toBe(false);
      expect(await session.voiceAnswer(id, 'denied', 1, authority)).toBe(false);
      expect(await session.voiceAnswer(id, 'approved', 1, authority)).toBe(false);
      expect(await session.cards()).toMatchObject([{ id, state: 'pending', content: 'verbatim text' }]);
      expect(await store.get(id)).toMatchObject({ state: 'pending' });
      await session.decide(id, 1, 'deny', undefined, { hostOwner: true, channel: 'web' });
      expect(await store.get(id)).toMatchObject({ state: 'denied', decidedChannel: 'web' });
      expect((await store.get(id))?.feedback).toBeUndefined();
    } finally {
      session.dispose();
      root.dispose();
      await store.close();
    }
  });

  it('rolls the start-up interruption back and leaves the database open when it fails', async () => {
    const db = await database();
    await createApprovalStore({ database: db });
    await db.connection.run(
      "INSERT INTO agimon_ai_po_approva_e6c1ec47_requests (id, session_id, tool_call_id, kind, name, requirement, description_json, state, revision, created_at) VALUES ('old','s','c','tool','send','ask','{}','running',1,5)",
    );
    const close = vi.spyOn(db.connection, 'close');
    await db.connection.run(
      `CREATE TRIGGER fail_start BEFORE UPDATE ON ${db.prefix}_requests BEGIN SELECT RAISE(ABORT,'boom'); END`,
    );
    await expect(createApprovalStore({ database: db })).rejects.toThrow();
    expect(close).not.toHaveBeenCalled();
    expect(await db.connection.all('SELECT id, state FROM agimon_ai_po_approva_e6c1ec47_requests')).toEqual([
      { id: 'old', state: 'running' },
    ]);
  });
});

it('projects pinned evidence for Home and session Activity without disclosing storage paths or saved arguments', async () => {
  const long = 'x'.repeat(220);
  const artifact = { label: 'Review report', path: 'report.txt' };
  const pin = { ...artifact, sha256: 'a'.repeat(64), sizeBytes: 32 };
  const record: ApprovalOpenRecord = {
    id: 'a',
    sessionId: 's',
    toolCallId: 'c',
    operation: { kind: 'tool', name: 'send' },
    requirement: 'ask',
    state: 'pending',
    revision: 3,
    createdAt: 0,
    sessionName: long,
    workspaceName: long,
    workspaceId: long,
    description: {
      title: 'Send?',
      source: 'Mail',
      summary: '',
      details: [{ label: 'To', value: 'Ann' }],
      artifacts: [artifact],
      ownerOnly: true,
    },
    input: { token: 'private-token' },
    artifactPins: [{ ...pin, snapshotPath: '/private/snapshot' }],
    reason: 'Waiting for the session to finish opening.',
  };
  const displayText = vi.fn(() => 'Localized host reason');
  const root = { open: vi.fn(async () => [record]), displayText } as unknown as ApprovalRoot;
  const session = createApprovalSession({ root, sessionId: 's', translate: (key) => key });
  const host = (await handlerOf(createApprovalSnapshotMethod(root), { hostOwner: true })({ offset: 0 } as never)) as {
    cards: unknown[];
  };

  const owner = { actor: { kind: 'host' as const }, connectionId: 'phone', hostOwner: true, canInteract: () => true };
  const detail = { sessionId: 's', id: 'a', expectedRevision: 3 };
  const readDetail = handlerOf(createApprovalSnapshotMethod(root), owner);
  expect(await readDetail(detail as never)).toMatchObject({ cards: [{ id: 'a', revision: 3 }], nextOffset: null });
  for (const mismatch of [{ sessionId: 'other' }, { id: 'missing' }, { expectedRevision: 99 }])
    expect(await readDetail({ ...detail, ...mismatch } as never)).toEqual({ cards: [], nextOffset: null });
  const progress = createApprovalProgress(root);
  let current = true;
  const input = {
    sessionId: 's',
    authorityPartition: 'host',
    workspaceId: long,
    positionId: 'position',
    tenureId: 'tenure',
    asOf: 0,
    timeZone: 'UTC',
    live: false,
    current: () => current,
  };
  expect(await progress.read([input], owner)).toEqual({
    coverage: 'complete',
    items: [
      {
        sessionId: 's',
        authorityPartition: 'host',
        workspaceId: long,
        positionId: 'position',
        tenureId: 'tenure',
        kind: 'approval',
        id: 'a',
        revision: 3,
        canResolve: false,
        title: expect.any(String),
        details: [{ label: 'To', value: 'Ann' }],
      },
    ],
  });
  const relay = { ...owner, accountRelayApproval: () => true };
  expect(await progress.read([input], relay)).toEqual({ coverage: 'unavailable', items: [] });
  const inflight = progress.read([input], owner);
  current = false;
  expect(await inflight).toEqual({ coverage: 'unavailable', items: [] });
  expect(await handlerOf(createApprovalSnapshotMethod(root), relay)(detail as never)).toEqual({
    cards: [],
    nextOffset: null,
  });
  const restricted = await handlerOf(createApprovalSnapshotMethod(root), { hostOwner: false })({ offset: 0 } as never);
  expect(restricted).toMatchObject({
    cards: [{ eligibleAuthority: 'owner', canDecide: false, canInspectEvidence: false }],
  });
  expect(Check(approvalSnapshotMethod.output, restricted)).toBe(true);
  expect(JSON.stringify(restricted)).not.toMatch(/Ann|pinned|artifacts|details|reason/);
  const [sessionCard] = await session.cards();
  const expected = {
    sessionId: 's',
    sessionName: long.slice(0, 200),
    workspaceName: long.slice(0, 200),
    workspaceId: long.slice(0, 200),
    details: record.description.details,
    artifacts: [artifact],
    ownerOnly: true,
    pinnedEvidenceCount: 1,
    pinnedArtifacts: [{ ...pin, approvalId: 'a', revision: 3, pinIndex: 0 }],
  };
  expect(host.cards[0]).toMatchObject({ ...expected, reason: 'Localized host reason' });
  expect(displayText).toHaveBeenCalledWith('s', record.reason);
  expect(sessionCard).toMatchObject({ ...expected, source: 'Mail', reason: 'approval.reason.opening' });
  for (const card of [host.cards[0], sessionCard]) {
    expect(card).not.toHaveProperty('input');
    expect(card).not.toHaveProperty('pinnedArtifacts.0.snapshotPath');
  }
  expect(Check(approvalSnapshotMethod.output, host)).toBe(true);
  session.dispose();
});

it('passes verified caller context to the host evidence reader and localizes its refusal', async () => {
  const input = { sessionId: 's', approvalId: 'a', revision: 3, pinIndex: 0 };
  const preview = {
    label: 'Report',
    path: 'report.txt',
    sha256: 'a'.repeat(64),
    sizeBytes: 6,
    content: 'Report',
    encoding: 'utf8',
    mimeType: 'text/plain',
    truncated: false,
  } as const;
  const readPinnedEvidence = vi.fn(async () => preview);
  const displayText = vi.fn(() => 'Localized refusal');
  const root = { readPinnedEvidence, displayText } as unknown as ApprovalRoot;
  const actor = { kind: 'member', issuer: 'po', subject: 'human' };
  const read = handlerOf(createApprovalGlobalEvidenceMethod(root), { actor, hostOwner: false });
  expect(await read(input as never)).toEqual({ ok: true, ...preview });
  expect(readPinnedEvidence).toHaveBeenCalledWith('s', 'a', 3, 0, { actor, hostOwner: false });
  readPinnedEvidence.mockRejectedValueOnce(new Error('Stale preview'));
  expect(await read(input as never)).toEqual({ ok: false, message: 'Localized refusal' });
  expect(displayText).toHaveBeenCalledWith('s', 'Stale preview');
  expect(await handlerOf(createApprovalGlobalEvidenceMethod(undefined))(input as never)).toEqual({
    ok: false,
    message: 'Approvals are not available on this host.',
    code: 'unavailable',
  });
});

it('filters account approvals before pagination and checks eligibility again after opening the queue', async () => {
  const card = {
    sessionId: 'selected',
    id: 'allowed',
    revision: 1,
    state: 'pending',
    description: { title: 'Selected' },
  };
  const records = [
    ...Array.from({ length: 51 }, (_, i) => ({ ...card, id: String(i), sessionId: 'excluded' })),
    { ...card, id: 'protected', description: { ...card.description, ownerOnly: true } },
    card,
  ];
  let active = true;
  const caller = { accountRelayApproval: (sessionId: string) => active && sessionId === 'selected' };
  const decide = vi.fn();
  const root = { open: vi.fn(async () => records), decide };
  const snapshot = handlerOf(createApprovalSnapshotMethod(root as never), caller);
  expect(await snapshot({ offset: 0 } as never)).toMatchObject({ cards: [{ id: 'allowed' }], nextOffset: null });
  const action = handlerOf(createApprovalGlobalDecideMethod(root as never), caller);
  const input = { sessionId: 'selected', id: 'allowed', revision: 1, decision: 'approve' };
  expect(await action({ ...input, id: 'protected' } as never)).toMatchObject({ ok: false });
  root.open.mockImplementationOnce(async () => {
    active = false;
    return records;
  });
  expect(await action(input as never)).toMatchObject({ ok: false });
  expect(decide).not.toHaveBeenCalled();
});
