import { expect, it, vi } from 'vitest';

import { ApprovalRequestError } from '../../../src/dataTypes/approvalRootErrors';
import {
  approveVerified,
  needsDeviceCheck,
} from '../../../src/extensions/workspaces/sessions/(frontend)/_lib/verifiedApproval';
import { createVerifiedApprovalApi } from '../../../src/services/verifiedApproval';
import type { ApprovalCardWire } from '../../../src/types/approvalActivity';

const LOCAL = { 'x-po-api-caller-locality': 'local', 'x-po-api-caller-step-up': 'not-required' };
const phone = (stepUp: string, access?: string) => ({
  'x-po-api-caller-locality': 'remote',
  'x-po-api-caller-step-up': stepUp,
  'x-po-api-caller-device-id': 'phone',
  ...(access === undefined ? {} : { 'x-po-api-caller-access': access }),
});
const body = { sessionId: 's1', id: 'a1', revision: 2 };

function setup() {
  const decide = vi.fn(async (..._args: unknown[]) => ({}));
  const api = createVerifiedApprovalApi(() => ({ open: async () => [{ id: 'a1' }], decide }) as never);
  const approve = (headers: Record<string, string>, payload: unknown = body) =>
    api.fetch(new Request('http://po/approve', { method: 'POST', headers, body: JSON.stringify(payload) }));
  return { decide, approve };
}

it('approves the exact card for this computer and for a device that was just checked', async () => {
  const { decide, approve } = setup();
  for (const headers of [LOCAL, phone('verified'), phone('verified', 'owner')])
    expect((await approve(headers)).status).toBe(200);
  expect(decide).toHaveBeenCalledTimes(3);
  expect(decide.mock.calls[1]).toMatchObject([
    'a1',
    2,
    'approve',
    undefined,
    { hostOwner: true, deviceVerified: true },
  ]);
});

it('refuses an unchecked device, a teammate, voice and an unknown caller', async () => {
  const { decide, approve } = setup();
  for (const headers of [
    phone('not-required'),
    phone('unavailable', 'owner'),
    phone('verified', 'member'),
    { ...LOCAL, 'x-po-voice-actor': 'someone' },
    {},
  ])
    expect((await approve(headers)).status).toBe(403);
  expect(decide).not.toHaveBeenCalled();
});

it('refuses other input, a card that is gone, and passes on a stale card', async () => {
  const { decide, approve } = setup();
  expect((await approve(LOCAL, { ...body, decision: 'approve' })).status).toBe(400);
  expect((await approve(LOCAL, { ...body, id: 'other' })).status).toBe(404);
  decide.mockRejectedValueOnce(new ApprovalRequestError({ message: 'Changed.', status: 409, code: 'stale_revision' }));
  const stale = await approve(LOCAL);
  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({ ok: false, code: 'stale_revision' });
});

const verifyCard = (id: string, verifyDevice?: boolean): ApprovalCardWire =>
  ({
    id,
    revision: 2,
    toolCallId: 'c1',
    operation: { kind: 'tool', name: 'send' },
    requirement: 'human',
    title: 'Allow?',
    summary: '',
    state: 'pending',
    ...(verifyDevice === undefined ? {} : { verifyDevice }),
  }) as ApprovalCardWire;

it('checks devices only when approving a card marked verifyDevice', () => {
  const cards = [verifyCard('guarded', true), verifyCard('plain', false), verifyCard('unset')];
  expect(needsDeviceCheck(cards, 'guarded', 'decide', 'approve')).toBe(true);
  expect(needsDeviceCheck(cards, 'guarded', 'decide', 'deny')).toBe(false);
  expect(needsDeviceCheck(cards, 'guarded', 'dismiss', 'approve')).toBe(false);
  expect(needsDeviceCheck(cards, 'plain', 'decide', 'approve')).toBe(false);
  expect(needsDeviceCheck(cards, 'unset', 'decide', 'approve')).toBe(false);
  expect(needsDeviceCheck(cards, 'missing', 'decide', 'approve')).toBe(false);
});

it('posts verified approvals to the step-up route and normalizes non-JSON replies', async () => {
  const request = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ ok: true }));
  expect(await approveVerified(request, body)).toEqual({ ok: true });
  expect(request).toHaveBeenCalledWith('/api/plugins/approval/approve', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

  request.mockResolvedValueOnce(Response.json({ error: 'Verify your device.' }, { status: 403 }));
  expect(await approveVerified(request, body)).toEqual({ ok: false, message: 'Verify your device.' });

  request.mockResolvedValueOnce(new Response('bad gateway', { status: 502 }));
  expect(await approveVerified(request, body)).toEqual({ ok: false, message: 'HTTP 502' });
});

it('routes web verified approvals through step-up and refuses missing step-up or remote hosts', async () => {
  const client = await import('../../../src/extensions/workspaces/sessions/(frontend)/_lib/approvalActivityStore');
  client.approvalActivity.reset();
  const remoteSession = '00000000-0000-4000-8000-0000000c10d0/s1';
  const invoke = vi.fn(async (call: { method: string }) =>
    call.method === 'snapshot' ? { cards: [], nextOffset: null } : { ok: true },
  );
  const requestWithStepUp = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ ok: true }));

  const seed = (sessionId: string, card: ApprovalCardWire) =>
    client.approvalActivity.update(sessionId, (current) => ({ ...current, approvals: [card] }));

  const stopNoStepUp = client.startApprovalRuntime({
    invokeServerMethod: invoke,
    onHubConnected: () => () => undefined,
  } as never);
  try {
    seed('s1', verifyCard('a1', true));
    expect(await client.answerApproval('s1', 'a1', 'decide', { revision: 2, decision: 'approve' })).toBe(
      'This approval needs a device check. Update this app, or approve it on the computer.',
    );
    expect(invoke.mock.calls.filter(([call]) => call.method === 'decide')).toHaveLength(0);
  } finally {
    stopNoStepUp();
    client.approvalActivity.reset();
  }

  invoke.mockClear();
  const stopWithStepUp = client.startApprovalRuntime({
    invokeServerMethod: invoke,
    requestWithStepUp,
    onHubConnected: () => () => undefined,
  } as never);
  try {
    seed('s1', verifyCard('a1', true));
    seed(remoteSession, verifyCard('r1', true));
    expect(await client.answerApproval('s1', 'a1', 'decide', { revision: 2, decision: 'approve' })).toBeUndefined();
    expect(requestWithStepUp).toHaveBeenCalledTimes(1);
    expect(requestWithStepUp).toHaveBeenCalledWith('/api/plugins/approval/approve', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 's1', id: 'a1', revision: 2 }),
    });
    expect(invoke.mock.calls.filter(([call]) => call.method === 'decide')).toHaveLength(0);

    seed('s1', verifyCard('a1', true));
    expect(await client.answerApproval('s1', 'a1', 'decide', { revision: 2, decision: 'deny' })).toBeUndefined();
    expect(requestWithStepUp).toHaveBeenCalledTimes(1);
    expect(invoke.mock.calls.filter(([call]) => call.method === 'decide')).toHaveLength(1);

    expect(await client.answerApproval(remoteSession, 'r1', 'decide', { revision: 2, decision: 'approve' })).toBe(
      'This approval needs a device check. Update this app, or approve it on the computer.',
    );
    expect(requestWithStepUp).toHaveBeenCalledTimes(1);
    expect(invoke.mock.calls.filter(([call]) => call.method === 'decide')).toHaveLength(1);
  } finally {
    stopWithStepUp();
    client.approvalActivity.reset();
  }
});

it('routes native verified approvals through step-up with localSessionId and refuses missing step-up', async () => {
  const client =
    await import('../../../src/extensions/workspaces/sessions/(frontend)/_lib/approvalActivityStore.native');
  client.approvalActivity.reset();
  const invoke = vi.fn(async (call: { method: string }) =>
    call.method === 'snapshot' ? { cards: [], nextOffset: null } : { ok: true },
  );
  const requestWithStepUp = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ ok: true }));
  const localSessionId = (id: string) => (id.startsWith('owner/') ? id.slice('owner/'.length) : id);

  const seed = (sessionId: string, card: ApprovalCardWire) =>
    client.approvalActivity.update(sessionId, (current) => ({ ...current, approvals: [card] }));

  const stopNoStepUp = client.startApprovalRuntime({
    invokeServerMethod: invoke,
    onHubConnected: () => () => undefined,
    qualifySessionId: (id: string) => `owner/${id}`,
    localSessionId,
  } as never);
  try {
    seed('owner/s1', verifyCard('a1', true));
    expect(await client.answerApproval('owner/s1', 'a1', 'decide', { revision: 2, decision: 'approve' })).toBe(
      'This approval needs a device check. Update this app, or approve it on the computer.',
    );
    expect(invoke.mock.calls.filter(([call]) => call.method === 'decide')).toHaveLength(0);
  } finally {
    stopNoStepUp();
    client.approvalActivity.reset();
  }

  invoke.mockClear();
  const stopWithStepUp = client.startApprovalRuntime({
    invokeServerMethod: invoke,
    requestWithStepUp,
    onHubConnected: () => () => undefined,
    qualifySessionId: (id: string) => `owner/${id}`,
    localSessionId,
  } as never);
  try {
    seed('owner/s1', verifyCard('a1', true));
    expect(
      await client.answerApproval('owner/s1', 'a1', 'decide', { revision: 2, decision: 'approve' }),
    ).toBeUndefined();
    expect(requestWithStepUp).toHaveBeenCalledTimes(1);
    expect(requestWithStepUp).toHaveBeenCalledWith('/api/plugins/approval/approve', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 's1', id: 'a1', revision: 2 }),
    });
    expect(invoke.mock.calls.filter(([call]) => call.method === 'decide')).toHaveLength(0);

    seed('owner/s1', verifyCard('a1', true));
    expect(await client.answerApproval('owner/s1', 'a1', 'decide', { revision: 2, decision: 'deny' })).toBeUndefined();
    expect(requestWithStepUp).toHaveBeenCalledTimes(1);
    expect(invoke.mock.calls.filter(([call]) => call.method === 'decide')).toHaveLength(1);
  } finally {
    stopWithStepUp();
    client.approvalActivity.reset();
  }
});
