import { contractFingerprint } from '@agimon-ai/po-contract';
import { Value } from 'typebox/value';
import { expect, it } from 'vitest';

import {
  PoSessionCollaborationContract,
  PoSessionCollaborationDeliveryContract,
  PoSessionConsultContract,
  PoSessionContract,
  PoSessionDeliveryContract,
} from '../../../src/exports/sessionProtocol';

const room = PoSessionCollaborationContract.spec.methods;
const delivery = PoSessionCollaborationDeliveryContract.spec.methods;
const consult = PoSessionConsultContract.spec.methods;
const key = { clientRequestId: '018f1160-0060-7000-8000-000000000001', expiresAt: 1000 };
const submission = { ...key, payloadDigest: 'a'.repeat(64), participationRevision: 1, audienceRevision: 2 };
const message = { ...submission, message: 'Hello', stagedIds: [], quotes: [] };

it('keeps legacy fingerprints and negotiates independent sidecars', () => {
  expect(contractFingerprint(PoSessionContract)).toBe('400711f56bfc01ca');
  expect(
    Object.fromEntries(
      [
        PoSessionDeliveryContract,
        PoSessionCollaborationContract,
        PoSessionCollaborationDeliveryContract,
        PoSessionConsultContract,
      ].map((contract) => [contract.name, contractFingerprint(contract)]),
    ),
  ).toMatchInlineSnapshot(`
    {
      "po.session.collaboration": "82340b3036960d8d",
      "po.session.collaboration.delivery": "2bcb98b85981fd37",
      "po.session.consult": "85926d7a7ffd5b75",
      "po.session.delivery": "7fb97a40aa5e85b9",
    }
  `);
});

it('refuses client identity, destination changes, and implicit steering', () => {
  expect(Value.Check(delivery.postHumanMessage.args, message)).toBe(true);
  for (const extra of [
    { actorId: 'other' },
    { destination: 'assistant' },
    { accessEpoch: 2 },
    { clientRequestId: 'invalid' },
    { payloadDigest: 'bad' },
  ]) {
    expect(Value.Check(delivery.postHumanMessage.args, { ...message, ...extra })).toBe(false);
  }
  const steer = { ...message, intent: 'steer' };
  expect(Value.Check(delivery.submitArbitrated.args, steer)).toBe(false);
  expect(Value.Check(delivery.submitArbitrated.args, { ...steer, targetOperationId: 'op' })).toBe(true);
  const quotes = [
    { sourceJournal: 'people_only', sourceEventId: 'e', sourceAuthorId: 'a', excerptDigest: 'f'.repeat(64) },
  ];
  expect(Value.Check(delivery.postHumanMessage.args, { ...message, quotes })).toBe(true);
  expect(Value.Check(delivery.submitArbitrated.args, { ...message, intent: 'next_run', quotes })).toBe(false);
});

it('keeps room controls scoped and revision checked', () => {
  expect(Value.Check(room.setAssistantParticipation.args, { state: 'off', expectedRevision: 1 })).toBe(true);
  expect(Value.Check(room.setAssistantParticipation.args, { state: 'pending-off', expectedRevision: 1 })).toBe(false);
  expect(Value.Check(room.decideApproval.args, { approvalId: 'a', decision: 'approve' })).toBe(false);
  expect(Value.Check(room.readPeopleJournalPage.args, { limit: 101 })).toBe(false);
  expect(Value.Check(delivery.abortScoped.args, { scope: 'operation' })).toBe(false);
  expect(Value.Check(delivery.mutateQueued.args, { action: 'discard' })).toBe(false);
});

it('pins consult targets, bounds assistant context and isolates receipt lookups', () => {
  const request = { ...submission, message: 'question', targetProfileId: 'p', assistantTurnIds: [] };
  expect(Value.Check(consult.consultProfileOnce.args, request)).toBe(false);
  const pinned = { ...request, targetProfileVersion: 'v1' };
  expect(Value.Check(consult.consultProfileOnce.args, pinned)).toBe(true);
  expect(
    Value.Check(consult.consultProfileOnce.args, {
      ...pinned,
      assistantTurnIds: Array.from({ length: 21 }, (_, i) => String(i)),
    }),
  ).toBe(false);
  expect(Value.Check(consult.consultProfileOnce.args, { ...pinned, peopleEventIds: ['e'] })).toBe(false);
  for (const method of [delivery.lookupReceipt, consult.lookupConsultReceipt]) {
    expect(Value.Check(method.args, key)).toBe(true);
    expect(Value.Check(method.args, { ...key, actorId: 'other' })).toBe(false);
    expect(Value.Check(method.result, { status: 'not_seen' })).toBe(true);
  }
});
