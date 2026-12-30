import { Type } from 'typebox';

const strict = { additionalProperties: false };
const id = Type.String({ minLength: 1, maxLength: 256 });
const text = Type.String({ minLength: 1, maxLength: 2000 });
const details = { impact: Type.Optional(text), decision: Type.Optional(text) };
const positive = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
export const Link = Type.Union([
  Type.Literal('session'),
  Type.Object({ kind: Type.Literal('task'), taskId: positive }, strict),
  Type.Object(
    {
      kind: Type.Literal('objective'),
      ownerType: Type.Union([Type.Literal('organization'), Type.Literal('workspace'), Type.Literal('position')]),
      ownerId: id,
      objectiveId: id,
      revision: positive,
    },
    strict,
  ),
]);
export const Report = Type.Object(
  {
    requestId: id,
    category: Type.Union([
      Type.Literal('technical'),
      Type.Literal('access'),
      Type.Literal('internalDependency'),
      Type.Literal('information'),
      Type.Literal('externalDependency'),
      Type.Literal('decision'),
    ]),
    action: text,
    ...details,
    links: Type.Optional(Type.Array(Link, { maxItems: 50, uniqueItems: true })),
  },
  strict,
);
const revision = { blockerId: id, expectedRevision: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }) };
export const Revision = Type.Object(revision, strict);
export const Attach = Type.Object({ ...revision, link: Link }, strict);
export const Update = Type.Object(
  { ...revision, changes: Type.Object({ action: Type.Optional(text), ...details }, { ...strict, minProperties: 1 }) },
  strict,
);
const paging = {
  cursor: Type.Optional(Type.String({ minLength: 1, maxLength: 2048 })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
};
export const List = Type.Object(paging, strict);
export const Get = Type.Object({ blockerId: id }, strict);
export const History = Type.Object({ ...paging, blockerId: id }, strict);
