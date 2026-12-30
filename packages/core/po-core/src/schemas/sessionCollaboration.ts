import { Type, type TProperties } from 'typebox';

// Closed wire objects: the route supplies identity, grants and access epoch.
export const closed = <P extends TProperties>(properties: P) =>
  Type.Object(properties, { additionalProperties: false });
export const id = Type.String({ minLength: 1, maxLength: 256 });
export const revision = Type.Integer({ minimum: 0 });
export const journal = Type.Union([Type.Literal('assistant'), Type.Literal('people_only')]);
export const digest = Type.String({ pattern: '^[a-fA-F0-9]{64}$' });
export const receiptKey = {
  clientRequestId: Type.String({
    pattern: '^[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-7[a-fA-F0-9]{3}-[89aAbB][a-fA-F0-9]{3}-[a-fA-F0-9]{12}$',
  }),
  expiresAt: Type.Integer({ minimum: 1 }),
};
export const submission = {
  ...receiptKey,
  payloadDigest: digest,
  audienceRevision: revision,
  participationRevision: revision,
};
export const missingReceipt = closed({ status: Type.Union([Type.Literal('not_seen'), Type.Literal('expired')]) });
export const acknowledged = closed({ ok: Type.Literal(true) });
