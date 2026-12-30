import { definePoContract, type PoRef } from '@agimon-ai/po-contract';
import { Type } from 'typebox';

import { closed, id, missingReceipt, receiptKey, submission } from './sessionCollaboration';

const receipt = closed({
  operationId: id,
  status: Type.Union([
    Type.Literal('queued'),
    Type.Literal('running'),
    Type.Literal('completed'),
    Type.Literal('cancelled'),
    Type.Literal('interrupted'),
    Type.Literal('failed'),
  ]),
});

/** Independently optional. Only assistant turns can be selected; no client tool or memory policy. */
export const PoSessionConsultContract = definePoContract('po.session.consult', {
  version: 1,
  params: { sessionId: id },
  state: {},
  methods: {
    consultProfileOnce: {
      args: closed({
        ...submission,
        targetProfileId: id,
        targetProfileVersion: id,
        message: Type.String({ minLength: 1 }),
        assistantTurnIds: Type.Array(id, { maxItems: 20, uniqueItems: true }),
      }),
      result: receipt,
    },
    cancelConsult: { args: closed({ operationId: id }), result: receipt },
    lookupConsultReceipt: { args: closed(receiptKey), result: Type.Union([receipt, missingReceipt]) },
  },
});
export type SessionConsultRef = PoRef<typeof PoSessionConsultContract>;
