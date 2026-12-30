import { type Static, Type } from 'typebox';

const Id = Type.String({ minLength: 1, maxLength: 200 });

export const VerifiedApprovalSchema = Type.Object(
  { sessionId: Id, id: Id, revision: Type.Integer({ minimum: 1 }) },
  { additionalProperties: false },
);
export type VerifiedApproval = Static<typeof VerifiedApprovalSchema>;
