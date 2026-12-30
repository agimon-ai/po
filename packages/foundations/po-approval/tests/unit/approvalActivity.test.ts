import type { PoApprovalRequest } from '@agimon-ai/po-core/approval';
import { parsePoApprovalPrompt } from '@agimon-ai/po-core/web';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../src/extensions/workspaces/sessions/(frontend)/fill/_components/HomeApprovalsFill', () => ({
  HomeApprovalsFill: () => null,
}));

import approvalGroup from '../../src/extensions/(frontend)/activity-group/approval.web';
import approvalHomeAttention from '../../src/extensions/(frontend)/fill/Approval.home-attention.web';
import {
  actionableCount,
  approvalAuthorityLabel,
  approvalOrigin,
  approvalStateLabel,
  approvalReview,
  buildPinnedHtmlReportDocument,
  PINNED_REPORT_CSP,
  pinIndexForArtifact,
  mcpActionReview,
  decisionFailure,
  filterHomeApprovalsByWorkspace,
  isCalendarApproval,
  homeApprovals,
  homeApprovalStatus,
  parseApprovalActivity,
  parseEvidencePreview,
  pendingFirst,
  planProgress,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/approvalActivityModel';
import { approvalActivity } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/approvalActivityStore';
import {
  approvalVoiceFixture,
  askCard,
  humanCard,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/approvalFixtures';
import { armedVoiceCard } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/useApprovalVoiceHint';
import { focusedApproval } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/useHomeRequest';
import { createApprovalSession } from '../../src/services/approvalSession';
import { createApprovalStore } from '../../src/services/approvalStore';
import { approvalVoiceHintSlot } from '../../src/types/voiceHint';
import { createApprovalRoot } from '../support/approvalRoot';
import { database } from '../support/database';

it('keeps authority and evidence access per revision without granting restricted decisions', () => {
  const card = {
    id: 'ordinary',
    revision: 3,
    toolCallId: 'call',
    operation: { kind: 'tool', name: 'send' },
    requirement: 'ask',
    title: 'Publish',
    summary: 'Private',
    content: 'Evidence',
    state: 'pending',
    eligibleAuthority: 'interacting-member',
    canDecide: true,
    canInspectEvidence: true,
  };
  const cards = parseApprovalActivity(
    {
      approvals: [
        card,
        {
          ...card,
          id: 'owner',
          eligibleAuthority: 'owner',
          ownerOnly: true,
          canDecide: false,
          canInspectEvidence: false,
        },
        { ...card, id: 'viewer', canDecide: false, canInspectEvidence: false },
        { ...card, id: 'invalid', eligibleAuthority: 'unknown' },
      ],
    },
    parsePoApprovalPrompt,
  )!.approvals;
  expect(cards.map((item) => approvalAuthorityLabel(item, (_, fallback) => fallback))).toEqual([
    'Any interacting member',
    'Needs org owner or admin',
    'Any interacting member',
  ]);
  expect(actionableCount(cards)).toBe(1);
  expect(pendingFirst([...cards].reverse(), (card) => card)[0]?.id).toBe('ordinary');
  expect(cards[0]).toMatchObject({ revision: 3, content: 'Evidence', canInspectEvidence: true });
  for (const restricted of cards.slice(1)) {
    expect(restricted).toMatchObject({ canDecide: false, canInspectEvidence: false, summary: '' });
    expect(restricted).not.toHaveProperty('content');
  }
});

it('parses dormant-safe immutable pinned evidence preview replies and rejects malformed payloads', () => {
  const valid = parseEvidencePreview({
    ok: true,
    label: 'plan.md',
    path: 'plans/plan.md',
    sha256: 'abc123',
    sizeBytes: 42,
    mimeType: 'text/markdown',
    encoding: 'utf8',
    content: '# Plan',
    truncated: false,
  });
  expect(valid).toEqual({
    ok: true,
    label: 'plan.md',
    path: 'plans/plan.md',
    sha256: 'abc123',
    sizeBytes: 42,
    mimeType: 'text/markdown',
    encoding: 'utf8',
    content: '# Plan',
    truncated: false,
  });
  expect(parseEvidencePreview({ ok: false, message: 'Access denied' })).toEqual({
    ok: false,
    message: 'Access denied',
  });
  expect(parseEvidencePreview(null)).toEqual({
    ok: false,
    message: 'Pinned evidence could not be loaded.',
  });
});

const request = (sessionId: string): PoApprovalRequest => ({
  sessionId,
  toolCallId: 'call-1',
  operation: { kind: 'tool', name: 'send' },
  requirement: 'human',
  description: { title: 'Send it?', summary: 'To Ann' },
  input: { to: 'ann', token: 'secret-token' },
});

async function sessions() {
  const store = await createApprovalStore({ database: await database() });
  const root = createApprovalRoot({ store, onError: (error) => expect.fail(String(error)) });
  const mine = createApprovalSession({ root, sessionId: 's1', session: { admitMessage: async () => undefined } });
  const theirs = createApprovalSession({ root, sessionId: 's2' });
  mine.start();
  theirs.start();
  return { root, mine, theirs };
}

describe('approval activity', () => {
  it('queues waiting requests first, each group in arrival order', () => {
    const card = (id: string, state: 'pending' | 'approved', sessionGone = false) => ({ id, state, sessionGone });
    const all = [card('a1', 'pending'), card('a2', 'approved'), card('a3', 'pending', true), card('a4', 'pending')];
    expect(pendingFirst(all, (item) => item as never).map(({ id }) => id)).toEqual(['a1', 'a4', 'a2', 'a3']);
  });
  it('keeps decision controls out of collapsed widgets', () => {
    expect(approvalGroup.collapsible).toBe(false);
  });
  it('lists only this session’s requests as cards that never carry the saved arguments', async () => {
    const { mine, theirs } = await sessions();
    await mine.service.submit(request('s1'));
    await theirs.service.submit(request('s2'));
    const cards = await mine.cards();
    expect(cards).toEqual([
      expect.objectContaining({
        title: 'Send it?',
        summary: 'To Ann',
        requirement: 'human',
        state: 'pending',
        revision: 1,
      }),
    ]);
    expect(JSON.stringify(cards)).not.toContain('secret-token');
    expect(parseApprovalActivity({ approvals: cards }, parsePoApprovalPrompt)?.approvals).toHaveLength(1);
  });

  it('answers only this session’s requests, refuses a stale revision, and tells listeners', async () => {
    const { mine, theirs } = await sessions();
    const { id: theirId } = await theirs.service.submit(request('s2'));
    const { id } = await mine.service.submit(request('s1'));
    const changed = vi.fn();
    const stop = mine.onChanged(changed);
    await expect(mine.decide(theirId, 1, 'approve')).rejects.toThrow('no longer here');
    await expect(mine.decide(id, 7, 'approve')).rejects.toThrow('already changed');
    await mine.decide(id, 1, 'approve');
    expect((await mine.cards())[0]).toMatchObject({ id, state: 'approved' });
    expect(changed).toHaveBeenCalled();
    await expect(mine.dismiss(id)).rejects.toThrow('session is gone');
    expect((await mine.cards())[0]).toMatchObject({ id, state: 'approved' });
    stop();
  });

  it('notifies the person once per new request with the title only, and a failed notice never fails the ask', async () => {
    const store = await createApprovalStore({ database: await database() });
    const root = createApprovalRoot({ store, onError: (error) => expect.fail(String(error)) });
    const notify = vi.fn();
    const onError = vi.fn();
    const session = createApprovalSession({
      root,
      sessionId: 's1',
      session: { admitMessage: async () => undefined },
      notify,
      onError,
    });
    session.start();
    const { id } = await session.service.submit(request('s1'));
    await vi.waitFor(() => expect(notify).toHaveBeenCalledOnce());
    expect(notify).toHaveBeenCalledWith({
      title: 'Approval needed',
      body: 'Action waiting for your approval',
      localization: {
        title: { key: 'approval.notice.title', fallback: 'Approval needed' },
        body: { key: 'approval.notice.genericBody', fallback: 'Action waiting for your approval' },
      },
      level: 'warning',
      attention: true,
      ref: { kind: 'approval', id },
    });
    expect(JSON.stringify(notify.mock.calls[0])).not.toContain('Send it?');
    await session.decide(id, 1, 'deny');
    await root.drain('s1');
    expect(notify).toHaveBeenCalledOnce();
    // Push and the lock screen get the feature asking, never a title that can name a person's event.
    await session.service.submit({
      ...request('s1'),
      description: { source: 'Calendar', title: 'Dinner with Ann', summary: '' },
    });
    await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(2));
    expect(notify).toHaveBeenLastCalledWith(expect.objectContaining({ body: 'Calendar request' }));
    expect(JSON.stringify(notify.mock.calls[1])).not.toContain('Ann');

    notify.mockImplementation(() => {
      throw new Error('closed');
    });
    await expect(session.service.submit(request('s1'))).resolves.toEqual({ id: expect.any(String) });
    expect(onError).toHaveBeenCalledWith('notify', expect.objectContaining({ message: 'closed' }));
    notify.mockRejectedValue(new Error('append failed'));
    await expect(session.service.submit(request('s1'))).resolves.toEqual({ id: expect.any(String) });
    await vi.waitFor(() =>
      expect(onError).toHaveBeenCalledWith('notify', expect.objectContaining({ message: 'append failed' })),
    );
  });

  it('localizes presentation errors and reasons without changing stored or agent-facing English', async () => {
    const store = await createApprovalStore({ database: await database() });
    const root = createApprovalRoot({ store, onError: (error) => expect.fail(String(error)) });
    const session = createApprovalSession({ root, sessionId: 's1', translate: (key) => `zh:${key}` });
    session.start();
    await expect(session.decide('gone', 1, 'approve')).rejects.toThrow('zh:approval.error.gone');
    const { id } = await session.service.submit(request('s1'));
    await store.update(id, ['pending'], { reason: 'Waiting for the session to finish opening.' });
    expect((await session.cards())[0]?.reason).toBe('zh:approval.reason.opening');
    expect((await store.get(id))?.reason).toBe('Waiting for the session to finish opening.');
    expect(root.displayText?.('s1', 'This approval is no longer here.')).toBe('zh:approval.error.gone');
    const english = createApprovalSession({ root, sessionId: 's2' });
    english.start();
    expect(root.displayText?.('s2', 'This approval is no longer here.')).toBe('This approval is no longer here.');
    english.dispose();
    await expect(session.decide(id, 2, 'approve', 'not allowed')).rejects.toThrow('zh:approval.error.denialFeedback');
    session.dispose();
    expect(root.displayText?.('s1', 'This approval is no longer here.')).toBe('This approval is no longer here.');
  });

  it('renders the notice through the translator in the person language', async () => {
    const store = await createApprovalStore({ database: await database() });
    const root = createApprovalRoot({ store, onError: (error) => expect.fail(String(error)) });
    const notify = vi.fn();
    const zh: Record<string, string> = { 'approval.notice.title': '需要批准', 'approval.notice.body': '{source} 请求' };
    const session = createApprovalSession({
      root,
      sessionId: 's1',
      session: { admitMessage: async () => undefined },
      notify,
      onError: (stage, error) => expect.fail(`${stage}: ${String(error)}`),
      translate: (key, fallback, vars) => (zh[key] ?? fallback).replace('{source}', vars?.source ?? ''),
    });
    session.start();
    await session.service.submit({ ...request('s1'), description: { source: 'Calendar', title: 'x', summary: '' } });
    await vi.waitFor(() => expect(notify).toHaveBeenCalledOnce());
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ title: '需要批准', body: 'Calendar 请求' }));
  });
  it.each([undefined, 'positional'] as const)(
    'keeps the server-only replay format %s through storage and execution',
    async (argumentFormat) => {
      const { mine, root } = await sessions();
      const execute = vi.fn(async () => ({ ok: true }));
      mine.service.registerExecutor('tool', execute);
      const pending = {
        ...request('s1'),
        ...(argumentFormat === undefined ? {} : { argumentFormat }),
        input: ['event-id', { title: 'Updated' }],
      };
      const { id } = await mine.service.submit(pending);
      const record = (await root.open('s1'))[0]!;
      expect(record.argumentFormat).toBe(argumentFormat);
      expect(JSON.stringify(await mine.cards())).not.toContain('argumentFormat');
      await mine.decide(id, 1, 'approve');
      await root.drain('s1');
      expect(execute).toHaveBeenCalledOnce();
      const call = execute.mock.calls[0] as unknown as [{ input: unknown; argumentFormat?: string }];
      expect(call[0]).toMatchObject({ input: ['event-id', { title: 'Updated' }] });
      expect(call[0].argumentFormat).toBe(argumentFormat);
      if (argumentFormat === undefined) expect(call[0]).not.toHaveProperty('argumentFormat');
      mine.dispose();
      root.dispose();
    },
  );

  it('parses only well-formed payloads and keeps the lead line calm', () => {
    expect(parseApprovalActivity({ nope: true }, parsePoApprovalPrompt)).toBeNull();
    expect(
      parseApprovalActivity({ approvals: [{ id: 'x' }, { title: 'missing fields' }] }, parsePoApprovalPrompt)
        ?.approvals,
    ).toEqual([]);
    const card = {
      id: 'a',
      toolCallId: 'c',
      operation: { kind: 'tool' as const, name: 'n' },
      requirement: 'ask' as const,
      title: 't',
      summary: '',
      revision: 1,
    };
    for (const state of ['pending', 'approved', 'running', 'interrupted'] as const) {
      expect(
        parseApprovalActivity({ approvals: [{ ...card, state }] }, parsePoApprovalPrompt)?.approvals[0]?.state,
      ).toBe(state);
      expect(approvalStateLabel(state)).toBeTruthy();
    }
    expect(approvalStateLabel('interrupted')).toBe('Outcome uncertain');
    for (const state of ['pending', 'approved'] as const) {
      const gone = { ...card, state, sessionGone: true as const };
      expect(parseApprovalActivity({ approvals: [gone] }, parsePoApprovalPrompt)?.approvals[0]).toMatchObject({
        state,
        sessionGone: true,
      });
      expect(
        parseApprovalActivity({ approvals: [{ ...gone, sessionGone: 'true' }] }, parsePoApprovalPrompt)?.approvals[0],
      ).not.toHaveProperty('sessionGone');
    }
    for (const state of ['running', 'interrupted'] as const)
      expect(
        parseApprovalActivity({ approvals: [{ ...card, state, sessionGone: true }] }, parsePoApprovalPrompt)
          ?.approvals[0],
      ).not.toHaveProperty('sessionGone');
    expect(
      parseApprovalActivity({ approvals: [{ ...card, state: 'pending', revision: 0 }] }, parsePoApprovalPrompt)
        ?.approvals,
    ).toEqual([]);
    expect(decisionFailure({ ok: true })).toBeUndefined();
    expect(decisionFailure({ ok: false, message: 'Nope.' })).toContain('Po could not record');
    expect(decisionFailure(undefined)).toContain('could not record');
  });
});

it('answers through the asking session when the page has no host-scoped connection', async () => {
  const client = await import('../../src/extensions/workspaces/sessions/(frontend)/_lib/approvalActivityStore');
  client.approvalActivity.reset();
  const invoke = vi.fn(async () => ({ ok: true }));
  const stop = client.startApprovalRuntime({
    invokeServerMethod: invoke,
    onHubConnected: () => () => undefined,
    hostMethods: false,
  } as never);
  try {
    await client.answerApproval('cloud/s1', 'a', 'decide', { id: 'a', revision: 2, decision: 'approve' });
    await client.answerApproval('cloud/s1', 'b', 'dismiss', { id: 'b', revision: 1 });
    await client.answerApproval('cloud/s1', 'c', 'decide', {
      id: 'c',
      revision: 3,
      decision: 'deny',
      feedback: 'Soften it',
    });
    // No host snapshot poll: the session channel carries the cards.
    expect(invoke.mock.calls).toEqual([
      [
        {
          mount: { scope: 'session', sessionId: 'cloud/s1' },
          service: 'approval',
          method: 'decide',
          input: { id: 'a', revision: 2, decision: 'approve' },
        },
      ],
      [
        {
          mount: { scope: 'session', sessionId: 'cloud/s1' },
          service: 'approval',
          method: 'dismiss',
          input: { id: 'b' },
        },
      ],
      [
        {
          mount: { scope: 'session', sessionId: 'cloud/s1' },
          service: 'approval',
          method: 'decide',
          input: { id: 'c', revision: 3, decision: 'deny', feedback: 'Soften it' },
        },
      ],
    ]);
  } finally {
    stop();
    client.approvalActivity.reset();
  }
});
it("keeps another host's cards out of the local snapshot and answers them through their session", async () => {
  const client = await import('../../src/extensions/workspaces/sessions/(frontend)/_lib/approvalActivityStore');
  client.approvalActivity.reset();
  const remote = '00000000-0000-4000-8000-0000000c10d0/s1';
  const remoteCard = { id: 'r', revision: 1 } as never;
  client.approvalActivity.update(remote, (current) => ({ ...current, approvals: [remoteCard] }));
  client.approvalActivity.update('local', (current) => ({ ...current, approvals: [{ id: 'old' } as never] }));
  const invoke = vi.fn(async (call: { mount: { scope: string }; method: string }) =>
    call.method === 'snapshot' ? { cards: [], nextOffset: null } : { ok: true },
  );
  const stop = client.startApprovalRuntime({
    invokeServerMethod: invoke,
    onHubConnected: () => () => undefined,
  } as never);
  try {
    // The local snapshot clears only the local host's sessions.
    await vi.waitFor(() => expect(client.approvalActivity.store.state.local?.approvals).toEqual([]));
    expect(client.approvalActivity.store.state[remote]?.approvals).toEqual([remoteCard]);
    await client.answerApproval(remote, 'r', 'decide', { id: 'r', revision: 1, decision: 'deny' });
    await client.answerApproval('local', 'l', 'decide', { id: 'l', revision: 1, decision: 'approve' });
    const answers = invoke.mock.calls.map(([call]) => call).filter((call) => call.method === 'decide');
    expect(answers).toEqual([
      {
        mount: { scope: 'session', sessionId: remote },
        service: 'approval',
        method: 'decide',
        input: { id: 'r', revision: 1, decision: 'deny' },
      },
      {
        mount: { scope: 'host' },
        service: 'approval',
        method: 'decide',
        input: { id: 'l', revision: 1, decision: 'approve', sessionId: 'local' },
      },
    ]);
  } finally {
    stop();
    client.approvalActivity.reset();
  }
});
it('restores Home and Activity on reconnect before a lost bridge replies', async () => {
  const client = await import('../../src/extensions/workspaces/sessions/(frontend)/_lib/approvalActivityStore.native');
  client.approvalActivity.reset();
  let reconnect!: () => void;
  let finish!: (value: unknown) => void;
  const lost = new Promise((resolve) => {
    finish = resolve;
  });
  const card = {
    id: 'a',
    sessionId: 'sleeping',
    toolCallId: 'c',
    operation: { kind: 'tool', name: 'send' },
    requirement: 'human',
    title: 'Send?',
    summary: '',
    state: 'pending',
    revision: 1,
  };
  const invoke = vi
    .fn()
    .mockReturnValueOnce(lost)
    .mockResolvedValue({ cards: [card], nextOffset: null });
  const stop = client.startApprovalRuntime({
    invokeServerMethod: invoke,
    onHubConnected: (listener: () => void) => {
      reconnect = listener;
      return () => undefined;
    },
  } as never);
  try {
    reconnect();
    await vi.waitFor(() => expect(client.polledHomeApprovals()).toHaveLength(1));
    finish({ cards: [], nextOffset: null });
    await lost;
    expect(client.approvalActivitySource.isActive('sleeping')).toBe(true);
    expect(client.polledHomeApprovals()).toHaveLength(1);
  } finally {
    stop();
    finish({ cards: [], nextOffset: null });
    client.approvalActivity.reset();
  }
});

it('maps native snapshot identities and decisions through the owning runtime', async () => {
  const client = await import('../../src/extensions/workspaces/sessions/(frontend)/_lib/approvalActivityStore.native');
  client.approvalActivity.reset();
  const card = {
    id: 'a',
    sessionId: 'sleeping',
    toolCallId: 'c',
    operation: { kind: 'tool' as const, name: 'send' },
    requirement: 'human' as const,
    title: 'Send?',
    summary: '',
    state: 'pending' as const,
    revision: 1,
  };
  const invoke = vi.fn(async (call: { method: string; input: unknown }) =>
    call.method === 'snapshot' ? { cards: [card], nextOffset: null } : { ok: true },
  );
  invoke.mockImplementationOnce(() => {
    throw new Error('Transport not bound yet');
  });
  const stop = client.startApprovalRuntime({
    invokeServerMethod: invoke,
    onHubConnected: () => () => undefined,
    qualifySessionId: (id: string) => `owner/${id}`,
    localSessionId: (id: string) => {
      if (!id.startsWith('owner/')) throw new Error('The identifier belongs to another host.');
      return id.slice('owner/'.length);
    },
  } as never);
  try {
    await client.refreshApprovals();
    expect(client.polledHomeApprovals()).toHaveLength(1);
    await vi.waitFor(() => expect(client.approvalActivitySource.isActive('owner/sleeping')).toBe(true));
    expect(client.approvalActivitySource.isActive('sleeping')).toBe(false);
    client.approvalActivityChannel.apply('owner/sleeping', { approvals: [card] });
    await client.answerApproval('owner/sleeping', 'a', 'decide', {
      revision: 1,
      decision: 'deny',
      feedback: 'Soften it',
    });
    expect(invoke).toHaveBeenCalledWith({
      mount: { scope: 'host' },
      service: 'approval',
      method: 'decide',
      input: { sessionId: 'sleeping', id: 'a', revision: 1, decision: 'deny', feedback: 'Soften it' },
    });
    await client.answerApproval('owner/sleeping', 'a', 'decide', { revision: 1, decision: 'approve' });
    expect(invoke).toHaveBeenCalledWith({
      mount: { scope: 'host' },
      service: 'approval',
      method: 'decide',
      input: { sessionId: 'sleeping', id: 'a', revision: 1, decision: 'approve' },
    });
    expect(await client.answerApproval('other/sleeping', 'a', 'decide', { revision: 1, decision: 'approve' })).toBe(
      'The computer this request came from is not connected right now.',
    );
    expect(invoke.mock.calls.filter(([call]) => call.method === 'decide')).toHaveLength(2);
  } finally {
    stop();
    client.approvalActivity.reset();
  }
});

describe.each([
  ['web', () => import('../../src/extensions/workspaces/sessions/(frontend)/_lib/approvalActivityStore')],
  ['native', () => import('../../src/extensions/workspaces/sessions/(frontend)/_lib/approvalActivityStore.native')],
] as const)('%s dormant approval runtime', (platform, load) => {
  it('keeps Activity hidden when a snapshot fails without any approval cards', async () => {
    const client = await load();
    client.approvalActivity.reset();
    const invoke = vi
      .fn()
      .mockRejectedValueOnce(new Error('internal snapshot details'))
      .mockResolvedValue({ cards: [], nextOffset: null });
    const listener = vi.fn();
    const unsubscribe = client.approvalActivitySource.subscribe(listener);
    const stop = client.startApprovalRuntime({
      invokeServerMethod: invoke,
      onHubConnected: () => () => undefined,
    } as never);
    try {
      await vi.waitFor(() => expect(listener).toHaveBeenCalled());
      expect(client.approvalActivitySource.isActive('unseen')).toBe(false);
      expect(client.approvalActivitySource.isActive(null)).toBe(false);
      expect(client.approvalActivity.store.state.unseen).toBeUndefined();
      client.approvalActivity.update('unseen', (state) => ({ ...state, snapshotError: 'Disconnected' }));
      expect(client.approvalActivitySource.isActive('unseen')).toBe(false);
      await client.refreshApprovals();
      expect(client.approvalActivitySource.isActive('unseen')).toBe(false);
    } finally {
      unsubscribe();
      stop();
      client.approvalActivity.reset();
    }
  });

  it('locks both decisions until a newer revision arrives', async () => {
    const client = await load();
    client.approvalActivity.reset();
    const sessionId = 'revision-conflict';
    let revision = 1;
    let snapshotFails = false;
    const record = {
      id: 'a',
      sessionId,
      state: 'pending',
      toolCallId: 'c',
      operation: { kind: 'tool', name: 'send' },
      requirement: 'human',
      title: 'Send?',
      summary: '',
    };
    const invoke = vi.fn(async ({ method }: { method: string }) => {
      if (method === 'decide') {
        if (revision === 2) return { ok: true };
        snapshotFails = true;
        return { ok: false, message: 'Revision mismatch: private details' };
      }
      if (snapshotFails) throw new Error('snapshot unavailable');
      return { cards: [{ ...record, revision }], nextOffset: null };
    });
    const stop = client.startApprovalRuntime({
      invokeServerMethod: invoke,
      onHubConnected: () => () => undefined,
    } as never);
    try {
      await vi.waitFor(() => expect(client.approvalActivitySource.isActive(sessionId)).toBe(true));
      const decide = (decision: string) =>
        client.answerApproval(sessionId, 'a', 'decide', { revision, decision }, { optimistic: false });
      expect(await decide('approve')).toBe('This request changed. Po needs to refresh it before you can decide.');
      expect(await decide('deny')).toContain('Po needs to refresh');
      expect(invoke.mock.calls.filter(([call]) => call.method === 'decide')).toHaveLength(1);
      snapshotFails = false;
      await client.refreshApprovals();
      expect(await decide('deny')).toContain('Po needs to refresh');
      revision = 2;
      await client.refreshApprovals();
      expect(await decide('deny')).toBeUndefined();
      expect(invoke.mock.calls.filter(([call]) => call.method === 'decide')).toHaveLength(2);
    } finally {
      stop();
      client.approvalActivity.reset();
    }
  });

  it('keeps each session to its own cards and leaves gone-session dismissal to Home', async () => {
    const client = await load();
    client.approvalActivity.reset();
    const qualify = (id: string) => (platform === 'native' ? `owner/${id}` : id);
    const card = {
      id: 'gone-card',
      sessionId: 'folder/gone',
      toolCallId: 'c',
      operation: { kind: 'tool', name: 'send' },
      requirement: 'human',
      title: 'Send?',
      summary: '',
      state: 'pending',
      revision: 1,
      sessionGone: true,
      sessionName: 'Weekly report',
      workspaceName: 'agiflow',
    };
    let dismissed = false;
    const invoke = vi.fn(async (call: { method: string; input: unknown }) => {
      if (call.method === 'dismiss') {
        dismissed = true;
        return { ok: true };
      }
      return {
        cards: [
          ...(!dismissed ? [card, { ...card, id: 'approved-gone', state: 'approved' }] : []),
          { ...card, id: 'current-card', sessionId: 'current', sessionGone: false, sessionName: '' },
          { ...card, id: 'unrelated-live', sessionId: 'other', sessionGone: false },
          { ...card, id: 'unflagged', sessionGone: false },
        ],
        nextOffset: null,
      };
    });
    const stop = client.startApprovalRuntime({
      invokeServerMethod: invoke,
      onHubConnected: () => () => undefined,
      qualifySessionId: qualify,
      localSessionId: (id: string) => {
        if (!id.startsWith('owner/')) throw new Error('The identifier belongs to another host.');
        return id.slice('owner/'.length);
      },
    } as never);
    try {
      const state = () => client.approvalActivity.store.state;
      await vi.waitFor(() => expect(client.approvalActivitySource.isActive(qualify('current'))).toBe(true));
      // Activity is strictly per session: no session shows another's cards, gone or not.
      expect(client.approvalActivitySource.isActive(null)).toBe(false);
      expect(client.approvalActivity.select(state(), qualify('current')).approvals.map(({ id }) => id)).toEqual([
        'current-card',
      ]);
      const home = homeApprovals(state());
      expect(home.map(({ sessionId, card }) => [sessionId, card.id])).toEqual([
        [qualify('folder/gone'), 'gone-card'],
        [qualify('folder/gone'), 'approved-gone'],
        [qualify('folder/gone'), 'unflagged'],
        [qualify('current'), 'current-card'],
        [qualify('other'), 'unrelated-live'],
      ]);
      expect(approvalOrigin(home[0]!.card)).toBe('Weekly report · agiflow');
      expect(approvalOrigin(home[3]!.card)).toBe('A session · agiflow');
      await client.answerApproval(home[0]!.sessionId, 'gone-card', 'dismiss', { revision: 1 });
      expect(invoke).toHaveBeenCalledWith({
        mount: { scope: 'host' },
        service: 'approval',
        method: 'dismiss',
        input: { sessionId: 'folder/gone', id: 'gone-card', revision: 1 },
      });
      expect(homeApprovals(state()).map(({ card }) => card.id)).toEqual([
        'unflagged',
        'current-card',
        'unrelated-live',
      ]);
      expect(invoke.mock.calls.every(([call]) => call.method === 'snapshot' || call.method === 'dismiss')).toBe(true);
    } finally {
      stop();
      client.approvalActivity.reset();
    }
  });

  it('hydrates paginated dormant cards, refreshes on reconnect and decisions, and cleans up on stop', async () => {
    vi.useFakeTimers();
    const client = await load();
    client.approvalActivity.reset();
    const card = {
      id: 'a',
      sessionId: 'sleeping',
      toolCallId: 'c',
      operation: { kind: 'tool', name: 'send' },
      requirement: 'human',
      title: 'Send?',
      summary: '',
      state: 'pending',
      revision: 1,
    };
    let decided = false;
    let connected = () => undefined as void;
    const unsubscribe = vi.fn();
    const invoke = vi.fn(async (call: { method: string; input: unknown }) => {
      if (call.method === 'decide') {
        decided = true;
        return { ok: true };
      }
      const { offset } = call.input as { offset: number };
      if (decided) return { cards: [], nextOffset: null };
      return offset === 0
        ? { cards: [card], nextOffset: 50 }
        : { cards: [{ ...card, id: 'b', sessionId: 'other' }], nextOffset: null };
    });
    const stop = client.startApprovalRuntime({
      invokeServerMethod: invoke,
      onHubConnected: (fn: () => void) => {
        connected = fn;
        return unsubscribe;
      },
    } as never);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(client.approvalActivity.store.state.sleeping?.approvals[0]).toMatchObject({ id: 'a', revision: 1 });
      expect(client.approvalActivity.store.state.other?.approvals[0]?.id).toBe('b');
      expect(invoke.mock.calls.every(([call]) => call.method === 'snapshot')).toBe(true);
      const before = invoke.mock.calls.length;
      connected();
      await vi.advanceTimersByTimeAsync(0);
      expect(invoke.mock.calls.length).toBe(before + 2);
      await client.answerApproval('sleeping', 'a', 'decide', { revision: 1, decision: 'approve' });
      expect(invoke).toHaveBeenCalledWith({
        mount: { scope: 'host' },
        service: 'approval',
        method: 'decide',
        input: { sessionId: 'sleeping', id: 'a', revision: 1, decision: 'approve' },
      });
      expect(client.approvalActivity.store.state.sleeping?.approvals).toEqual([]);
      const after = invoke.mock.calls.length;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(invoke.mock.calls.length).toBe(after + 1);
      stop();
      expect(unsubscribe).toHaveBeenCalledOnce();
      const stopped = invoke.mock.calls.length;
      await vi.advanceTimersByTimeAsync(10_000);
      connected();
      await vi.advanceTimersByTimeAsync(0);
      expect(invoke.mock.calls.length).toBe(stopped);
    } finally {
      stop();
      client.approvalActivity.reset();
      vi.useRealTimers();
    }
  });

  it('keeps known cards on disconnect, reports refusals, and retries the snapshot on reconnect', async () => {
    const client = await load();
    client.approvalActivity.reset();
    const known = wireCard({ id: 'a', revision: 2 });
    client.approvalActivity.update('sleeping', () => ({ approvals: [known], answers: {} }));
    let malformed = true;
    let connected = () => undefined as void;
    let failure: unknown = new Error('Disconnected');
    const invoke = vi.fn(async (call: { method: string }) => {
      if (call.method === 'dismiss') return { ok: false, message: 'Already changed.' };
      if (failure !== undefined) throw failure;
      if (malformed) return { cards: [{ id: 'malformed', sessionId: 'sleeping' }], nextOffset: null };
      return { cards: [{ ...known, sessionId: 'sleeping' }], nextOffset: null };
    });
    const stop = client.startApprovalRuntime({
      invokeServerMethod: invoke,
      onHubConnected: (fn: () => void) => {
        connected = fn;
        return () => undefined;
      },
    } as never);
    try {
      await vi.waitFor(() => expect(client.approvalActivity.store.state.sleeping?.snapshotError).toBe('Disconnected'));
      expect(client.approvalActivitySource.isActive('sleeping')).toBe(true);
      failure = new Error('Connection closed');
      connected();
      await vi.waitFor(() =>
        expect(client.approvalActivity.store.state.sleeping?.snapshotError).toBe('Connection closed'),
      );
      failure = undefined;
      connected();
      // An incomplete snapshot cannot establish that a pending request has resolved.
      await vi.waitFor(() =>
        expect(client.approvalActivity.store.state.sleeping?.snapshotError).toBe('Invalid approval snapshot.'),
      );
      expect(client.approvalActivity.store.state.sleeping?.approvals).toEqual([known]);
      malformed = false;
      connected();
      await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(4));
      await vi.waitFor(() => expect(client.approvalActivity.store.state.sleeping?.snapshotError).toBeUndefined());
      expect(await client.answerApproval('sleeping', 'a', 'dismiss', { revision: 2 })).toContain('Po could not record');
      expect(client.approvalActivity.store.state.sleeping?.answers).toEqual({});
      expect(client.approvalActivity.store.state.sleeping?.cardErrors?.a).toContain('Po could not record');
      expect(client.approvalActivity.store.state.sleeping?.snapshotError).toBeUndefined();
      connected();
      await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(7));
      expect(client.approvalActivity.store.state.sleeping?.cardErrors?.a).toContain('Po could not record');
      stop();
      expect(await client.answerApproval('sleeping', 'a', 'dismiss', { revision: 2 })).toBe(
        'Approvals are not connected yet.',
      );
    } finally {
      stop();
      client.approvalActivity.reset();
    }
  });

  it('shows an answer before the server replies, puts a refused one back, and settles on the server list', async () => {
    const client = await load();
    client.approvalActivity.reset();
    const sessionId = platform === 'native' ? 'owner/s' : 's';
    let bState = 'pending';
    const card = (id: string, state = 'pending') => ({
      id,
      sessionId: 's',
      toolCallId: 'c',
      operation: { kind: 'tool', name: 'send' },
      requirement: 'human',
      title: 'Send?',
      summary: '',
      state,
      revision: 1,
    });
    let reply!: (value: unknown) => void;
    let connected = () => undefined as void;
    const invoke = vi.fn((call: { method: string }) =>
      call.method === 'snapshot'
        ? Promise.resolve({ cards: [card('a'), card('b', bState)], nextOffset: null })
        : new Promise((done) => {
            reply = done;
          }),
    );
    const stop = client.startApprovalRuntime({
      invokeServerMethod: invoke,
      onHubConnected: (fn: () => void) => {
        connected = fn;
        return () => undefined;
      },
      qualifySessionId: (id: string) => (platform === 'native' ? `owner/${id}` : id),
      localSessionId: (id: string) => {
        if (platform === 'native' && !id.startsWith('owner/')) throw new Error('Another host.');
        return platform === 'native' ? id.slice('owner/'.length) : id;
      },
    } as never);
    const visible = () => homeApprovals(client.approvalActivity.store.state).map(({ card }) => [card.id, card.state]);
    try {
      await vi.waitFor(() => expect(visible()).toHaveLength(2));
      const denied = client.answerApproval(sessionId, 'a', 'decide', { revision: 1, decision: 'deny' });
      expect(visible()).toEqual([['b', 'pending']]);
      expect(client.approvalActivitySource.isActive(sessionId)).toBe(true);
      reply({ ok: false, message: 'Already changed.' });
      expect(await denied).toContain('Po could not record');
      expect(visible()).toEqual([
        ['a', 'pending'],
        ['b', 'pending'],
      ]);
      const approved = client.answerApproval(sessionId, 'b', 'decide', { revision: 1, decision: 'approve' });
      expect(visible()).toEqual([
        ['a', 'pending'],
        ['b', 'approved'],
      ]);
      reply({ ok: true });
      // The snapshot that follows can still be stale; the accepted answer holds until the server shows it.
      expect(await approved).toBeUndefined();
      expect(visible()).toEqual([
        ['a', 'pending'],
        ['b', 'approved'],
      ]);
      bState = 'running';
      connected();
      await vi.waitFor(() => expect(client.approvalActivity.store.state[sessionId]?.answers).toEqual({}));
      expect(visible()).toEqual([
        ['a', 'pending'],
        ['b', 'running'],
      ]);
    } finally {
      stop();
      client.approvalActivity.reset();
    }
  });
  it('keeps a Calendar card as the server has it until the decision is acknowledged', async () => {
    const client = await load();
    client.approvalActivity.reset();
    const sessionId = platform === 'native' ? 'owner/s' : 's';
    const calendar = {
      id: 'a',
      sessionId: 's',
      toolCallId: 'c',
      operation: { kind: 'codemode', name: 'calendar.create' },
      requirement: 'human',
      title: 'Weekly planning brief',
      summary: '',
      state: 'pending',
      revision: 1,
    };
    let reply!: (value: unknown) => void;
    const invoke = vi.fn((call: { method: string }) =>
      call.method === 'snapshot'
        ? Promise.resolve({ cards: [calendar], nextOffset: null })
        : new Promise((done) => {
            reply = done;
          }),
    );
    const stop = client.startApprovalRuntime({
      invokeServerMethod: invoke,
      onHubConnected: () => () => undefined,
      qualifySessionId: (id: string) => (platform === 'native' ? `owner/${id}` : id),
      localSessionId: (id: string) => (platform === 'native' ? id.slice('owner/'.length) : id),
    } as never);
    const visible = () => homeApprovals(client.approvalActivity.store.state).map(({ card }) => card.state);
    try {
      await vi.waitFor(() => expect(visible()).toEqual(['pending']));
      const input = { revision: 1, decision: 'approve', feedback: undefined };
      const approved = client.answerApproval(sessionId, 'a', 'decide', input, { optimistic: false });
      expect(visible()).toEqual(['pending']);
      reply({ ok: false, message: 'This request changed.' });
      expect(await approved).toContain('Po could not record');
      expect(visible()).toEqual(['pending']);
      expect(client.approvalActivity.store.state[sessionId]?.answers).toEqual({});
      expect(client.approvalActivity.store.state[sessionId]?.error).toBeUndefined();
    } finally {
      stop();
      client.approvalActivity.reset();
    }
  });
  it('does not apply an in-flight snapshot after runtime stop', async () => {
    const client = await load();
    client.approvalActivity.reset();
    let resolve!: (value: unknown) => void;
    const pending = new Promise((done) => {
      resolve = done;
    });
    const stop = client.startApprovalRuntime({
      invokeServerMethod: () => pending,
      onHubConnected: () => () => undefined,
    } as never);
    stop();
    resolve({ cards: [{ id: 'late' }], nextOffset: null });
    await pending;
    await Promise.resolve();
    expect(client.approvalActivity.store.state).toEqual({});
  });
});

describe('native approvals across computers', () => {
  it('keeps every computer’s cards and sends each answer to the computer that owns it', async () => {
    const client =
      await import('../../src/extensions/workspaces/sessions/(frontend)/_lib/approvalActivityStore.native');
    client.approvalActivity.reset();
    const computer = (hostId: string) => {
      const invoke = vi.fn(async (call: { method: string }) =>
        call.method === 'snapshot'
          ? {
              cards: [
                {
                  id: `${hostId}-card`,
                  sessionId: 's',
                  toolCallId: 'c',
                  operation: { kind: 'tool', name: 'send' },
                  requirement: 'human',
                  title: 'Send?',
                  summary: '',
                  state: 'pending',
                  revision: 1,
                },
              ],
              nextOffset: null,
            }
          : { ok: true },
      );
      const stop = client.startApprovalRuntime({
        invokeServerMethod: invoke,
        onHubConnected: () => () => undefined,
        qualifySessionId: (id: string) => `${hostId}/${id}`,
        localSessionId: (id: string) => {
          if (!id.startsWith(`${hostId}/`)) throw new Error('The identifier belongs to another host.');
          return id.slice(hostId.length + 1);
        },
      } as never);
      return { invoke, stop };
    };
    const a = computer('a');
    const b = computer('b');
    try {
      const ids = () => homeApprovals(client.approvalActivity.store.state).map(({ card }) => card.id);
      await vi.waitFor(() => expect(ids()).toEqual(['a-card', 'b-card']));
      // A later snapshot from one computer must not clear the other's cards.
      await client.answerApproval('a/s', 'a-card', 'decide', { revision: 1, decision: 'approve' });
      expect(ids()).toEqual(['a-card', 'b-card']);
      expect(await client.answerApproval('b/s', 'b-card', 'decide', { revision: 1, decision: 'deny' })).toBeUndefined();
      expect(b.invoke).toHaveBeenCalledWith(
        expect.objectContaining({ method: 'decide', input: expect.objectContaining({ sessionId: 's', id: 'b-card' }) }),
      );
      expect(a.invoke).not.toHaveBeenCalledWith(
        expect.objectContaining({ input: expect.objectContaining({ id: 'b-card' }) }),
      );
    } finally {
      a.stop();
      b.stop();
      client.approvalActivity.reset();
    }
  });

  it("gathers the shell's same-owner computers into Home's one store, polling each once", async () => {
    const computer = (hostId: string) => ({
      hostId,
      invoke: vi.fn(async (call: { method: string }) =>
        call.method === 'snapshot'
          ? {
              cards: [
                {
                  id: `${hostId}-card`,
                  sessionId: 's',
                  toolCallId: 'c',
                  operation: { kind: 'tool', name: 'send' },
                  requirement: 'human',
                  title: 'Send?',
                  summary: '',
                  state: 'pending',
                  revision: 1,
                },
              ],
              nextOffset: null,
            }
          : { ok: true },
      ),
    });
    const runtimeOf = ({ hostId, invoke }: ReturnType<typeof computer>) => ({
      invokeServerMethod: invoke,
      onHubConnected: () => () => undefined,
      qualifySessionId: (id: string) => `${hostId}/${id}`,
      localSessionId: (id: string) => {
        if (!id.startsWith(`${hostId}/`)) throw new Error('The identifier belongs to another host.');
        return id.slice(hostId.length + 1);
      },
    });
    const a = computer('a');
    const b = computer('b');
    vi.resetModules();
    vi.doMock('@agimon-ai/po-core/native', async (original) => ({
      ...(await original<object>()),
      ownComputerRuntimes: () =>
        [a, b].map((entry) => ({ hostId: entry.hostId, hostLabel: `Mac ${entry.hostId}`, runtime: runtimeOf(entry) })),
    }));
    const client =
      await import('../../src/extensions/workspaces/sessions/(frontend)/_lib/approvalActivityStore.native');
    const stopOwn = client.startApprovalRuntime(runtimeOf(a) as never);
    const stopOthers = client.startOwnComputerApprovals(client.ownComputerIds());
    try {
      const ids = () => homeApprovals(client.approvalActivity.store.state).map(({ card }) => card.id);
      await vi.waitFor(() => expect(ids()).toEqual(['a-card', 'b-card']));
      const labels = () =>
        Object.fromEntries(
          homeApprovals(client.approvalActivity.store.state).map(({ card }) => [card.id, card.hostLabel]),
        );
      // Only the shell's other computers carry a label; the page's own runtime does not.
      expect(labels()).toEqual({ 'a-card': undefined, 'b-card': 'Mac b' });
      // `a` already had its own poller, so the shell's copy of it never starts a second one.
      expect(a.invoke.mock.calls.filter(([call]) => call.method === 'snapshot')).toHaveLength(1);
      expect(await client.answerApproval('b/s', 'b-card', 'decide', { revision: 1, decision: 'deny' })).toBeUndefined();
      expect(b.invoke).toHaveBeenCalledWith(
        expect.objectContaining({ method: 'decide', input: expect.objectContaining({ sessionId: 's', id: 'b-card' }) }),
      );
      stopOthers();
      // `b` is no longer polled, so its card leaves Home even though the store still holds it.
      expect(client.polledHomeApprovals().map(({ card }) => card.id)).toEqual(['a-card']);
      expect(await client.answerApproval('b/s', 'b-card', 'decide', { revision: 1, decision: 'deny' })).toBe(
        'The computer this request came from is not connected right now.',
      );
    } finally {
      stopOthers();
      stopOwn();
      client.approvalActivity.reset();
      vi.doUnmock('@agimon-ai/po-core/native');
      vi.resetModules();
    }
  });
});

describe('approval reviews', () => {
  const card = (kind: 'tool' | 'codemode', name: string, details?: { label: string; value: string }[]) =>
    ({
      id: 'a',
      toolCallId: 'c',
      operation: { kind, name },
      requirement: 'human',
      title: 'Weekly planning brief',
      summary: 'Po will create a recurring Calendar event.',
      ...(details ? { details } : {}),
      revision: 1,
      state: 'pending',
    }) as const;

  it('selects Calendar requests by exact operation, not title', () => {
    for (const [kind, name] of [
      ['codemode', 'calendar.create'],
      ['codemode', 'calendar.update'],
      ['codemode', 'calendar.loopStart'],
      ['tool', 'calendar_schedule'],
      ['tool', 'loop_start'],
    ] as const)
      expect(isCalendarApproval(card(kind, name))).toBe(true);
    expect(isCalendarApproval(card('tool', 'calendar.create'))).toBe(false);
    expect(isCalendarApproval(card('codemode', 'calendar.list'))).toBe(false);
    expect(isCalendarApproval(card('codemode', 'outbox.send'))).toBe(false);
  });

  it('shows the first Schedule, or Change, and refuses a request with no review details', () => {
    const schedule = card('codemode', 'calendar.create', [
      { label: 'Schedule', value: 'Mondays at 9:00 am' },
      { label: 'Runs in', value: 'This session' },
    ]);
    expect(approvalReview(schedule)).toMatchObject({ reviewable: true });
    // The legacy one-line glance is not a fact to review, so it never reaches the details.
    expect(
      approvalReview({ ...schedule, details: [...schedule.details!, { label: 'At a glance', value: 'Mondays' }] })
        .details,
    ).toEqual(schedule.details);
    expect(
      approvalReview(card('codemode', 'calendar.update', [{ label: 'Change', value: 'Moves to 10:00 am' }])),
    ).toMatchObject({ reviewable: true, contentLabel: 'Prompt' });
    expect(approvalReview(card('codemode', 'calendar.create'))).toMatchObject({ reviewable: false });
    expect(
      approvalReview(card('codemode', 'calendar.create', [{ label: 'Runs in', value: 'This session' }])),
    ).toMatchObject({ reviewable: false });
  });

  it('names Calendar as the source, and shows every other request from its own description', () => {
    expect(approvalReview(card('codemode', 'calendar.create'))).toMatchObject({ source: 'Calendar' });
    const generic = {
      ...card('codemode', 'ios.acquireDevice', [{ label: 'Device', value: 'Ann iPhone' }]),
      source: 'iOS',
      summary: 'Lets this session control apps on your phone.',
    };
    expect(approvalReview(generic)).toEqual({
      source: 'iOS',
      reviewable: true,
      details: [{ label: 'Device', value: 'Ann iPhone' }],
      contentLabel: 'Text to approve',
      rejectDescription: 'This request won’t run.',
      approvedNote: 'Approved. It runs when the session can.',
    });
    expect(approvalReview({ ...generic, source: undefined, summary: '' })).toMatchObject({ source: undefined });
  });
});

it('localizes approval presentation while preserving raw descriptions and protocol states', async () => {
  const { registerLocaleCatalog, setLocale, resetLocaleForTests, t } = await import('@agimon-ai/po-core/web');
  registerLocaleCatalog('zh-CN', {
    'approval.state.pending': '等待审批',
    'approval.ui.textToApprove': '待审批的文本',
    'approval.ui.requestWontRun': '此请求不会执行。',
  });
  setLocale('zh-CN');
  try {
    const card = parseApprovalActivity(
      {
        approvals: [
          {
            id: 'a',
            toolCallId: 'call',
            revision: 1,
            state: 'pending',
            requirement: 'human',
            title: 'Raw title',
            summary: 'Raw summary',
            content: 'raw input',
            source: 'Raw source',
            details: [{ label: 'Raw label', value: 'Raw value' }],
            operation: { kind: 'tool', name: 'send' },
          },
        ],
      },
      parsePoApprovalPrompt,
    )?.approvals[0];
    expect(card).toBeDefined();
    expect(approvalStateLabel(card!.state, t)).toBe('等待审批');
    expect(approvalReview(card!, t)).toMatchObject({
      contentLabel: '待审批的文本',
      rejectDescription: '此请求不会执行。',
      source: 'Raw source',
      details: [{ label: 'Raw label', value: 'Raw value' }],
    });
    expect(card).toMatchObject({ state: 'pending', requirement: 'human', content: 'raw input', title: 'Raw title' });
    expect(decisionFailure({ ok: false, message: 'raw failure' })).toContain('Po could not record');
  } finally {
    resetLocaleForTests();
  }
});

const wireCard = (overrides: Record<string, unknown> = {}) =>
  parseApprovalActivity(
    {
      approvals: [
        {
          id: 'card-1',
          toolCallId: 'call-1',
          revision: 1,
          state: 'pending',
          requirement: 'human',
          title: 'Deploy release',
          summary: 'Deploy to staging',
          operation: { kind: 'tool', name: 'deploy' },
          ...overrides,
        },
      ],
    },
    parsePoApprovalPrompt,
  )!.approvals[0]!;

describe('Step 5 approval queue counts, workspaceId filtering, scoped errors, and offline status', () => {
  it('counts strictly pending actionable cards and excludes gone or read-only cards', () => {
    const cards = [
      wireCard({ id: 'p1', state: 'pending' }),
      wireCard({ id: 'p2', state: 'pending', sessionGone: true }),
      wireCard({ id: 'p-readonly', state: 'pending', canDecide: false }),
      wireCard({ id: 'p-decidable', state: 'pending', canDecide: true }),
      wireCard({ id: 'a1', state: 'approved' }),
      wireCard({ id: 'r1', state: 'running' }),
      wireCard({ id: 'i1', state: 'interrupted' }),
    ];
    expect(actionableCount(cards)).toBe(2);
  });

  it('home-attention fill counts only actionable cards and drops immediately on optimistic approval', () => {
    const source = approvalHomeAttention.data as {
      subscribe: (listener: () => void) => () => void;
      getSnapshot: () => number;
    };
    const pendingLegacy = wireCard({ id: 'p-legacy', state: 'pending' });
    const pendingDecidable = wireCard({ id: 'p-decide', state: 'pending', canDecide: true });
    const pendingReadOnly = wireCard({ id: 'p-readonly', state: 'pending', canDecide: false });
    const pendingGone = wireCard({ id: 'p-gone', state: 'pending', sessionGone: true });
    const running = wireCard({ id: 'r1', state: 'running' });
    const interrupted = wireCard({ id: 'i1', state: 'interrupted' });

    const notifications = vi.fn();
    const stop = source.subscribe(notifications);
    try {
      approvalActivity.store.setState(() => ({
        s1: {
          approvals: [pendingLegacy, pendingDecidable, pendingReadOnly, pendingGone, running, interrupted],
          answers: {},
        },
      }));
      expect(source.getSnapshot()).toBe(2);
      expect(notifications).toHaveBeenCalled();

      // Optimistic approval keeps the card in homeApprovals as state 'approved' until settled,
      // but the Home attention count must drop immediately.
      approvalActivity.store.setState(() => ({
        s1: {
          approvals: [pendingLegacy, pendingDecidable, pendingReadOnly, pendingGone, running, interrupted],
          answers: { 'p-decide': 'approve' },
        },
      }));
      expect(homeApprovals(approvalActivity.store.state).map((entry) => entry.card.id)).toContain('p-decide');
      expect(source.getSnapshot()).toBe(1);
    } finally {
      stop();
      approvalActivity.store.setState(() => ({}));
    }
  });

  it('pins Build request B to the reviewed Outback revision across refreshes', () => {
    const pointer = { sessionId: 'build', workspaceId: 'outback', requestId: 'B', revision: 3, confirmed: true };
    const a = wireCard({ id: 'A', workspaceId: 'outback' });
    const b = wireCard({ id: 'B', revision: 3, workspaceId: 'outback' });
    const focus = (cards: (typeof b)[]) =>
      focusedApproval(pointer, homeApprovals({ build: { approvals: cards, answers: {} } }), (_, id, ids) =>
        ids?.includes(id) ? 'pending' : 'resolved-elsewhere',
      );
    expect(focus([a, b]).cards.map((item) => item.card.id)).toEqual(['B']);
    expect(focus([a])).toEqual({ status: 'resolved-elsewhere', cards: [] });
    for (const change of [{ revision: 4 }, { workspaceId: 'other' }, { canDecide: false }]) {
      expect(focus([a, { ...b, ...change }])).toEqual({ status: 'unavailable', cards: [] });
    }
  });
  it('never substitutes another Home request or a duplicate ID from a different session', () => {
    const pointer = { sessionId: 's1', requestId: 'exact', confirmed: true };
    const items = homeApprovals({
      s1: { approvals: [wireCard({ id: 'other' }), wireCard({ id: 'exact' })], answers: {} },
      s2: { approvals: [wireCard({ id: 'exact' })], answers: {} },
    });
    const resolve = (_session: string, id: string, ids?: readonly string[]) =>
      ids?.includes(id) ? ('pending' as const) : ('resolved-elsewhere' as const);
    const focused = focusedApproval(pointer, items, resolve);
    expect(focused.cards.map(({ sessionId, card }) => [sessionId, card.id])).toEqual([['s1', 'exact']]);
    const remaining = items.filter((item) => item !== focused.cards[0]);
    expect(focusedApproval(pointer, remaining, resolve)).toEqual({ status: 'resolved-elsewhere', cards: [] });
    const unavailable = { status: 'unavailable', cards: [] };
    expect(focusedApproval({ ...pointer, confirmed: false }, items, resolve)).toEqual(unavailable);
    expect(focusedApproval(pointer, items, undefined)).toEqual(unavailable);
    expect(focusedApproval(pointer, items, () => 'unavailable')).toEqual(unavailable);
  });
  it('propagates stable workspaceId and filters identical workspace display names cleanly', () => {
    const wsA = wireCard({ id: 'a', workspaceName: 'po-app', workspaceId: 'ws-a' });
    const wsB = wireCard({ id: 'b', workspaceName: 'po-app', workspaceId: 'ws-b' });
    expect(wsA.workspaceId).toBe('ws-a');
    expect(wsB.workspaceId).toBe('ws-b');
    const items = homeApprovals({
      s1: { approvals: [wsA], answers: {} },
      s2: { approvals: [wsB], answers: {} },
    });
    expect(filterHomeApprovalsByWorkspace(items, 'ws-a').map((item) => item.card.id)).toEqual(['a']);
    expect(filterHomeApprovalsByWorkspace(items, 'ws-b').map((item) => item.card.id)).toEqual(['b']);
    expect(filterHomeApprovalsByWorkspace(items, undefined).map((item) => item.card.id)).toEqual(['a', 'b']);
  });

  it('scopes cardErrors strictly to the originating (sessionId, cardId)', () => {
    const cardA = wireCard({ id: 'card-a' });
    const cardB = wireCard({ id: 'card-b' });
    const cardC = wireCard({ id: 'card-c' });
    const items = homeApprovals({
      'session-1': {
        approvals: [cardA, cardB],
        answers: {},
        cardErrors: { 'card-a': 'Card A failed' },
      },
      'session-2': {
        approvals: [cardC],
        answers: {},
      },
    });
    expect(items.find((item) => item.card.id === 'card-a')?.error).toBe('Card A failed');
    expect(items.find((item) => item.card.id === 'card-b')?.error).toBeUndefined();
    expect(items.find((item) => item.card.id === 'card-c')?.error).toBeUndefined();
  });

  it('distinguishes offline disconnect from transient refresh failure even with 0 loaded cards', () => {
    expect(homeApprovalStatus({}, { connected: false })).toEqual({ offline: true });
    expect(homeApprovalStatus({}, { connected: true, hostSnapshotError: 'Socket disconnected' })).toEqual({
      offline: true,
      snapshotError: 'Socket disconnected',
    });
    expect(homeApprovalStatus({}, { connected: true, hostSnapshotError: 'Invalid approval snapshot.' })).toEqual({
      offline: false,
      snapshotError: 'Invalid approval snapshot.',
    });
    expect(homeApprovalStatus({}, { connected: true })).toEqual({ offline: false });
  });
});

it('keeps only valid pinned evidence references and bounds display metadata from the wire', () => {
  const pin = {
    approvalId: 'a',
    revision: 3,
    pinIndex: 0,
    sha256: 'hash',
    sizeBytes: 9,
    label: 'Report',
    path: 'report.txt',
  };
  const card = {
    id: 'a',
    toolCallId: 'c',
    operation: { kind: 'tool', name: 'send' },
    requirement: 'ask',
    title: 'Review report',
    summary: '',
    revision: 3,
    state: 'pending',
  };
  const parse = (fields: object) =>
    parseApprovalActivity({ approvals: [{ ...card, ...fields }] }, parsePoApprovalPrompt)?.approvals[0];
  const malformed = [
    'report.txt',
    null,
    [],
    { ...pin, approvalId: null },
    { ...pin, revision: '3' },
    { ...pin, revision: 3.5 },
    { ...pin, pinIndex: '0' },
    { ...pin, pinIndex: 0.5 },
    { ...pin, pinIndex: -1 },
    { ...pin, sha256: null },
    { ...pin, sizeBytes: '9' },
    { ...pin, label: null },
    { ...pin, path: null },
  ];
  expect(parse({ pinnedArtifacts: malformed })).not.toHaveProperty('pinnedArtifacts');
  expect(
    parse({ pinnedArtifacts: [...malformed, { ...pin, content: 'never render raw bytes' }], pinnedEvidenceCount: 1 }),
  ).toMatchObject({ pinnedArtifacts: [pin], pinnedEvidenceCount: 1 });
  expect(parse({ pinnedArtifacts: [pin] })?.pinnedArtifacts).toEqual([pin]);
  for (const count of ['1', 0, 1.5]) {
    expect(parse({ pinnedEvidenceCount: count })).not.toHaveProperty('pinnedEvidenceCount');
  }
  const long = 'x'.repeat(700);
  expect(
    parse({ reason: long, sessionName: long, workspaceName: long, workspaceId: long, sessionId: long }),
  ).toMatchObject({
    reason: long.slice(0, 600),
    sessionName: long.slice(0, 200),
    workspaceName: long.slice(0, 200),
    workspaceId: long.slice(0, 200),
    sessionId: long.slice(0, 200),
  });
  for (const field of ['sessionName', 'workspaceName', 'workspaceId', 'sessionId']) {
    expect(parse({ [field]: '' })).not.toHaveProperty(field);
  }
});

it('uses live compaction only while the approved plan runs', () => {
  const plan = {
    id: 'p',
    revision: 1,
    title: 'Plan',
    summary: '',
    toolCallId: 'c',
    requirement: 'human',
    operation: { kind: 'tool', name: 'complete_plan' },
    state: 'running',
  } as const;
  expect(approvalReview(plan).approvedNote).toBe('Plan approved.');
  for (const state of ['pending', 'approved', 'interrupted'] as const) {
    expect(planProgress({ ...plan, state }, true)).toBeUndefined();
  }
  expect(planProgress(plan, false)).toBe('Preparing to implement…');
  expect(planProgress(plan, true)).toBe('Compacting session…');
  expect(planProgress({ ...plan }, false)).toBe('Preparing to implement…');
  expect(planProgress({ ...plan, operation: { kind: 'tool', name: 'other' } }, true)).toBeUndefined();
});

it('publishes a running plan through compaction and removes it after one approval', async () => {
  const { root, mine, theirs } = await sessions();
  let finish!: () => void;
  const hold = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const execute = vi.fn(async () => {
    await hold;
    return { ok: true };
  });
  mine.service.registerExecutor('tool', execute);
  try {
    const { id } = await mine.service.submit({ ...request('s1'), operation: { kind: 'tool', name: 'complete_plan' } });
    await mine.decide(id, 1, 'approve');
    const draining = root.drain('s1');
    await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
    const [running] = await mine.cards();
    expect(planProgress(running!, false)).toBe('Preparing to implement…');
    expect(planProgress((await mine.cards())[0]!, true)).toBe('Compacting session…');
    expect(await theirs.cards()).toEqual([]);
    expect(planProgress(running!, false)).toBe('Preparing to implement…');
    finish();
    await draining;
    await vi.waitFor(async () => expect(await mine.cards()).toEqual([]));
    expect(execute).toHaveBeenCalledOnce();
  } finally {
    finish();
    mine.dispose();
    theirs.dispose();
    root.dispose();
  }
});

it('presents pending MCP calls without interpreting translated evidence or changing grant consequences', () => {
  const t = (_key: string, fallback: string) => fallback;
  const card = {
    id: 'a',
    toolCallId: 'c',
    operation: { kind: 'tool', name: 'mcp_use' },
    requirement: 'human',
    source: 'MCP',
    title: 'tracker: delete',
    summary: 'Deletes an issue.',
    sessionName: 'Release',
    workspaceName: 'Atlas',
    details: [
      { label: '环境', value: 'dev' },
      { label: '环境', value: 'default' },
    ],
    content: '{"issue":1}',
    revision: 2,
    state: 'pending',
  } as const;
  expect(mcpActionReview(card, t)).toEqual({
    context: 'Atlas / Release',
    heading: 'Review action',
    action: 'Allow once',
  });
  expect(approvalReview(card).details).toEqual(card.details);
  const grant = { ...card, operation: { kind: 'grant', name: 'tracker__delete' } } as const;
  expect(mcpActionReview(grant, t)?.action).toBe('Allow once');
  expect(approvalReview(grant).approvedNote).toContain('Nothing ran yet');
  expect(mcpActionReview({ ...card, source: 'Other' }, t)).toBeUndefined();
  expect(mcpActionReview({ ...card, operation: { kind: 'escalation', name: 'mcp_use' } }, t)).toBeUndefined();
  expect(mcpActionReview({ ...card, state: 'running' }, t)).toBeUndefined();
  expect(mcpActionReview({ ...card, sessionGone: true }, t)).toBeUndefined();
});

describe('pinned reports and new card fields', () => {
  const base = {
    id: 'a',
    toolCallId: 'c',
    operation: { kind: 'tool' as const, name: 'n' },
    requirement: 'ask' as const,
    title: 't',
    summary: '',
    revision: 1,
    state: 'pending' as const,
  };
  const pin = (pinIndex: number, path: string, extra: Record<string, unknown> = {}) => ({
    approvalId: 'a',
    revision: 1,
    pinIndex,
    sha256: 'h',
    sizeBytes: 1,
    label: path,
    path,
    ...extra,
  });

  it('puts the CSP first and inlines linked sibling CSS with </style> escaped', () => {
    const { html, omittedImages } = buildPinnedHtmlReportDocument(
      '<html><link rel="stylesheet" href="./style.css"><p>hi</p></html>',
      'approvals/x/report.html',
      [{ path: 'approvals/x/style.css', mimeType: 'text/css', encoding: 'utf8', content: 'p{}</style><script>' }],
    );
    expect(html.startsWith('<head><meta http-equiv="Content-Security-Policy"')).toBe(true);
    expect(html).toContain(PINNED_REPORT_CSP);
    expect(html).not.toContain('<link');
    expect(html).toContain('<style>p{}<\\/style><script></style>');
    expect(omittedImages).toEqual([]);
  });

  it('embeds images within budget and omits those that would overflow 3.5M characters', () => {
    const small = { path: 'approvals/x/a.png', mimeType: 'image/png', encoding: 'base64' as const, content: 'AAAA' };
    const big = { ...small, path: 'approvals/x/b.png', content: 'B'.repeat(3_500_001) };
    const { html, omittedImages } = buildPinnedHtmlReportDocument(
      '<img src="a.png"><img src="b.png">',
      'approvals/x/report.html',
      [small, big],
    );
    expect(html).toContain('src="data:image/png;base64,AAAA"');
    expect(html).toContain('src="b.png"');
    expect(omittedImages).toEqual(['approvals/x/b.png']);
    expect(html.length).toBeLessThan(3_500_000);
  });

  it('finds an evidence pin by path, never the report pin', () => {
    const card = {
      ...base,
      pinnedArtifacts: [pin(0, 'r.html', { role: 'report' }), pin(1, 'e.md', { role: 'evidence' }), pin(2, 'r.html')],
    };
    expect(pinIndexForArtifact(card, 'e.md')).toBe(1);
    expect(pinIndexForArtifact(card, 'r.html')).toBe(2);
    expect(pinIndexForArtifact(card, 'missing')).toBeUndefined();
  });

  it('maps structured decision failure codes', () => {
    expect(decisionFailure({ ok: false, code: 'stale_revision' })).toContain('changed');
    expect(decisionFailure({ ok: false, code: 'host_disconnected' })).toBe(
      'The computer this request came from is not connected right now.',
    );
    expect(decisionFailure({ ok: false, code: 'other', message: 'secret stack' })).toContain('could not record');
  });

  it('parses report, artifact folder, host label, and pin role/origin/folder, capping pins at nine', () => {
    const parsed = parseApprovalActivity(
      {
        approvals: [
          {
            ...base,
            report: { path: 'approvals/x/report.html', label: 'Report' },
            artifactFolder: 'approvals/x',
            hostLabel: 'Studio Mac',
            pinnedArtifacts: [
              pin(0, 'approvals/x/report.html', { role: 'report', origin: 'assistant', folderPath: 'approvals/x' }),
              pin(1, 'e.md', { role: 'bogus', origin: 'bogus', folderPath: '' }),
              ...Array.from({ length: 10 }, (_, index) => pin(index + 2, `f${index}.md`)),
            ],
          },
        ],
      },
      parsePoApprovalPrompt,
    )?.approvals[0];
    expect(parsed).toMatchObject({
      report: { path: 'approvals/x/report.html', label: 'Report' },
      artifactFolder: 'approvals/x',
      hostLabel: 'Studio Mac',
    });
    expect(parsed?.pinnedArtifacts).toHaveLength(9);
    expect(parsed?.pinnedArtifacts?.[0]).toMatchObject({
      role: 'report',
      origin: 'assistant',
      folderPath: 'approvals/x',
    });
    expect(parsed?.pinnedArtifacts?.[1]).not.toHaveProperty('role');
    expect(parsed?.pinnedArtifacts?.[1]).not.toHaveProperty('origin');
    expect(parsed?.pinnedArtifacts?.[1]).not.toHaveProperty('folderPath');
  });
});

it('shows spoken answers for only the exact armed ask revision and rejects session-wide sources', () => {
  const voice = approvalVoiceFixture(askCard, askCard);
  expect(approvalVoiceHintSlot.parse?.({ subscribe: vi.fn(), isActive: () => true })).toBeNull();
  expect(approvalVoiceHintSlot.parse?.(voice.sources[0])).toBe(voice.sources[0]);
  expect(armedVoiceCard([askCard], voice)).toBe(askCard);
  expect(armedVoiceCard([askCard], undefined)).toBeUndefined();
  expect(armedVoiceCard([askCard], approvalVoiceFixture(askCard))).toBeUndefined();
  for (const mismatch of [{ hostId: 'other' }, { sessionId: 'other' }, { approvalId: 'other' }, { revision: 2 }]) {
    expect(armedVoiceCard([askCard], { ...voice, card: { ...voice.card, ...mismatch } })).toBeUndefined();
  }
  expect(armedVoiceCard([askCard, humanCard], voice)).toBeUndefined();
  for (const change of [
    { requirement: 'human' },
    { revision: 2 },
    { sessionGone: true },
    { canDecide: false },
    { state: 'approved' },
  ] as const) {
    expect(armedVoiceCard([{ ...askCard, ...change }], voice)).toBeUndefined();
  }
});

it.each([
  ['web', () => import('../../src/extensions/workspaces/sessions/(frontend)/_lib/approvalActivityStore')],
  ['native', () => import('../../src/extensions/workspaces/sessions/(frontend)/_lib/approvalActivityStore.native')],
] as const)('clears %s card binding on a missing or invalid origin', async (_, load) => {
  const { approvalActivity: store, approvalActivityChannel: channel } = await load();
  const session = 'host/session';
  const { card } = approvalVoiceFixture(askCard, askCard);
  for (const voiceCard of [
    card,
    undefined,
    card,
    { ...card, hostId: '' },
    { ...card, hostId: 'wrong' },
    { ...card, sessionId: 'wrong' },
  ]) {
    const payload = parseApprovalActivity({ approvals: [askCard], voiceCard }, parsePoApprovalPrompt)!;
    channel.apply(session, payload);
    expect(store.store.state[session]?.voiceCard).toEqual(voiceCard === card ? card : undefined);
  }
});
