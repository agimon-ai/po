import { definePoContract, type PoRef } from '@agimon-ai/po-contract';
import { Type, type Static } from 'typebox';

import {
  acknowledged,
  closed,
  digest,
  id,
  journal,
  missingReceipt,
  receiptKey,
  submission,
} from './sessionCollaboration';

export const DeliveryIntentSchema = Type.Literal('next_run');
export type DeliveryIntent = Static<typeof DeliveryIntentSchema>;

export const SessionDeliverySubmitRequestSchema = Type.Object({
  clientRequestId: Type.String({ minLength: 1, maxLength: 256 }),
  expiresAt: Type.Number(),
  intent: DeliveryIntentSchema,
  message: Type.String({ minLength: 1 }),
});
export type SessionDeliverySubmitRequest = Static<typeof SessionDeliverySubmitRequestSchema>;

export const SessionDeliverySubmitResponseSchema = Type.Union([
  Type.Object({
    status: Type.Literal('admitted'),
    receiptId: Type.String(),
    admittedAt: Type.Number(),
    expiresAt: Type.Number(),
  }),
  Type.Object({
    status: Type.Literal('expired'),
  }),
  Type.Object({
    status: Type.Literal('conflict'),
    message: Type.String(),
  }),
]);
export type SessionDeliverySubmitResponse = Static<typeof SessionDeliverySubmitResponseSchema>;

export const SessionDeliveryLookupRequestSchema = Type.Object({
  clientRequestId: Type.String({ minLength: 1, maxLength: 256 }),
  expiresAt: Type.Number(),
});
export type SessionDeliveryLookupRequest = Static<typeof SessionDeliveryLookupRequestSchema>;

export const SessionDeliveryLookupResponseSchema = Type.Union([
  Type.Object({
    status: Type.Literal('admitted'),
    receiptId: Type.String(),
    admittedAt: Type.Number(),
    expiresAt: Type.Number(),
  }),
  Type.Object({
    status: Type.Literal('not_seen'),
  }),
  Type.Object({
    status: Type.Literal('expired'),
  }),
]);
export type SessionDeliveryLookupResponse = Static<typeof SessionDeliveryLookupResponseSchema>;

/**
 * Additive receipt-backed delivery sidecar for ordinary next-run prompts.
 * Advertised only on authoritative session-owner routes with durable atomic receipts.
 */
export const PoSessionDeliveryContract = definePoContract('po.session.delivery', {
  version: 1,
  params: { sessionId: Type.String({ minLength: 1 }) },
  state: {},
  methods: {
    submit: {
      args: SessionDeliverySubmitRequestSchema,
      result: SessionDeliverySubmitResponseSchema,
    },
    lookupReceipt: {
      args: SessionDeliveryLookupRequestSchema,
      result: SessionDeliveryLookupResponseSchema,
    },
  },
});

export type SessionDeliveryRef = PoRef<typeof PoSessionDeliveryContract>;

/** Read-only reconciliation for ordinary prompts, independent of next-run delivery. */
export const PoSessionPromptReceiptContract = definePoContract('po.session.promptReceipt', {
  version: 1,
  params: { sessionId: id },
  state: {},
  methods: {
    lookupReceipt: {
      args: closed({ clientRequestId: id }),
      result: Type.Union([
        closed({
          status: Type.Literal('admitted'),
          intent: Type.Literal('ordinary_prompt'),
          clientRequestId: id,
          receiptId: id,
        }),
        closed({ status: Type.Literal('not_seen') }),
      ]),
    },
  },
});
export type SessionPromptReceiptRef = PoRef<typeof PoSessionPromptReceiptContract>;

const receipt = closed({ status: Type.Literal('admitted'), eventId: id, expiresAt: Type.Number() });
const quoteSource = { sourceEventId: id, sourceAuthorId: id, excerptDigest: digest };
const message = {
  ...submission,
  message: Type.String({ minLength: 1 }),
  stagedIds: Type.Array(id, { uniqueItems: true }),
};
const assistantMessage = {
  ...message,
  quotes: Type.Array(closed({ ...quoteSource, sourceJournal: Type.Literal('assistant') })),
};

const addressing = {
  recipientIds: Type.Array(id, { maxItems: 32, uniqueItems: true }),
  replyTo: Type.Optional(id),
};
export const PoSessionCollaborationAddressedContract = definePoContract('po.session.collaboration.addressed', {
  version: 1,
  params: { sessionId: id },
  state: {},
  methods: {
    postHumanMessage: {
      args: closed({
        ...message,
        ...addressing,
        quotes: Type.Array(closed({ ...quoteSource, sourceJournal: journal })),
      }),
      result: receipt,
    },
    submitArbitrated: {
      args: Type.Union([
        closed({ ...assistantMessage, ...addressing, intent: DeliveryIntentSchema }),
        closed({ ...assistantMessage, ...addressing, intent: Type.Literal('steer'), targetOperationId: id }),
      ]),
      result: receipt,
    },
  },
});
export type SessionCollaborationAddressedRef = PoRef<typeof PoSessionCollaborationAddressedContract>;
/** Attributed delivery is negotiated independently of legacy next-run delivery. */
export const PoSessionCollaborationDeliveryContract = definePoContract('po.session.collaboration.delivery', {
  version: 1,
  params: { sessionId: id },
  state: {},
  methods: {
    postHumanMessage: {
      args: closed({ ...message, quotes: Type.Array(closed({ ...quoteSource, sourceJournal: journal })) }),
      result: receipt,
    },
    submitArbitrated: {
      args: Type.Union([
        closed({ ...assistantMessage, intent: DeliveryIntentSchema }),
        closed({ ...assistantMessage, intent: Type.Literal('steer'), targetOperationId: id }),
      ]),
      result: receipt,
    },
    mutateQueued: {
      args: closed({ queueId: id, action: Type.Union([Type.Literal('discard'), Type.Literal('reauthorize')]) }),
      result: acknowledged,
    },
    abortScoped: {
      args: Type.Union([
        closed({ scope: Type.Literal('operation'), targetOperationId: id }),
        closed({ scope: Type.Literal('all') }),
      ]),
      result: acknowledged,
    },
    shareHumanMessageWithAssistant: {
      args: closed({ ...submission, sourceEventId: id, excerptDigest: digest }),
      result: receipt,
    },
    lookupReceipt: { args: closed(receiptKey), result: Type.Union([receipt, missingReceipt]) },
  },
});
export type SessionCollaborationDeliveryRef = PoRef<typeof PoSessionCollaborationDeliveryContract>;
