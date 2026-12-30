import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import {
  PoSessionConsultContract,
  PoSessionCollaborationAddressedContract,
  type ProtocolClient,
} from '@agimon-ai/po-core/sessionProtocol';
import { railSummaries } from '@agimon-ai/po-web-dashboard/core';
import { expect, it, vi } from 'vitest';

import { watchPeople } from '../src/app/useNativeCollaboration';

const { stage, save } = vi.hoisted(() => ({ stage: vi.fn(), save: vi.fn(async () => {}) }));
vi.mock('expo-file-system', () => ({
  File: class {
    size = 10;
    base64 = async () => 'AQID';
  },
}));
vi.mock('expo-document-picker', () => ({
  getDocumentAsync: async () => ({ assets: [{ uri: 'fixture', name: 'private.txt' }] }),
}));
vi.mock('../src/services/accountClient', () => ({
  hostedTeam: async () => ({
    issuer: 'issuer',
    client: {
      read: async () => ({
        id: 'org',
        name: 'Acme',
        people: [
          { userId: 'subject', name: 'Ari', you: true },
          { userId: 'peer', name: 'Priya' },
          { userId: 'outside', name: 'Leo' },
        ],
      }),
    },
  }),
}));
vi.mock('../src/services/apiTransport', () => ({
  apiTransportForHost: () => async () => ({
    ok: true,
    json: async () => ({ visibility: 'private', owner: { issuer: 'issuer', org: 'org', subject: 'subject' } }),
  }),
}));
vi.mock('../src/services/sessionRuntime', () => ({ collaborationClients: {} }));
vi.mock('../src/services/nativeComposerDrafts', () => ({
  nativeComposerDrafts: { load: async () => 'private draft', save },
}));
vi.mock('@agimon-ai/po-core/native', () => ({ t: (_key: string, fallback: string) => fallback }));

const peer = JSON.stringify(['issuer', 'peer']);
async function fixture(state = 'off', hostOwner = false, associated = false, canOwnSession = false) {
  const submitArbitrated = vi.fn(async (_request: Record<string, unknown>) => ({ status: 'admitted' }));
  const shareHumanMessageWithAssistant = vi.fn(async (_request: Record<string, unknown>) => ({ status: 'admitted' }));
  const postHumanMessage = vi.fn(async (_request: Record<string, unknown>) => ({ status: 'admitted' }));
  const readRoom = async () => ({
    actorId: hostOwner ? 'host:owner' : 'subject',
    canInteract: true,
    canOwnSession,
    state,
    audienceRevision: 3,
    participationRevision: 6,
  });
  const cancelHumanAttachment = vi.fn(async () => ({ ok: true }));
  const release = vi.fn();
  const setAssistantParticipation = vi.fn(async () => ({ state: 'pending-off', revision: 7 }));
  const ref = {
    setAssistantParticipation,
    heartbeatPresenceLease: vi.fn(async () => ({ expiresAt: Date.now() + 30000 })),
    postHumanMessage,
    submitArbitrated,
    shareHumanMessageWithAssistant,
    readRoom,
    stageHumanAttachment: stage,
    cancelHumanAttachment,
    release,
    readPeopleJournalPage: async () => ({
      events: hostOwner
        ? []
        : [
            { eventId: 'peer', body: 'peer note', actorId: 'peer', createdAt: 2, sequence: 2, attachmentIds: [] },
            {
              eventId: 'event',
              body: 'private journal',
              actorId: 'subject',
              createdAt: 1,
              sequence: 1,
              attachmentIds: [],
            },
          ],
    }),
  };
  const targeted = {
    release,
    postHumanMessage: vi.fn(async (_request: Record<string, unknown>) => ({ status: 'admitted' })),
    submitArbitrated: vi.fn(async (_request: Record<string, unknown>) => ({ status: 'admitted' })),
  };
  const consultProfileOnce = vi.fn(async (_request: Record<string, unknown>) => {
    throw new Error('lost response');
  });
  const lookupConsultReceipt = vi.fn(async (_key: unknown) => ({ operationId: 'operation', status: 'running' }));
  const cancelConsult = vi.fn(async () => ({ operationId: 'operation', status: 'cancelled' }));
  const client = {
    connected: true,
    get: vi.fn(async (contract: unknown) =>
      contract === PoSessionConsultContract
        ? { consultProfileOnce, lookupConsultReceipt, cancelConsult, release }
        : contract === PoSessionCollaborationAddressedContract
          ? targeted
          : ref,
    ),
  } as unknown as ProtocolClient;
  const update = vi.fn<Parameters<typeof watchPeople>[4]>();
  const stop = watchPeople(
    { client, localId: 'local' },
    'host',
    'workspace',
    hostOwner ? null : 'org',
    update,
    associated,
  );
  const read = () => update.mock.lastCall?.[0]?.people;
  await vi.waitFor(() => expect(read()).toBeDefined());
  return {
    consultProfileOnce,
    lookupConsultReceipt,
    cancelConsult,
    get: client.get,
    heartbeat: ref.heartbeatPresenceLease,
    targeted,
    postHumanMessage,
    setAssistantParticipation,
    read,
    stop,
    cancelHumanAttachment,
    release,
    submitArbitrated,
    shareHumanMessageWithAssistant,
    room: () => update.mock.lastCall?.[0],
  };
}
it('submits only opaque stage IDs and the canonical server digest while assistant is off', async () => {
  stage.mockResolvedValue({ stagedId: 'opaque', expiresAt: Date.now() + 60000 });
  const { postHumanMessage, read, stop, release } = await fixture();
  try {
    expect(read()?.entries[0]).toMatchObject({ text: 'private journal', author: 'You' });
    expect(read()?.assistantOff).toBe(true);
    await read()?.onAttach?.();
    await read()?.onSend();
    expect(postHumanMessage).toHaveBeenCalledTimes(1);
    const request = postHumanMessage.mock.calls[0]![0];
    expect(request.payloadDigest).toBe(
      sha256(
        JSON.stringify([
          'local',
          request.clientRequestId,
          request.expiresAt,
          3,
          6,
          'people_only',
          'private draft',
          ['opaque'],
          [],
        ]),
      ),
    );
    expect(JSON.stringify(request)).not.toContain('AQID');
    expect(read()?.value).toBe('');
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({ destination: 'people_only', accountKey: { userId: 'subject', orgId: 'org' } }),
      '',
    );
  } finally {
    stop();
  }
  expect(release).toHaveBeenCalledTimes(3);
});
it('cancels staging and keeps the private draft separate when switching or unbinding', async () => {
  stage.mockResolvedValue({ stagedId: 'opaque', expiresAt: Date.now() + 60000 });
  const { read, stop, cancelHumanAttachment, postHumanMessage } = await fixture();
  read()?.onSelect(true);
  await read()?.onAttach?.();
  read()?.onSelect(false);
  expect(cancelHumanAttachment).toHaveBeenCalledWith({ stagedId: 'opaque' });
  expect(read()?.value).toBe('private draft');
  expect(read()?.attachments).toEqual([]);
  stop();
  await read()?.onSend();
  expect(postHumanMessage).not.toHaveBeenCalled();
});

it('binds steer to the operation and shares only the author’s explicit copy, never the journal body', async () => {
  const { stop, read, room, submitArbitrated, shareHumanMessageWithAssistant } = await fixture('on');
  try {
    expect(await room()?.submit('continue', 'operation')).toBe(true);
    const steer = submitArbitrated.mock.calls[0]![0];
    expect(steer.payloadDigest).toBe(
      sha256(
        JSON.stringify([
          'local',
          steer.clientRequestId,
          steer.expiresAt,
          3,
          6,
          'assistant',
          'steer',
          'operation',
          'continue',
          [],
          [],
        ]),
      ),
    );
    expect(await room()?.submit('later')).toBe(true);
    const next = submitArbitrated.mock.calls[1]![0];
    expect(next.payloadDigest).toBe(
      sha256(
        JSON.stringify([
          'local',
          next.clientRequestId,
          next.expiresAt,
          3,
          6,
          'assistant',
          'next_run',
          null,
          'later',
          [],
          [],
        ]),
      ),
    );
    expect(read()?.entries[1]?.share).toBeUndefined();
    expect(await read()?.entries[0]?.share?.()).toBe(true);
    const share = shareHumanMessageWithAssistant.mock.calls[0]![0];
    expect(share.payloadDigest).toBe(
      sha256(
        JSON.stringify([
          'local',
          share.clientRequestId,
          share.expiresAt,
          3,
          6,
          'share',
          'event',
          sha256('private journal'),
        ]),
      ),
    );
    expect(JSON.stringify(share)).not.toContain('private journal');
  } finally {
    stop();
  }
});

it.each([false, true])(
  'reserves You for a personal host without account association (associated=%s)',
  async (associated) => {
    const { room, stop } = await fixture('on', true, associated);
    try {
      expect(room()?.team).toBe(associated);
    } finally {
      stop();
    }
  },
);
it('cancels a late staged result without publishing it after a lost binding', async () => {
  const pending = Promise.withResolvers<{ stagedId: string; expiresAt: number }>();
  stage.mockClear().mockReturnValueOnce(pending.promise);
  const { read, stop, cancelHumanAttachment, postHumanMessage } = await fixture();
  const uploading = read()?.onAttach?.();
  await vi.waitFor(() => expect(stage).toHaveBeenCalledOnce());
  stop();
  pending.resolve({ stagedId: 'late', expiresAt: Date.now() + 60000 });
  await uploading;
  expect(cancelHumanAttachment).toHaveBeenCalledWith({ stagedId: 'late' });
  expect(postHumanMessage).not.toHaveBeenCalled();
});

it('offers room controls only with authority, binds the revision and rejects a detached callback', async () => {
  const peer = await fixture('on');
  expect(peer.read()?.setParticipation).toBeUndefined();
  peer.stop();
  const owner = await fixture('on', false, false, true);
  const change = owner.read()?.setParticipation;
  expect(await change?.('off')).toBe(true);
  expect(owner.setAssistantParticipation).toHaveBeenCalledWith({ state: 'off', expectedRevision: 6 });
  owner.stop();
  expect(await change?.('off')).toBe(false);
  expect(owner.setAssistantParticipation).toHaveBeenCalledTimes(1);
  const pending = await fixture('pending-off', false, false, true);
  expect(pending.read()?.pendingOff).toBe(true);
  expect(pending.read()?.setParticipation).toBeUndefined();
  pending.stop();
});
it('does not offer a people destination for the current actor alone', async () => {
  railSummaries.setState(
    () =>
      new Map([
        [
          'local',
          {
            hostMode: 'team',
            grantActorIds: [],
            activeActorIds: ['subject'],
            presentActorIds: ['subject'],
            attention: [],
          },
        ],
      ]),
  );
  const f = await fixture('on', false, true);
  try {
    expect(f.read()?.hasOtherMember).toBe(false);
  } finally {
    f.stop();
    railSummaries.setState(() => new Map());
  }
});

it('addresses selected recipients separately and never retries an addressed failure as plain text', async () => {
  railSummaries.setState(
    () =>
      new Map([
        [
          'local',
          { hostMode: 'team', grantActorIds: [peer], activeActorIds: [peer], presentActorIds: [peer], attention: [] },
        ],
      ]),
  );
  const { read, room, stop, targeted, postHumanMessage, submitArbitrated } = await fixture('on', true, true);
  try {
    expect(read()?.hasOtherMember).toBe(true);
    const directory = read()?.directory;
    expect(directory).toMatchObject({ members: ['Ari', 'Priya'], outside: ['Leo'], present: ['Priya'], active: 1 });
    directory?.pick?.('Priya', '@Priya', true);
    read()?.onChangeText('@Priya hello');
    await read()?.onSend();
    const request = targeted.postHumanMessage.mock.calls[0]![0];
    expect(request.recipientIds).toEqual([peer]);
    expect(request.payloadDigest).toBe(
      sha256(
        JSON.stringify([
          'local',
          request.clientRequestId,
          request.expiresAt,
          3,
          6,
          'people_only',
          '@Priya hello',
          [],
          [],
          'addressed',
          [peer],
          null,
        ]),
      ),
    );
    expect(postHumanMessage).not.toHaveBeenCalled();
    expect(room()?.targeted('@Priya hello')).toBe(false);
    directory?.pick?.('Priya', '@Priya', false);
    expect(room()?.targeted('@Priyanka hello')).toBe(false);
    targeted.submitArbitrated.mockRejectedValueOnce(new Error('unavailable'));
    expect(await room()?.submit('@Priya hello', 'op')).toBe(false);
    expect(submitArbitrated).not.toHaveBeenCalled();
    const steer = targeted.submitArbitrated.mock.calls[0]![0];
    expect(steer.payloadDigest).toBe(
      sha256(
        JSON.stringify([
          'local',
          steer.clientRequestId,
          steer.expiresAt,
          3,
          6,
          'assistant',
          'steer',
          'op',
          '@Priya hello',
          [],
          [],
          'addressed',
          [peer],
          null,
        ]),
      ),
    );
  } finally {
    stop();
    railSummaries.setState(() => new Map());
  }
});
it('renews a single presence lease only during the focused foreground binding', async () => {
  vi.useFakeTimers();
  try {
    const { heartbeat, stop } = await fixture('on');
    expect(heartbeat).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(15000);
    expect(heartbeat).toHaveBeenCalledTimes(2);
    expect(heartbeat.mock.calls[1]).toEqual(heartbeat.mock.calls[0]);
    stop();
    await vi.advanceTimersByTimeAsync(30000);
    expect(heartbeat).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it.each(['cloud', 'team', 'personal'] as const)(
  'gates profile actions and recovers only a Node consult on %s',
  async (hostMode) => {
    railSummaries.setState(
      () => new Map([['local', { hostMode, activeActorIds: [], presentActorIds: [], attention: [] }]]),
    );
    const f = await fixture('on', hostMode !== 'cloud', true, true);
    try {
      if (hostMode === 'cloud') {
        expect(f.room()?.handoff).toBe('cloud');
        expect(f.room()?.consult).toBeUndefined();
        expect(f.get).not.toHaveBeenCalledWith(PoSessionConsultContract, expect.anything());
        return;
      }
      expect(f.room()?.handoff).toBe('owner');
      const action = f.room()!.consult!;
      await action.ask('reviewer', 'v3', 'What could block this?');
      const request = f.consultProfileOnce.mock.calls[0]![0];
      const { clientRequestId, expiresAt } = request;
      expect(request).toEqual({
        clientRequestId,
        expiresAt,
        audienceRevision: 3,
        participationRevision: 6,
        targetProfileId: 'reviewer',
        targetProfileVersion: 'v3',
        message: 'What could block this?',
        assistantTurnIds: [],
        payloadDigest: sha256(
          JSON.stringify([
            'local',
            clientRequestId,
            expiresAt,
            3,
            6,
            'consult',
            'reviewer',
            'v3',
            'What could block this?',
            [],
          ]),
        ),
      });
      expect(f.lookupConsultReceipt).toHaveBeenCalledWith({ clientRequestId, expiresAt });
      expect(f.room()?.consult?.status).toBe('running');
      await action.ask('other', 'v4', 'retry');
      expect(f.consultProfileOnce).toHaveBeenCalledOnce();
      expect(f.submitArbitrated).not.toHaveBeenCalled();
      await action.cancel();
      expect(f.cancelConsult).toHaveBeenCalledWith({ operationId: 'operation' });
      expect(f.room()?.consult?.status).toBe('cancelled');
      action.reset();
      f.stop();
      await action.ask('other', 'v4', 'stale');
      expect(f.consultProfileOnce).toHaveBeenCalledOnce();
    } finally {
      f.stop();
      railSummaries.setState(() => new Map());
    }
  },
);
