import { definePoContract, type PoRef } from '@agimon-ai/po-contract';
import { Type } from 'typebox';

import { acknowledged, closed, id, journal, revision } from './sessionCollaboration';

const limit = Type.Integer({ minimum: 1, maximum: 100 });
const event = closed({
  eventId: id,
  actorId: id,
  sequence: revision,
  body: Type.String(),
  createdAt: Type.Number(),
  attachmentIds: Type.Array(id),
});
const participation = Type.Union([Type.Literal('on'), Type.Literal('off')]);

/** Optional room controls and isolated journal reads. Never part of the assistant transcript. */
export const PoSessionCollaborationContract = definePoContract('po.session.collaboration', {
  version: 1,
  params: { sessionId: id },
  state: {},
  methods: {
    setAssistantParticipation: {
      args: closed({ state: participation, expectedRevision: revision }),
      result: closed({ state: Type.Union([participation, Type.Literal('pending-off')]), revision }),
    },
    readPeopleJournalPage: {
      args: closed({ beforeSequence: Type.Optional(revision), limit }),
      result: closed({ events: Type.Array(event, { maxItems: 100 }) }),
    },
    lookupMessageWindow: {
      args: closed({ journal, eventId: id, limit }),
      result: closed({ journal, eventIds: Type.Array(id, { maxItems: 100 }) }),
    },
    decideApproval: {
      args: closed({
        approvalId: id,
        expectedRevision: revision,
        decision: Type.Union([Type.Literal('approve'), Type.Literal('deny'), Type.Literal('cancel')]),
      }),
      result: acknowledged,
    },
    updateReadWatermark: { args: closed({ journal, sequence: revision }), result: acknowledged },
    ackMention: { args: closed({ mentionId: id }), result: acknowledged },
    heartbeatPresenceLease: { args: closed({ leaseId: id }), result: closed({ expiresAt: Type.Number() }) },
  },
});
export type SessionCollaborationRef = PoRef<typeof PoSessionCollaborationContract>;

// Keep private blobs below the storage row limit after base64 encoding.
const attachment = { fileName: id, mediaType: id, base64: Type.String({ minLength: 4, maxLength: 1398104 }) };
export const PoSessionCollaborationDataContract = definePoContract('po.session.collaboration.data', {
  version: 1,
  params: { sessionId: id },
  state: {},
  methods: {
    readRoom: {
      args: closed({}),
      result: closed({
        state: Type.Union([participation, Type.Literal('pending-off')]),
        participationRevision: revision,
        audienceRevision: revision,
        actorId: Type.String({ minLength: 1 }),
        canInteract: Type.Boolean(),
        canOwnSession: Type.Boolean(),
      }),
    },
    stageHumanAttachment: { args: closed(attachment), result: closed({ stagedId: id, expiresAt: Type.Integer() }) },
    cancelHumanAttachment: { args: closed({ stagedId: id }), result: acknowledged },
    readHumanAttachment: { args: closed({ attachmentId: id }), result: closed(attachment) },
  },
});
export type SessionCollaborationDataRef = PoRef<typeof PoSessionCollaborationDataContract>;

const actorIds = Type.Array(Type.String({ minLength: 1 }));
export const PoSessionCollaborationSummaryContract = definePoContract('po.session.collaboration.summary', {
  version: 1,
  params: { sessionId: id },
  state: {},
  methods: {
    readSummary: {
      args: closed({}),
      result: closed({
        hostMode: Type.Union([Type.Literal('cloud'), Type.Literal('team'), Type.Literal('personal')]),
        activeActorIds: actorIds,
        grantActorIds: Type.Optional(actorIds),
        presentActorIds: actorIds,
        attention: Type.Array(
          closed({
            kind: Type.Union([Type.Literal('mention'), Type.Literal('reply')]),
            mentionId: id,
            messageId: id,
            createdAt: Type.Number(),
          }),
        ),
      }),
    },
  },
});
export type SessionCollaborationSummaryRef = PoRef<typeof PoSessionCollaborationSummaryContract>;
