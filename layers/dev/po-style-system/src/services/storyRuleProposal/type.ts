import { Type, type Static } from 'typebox';

const text = Type.String({ minLength: 1, maxLength: 512, pattern: '^[^\\u0000-\\u001f]+$' });
const ids = Type.Array(text, { minItems: 1, maxItems: 128, uniqueItems: true });
const strict = { additionalProperties: false };
export const StyleRule = Type.Object(
  { id: text, rule: text, severity: Type.Optional(Type.Union([Type.Literal('warn'), Type.Literal('error')])) },
  strict,
);
export type StyleRule = Static<typeof StyleRule>;
export const RuleRequest = Type.Object(
  {
    kind: Type.Literal('propose-rule'),
    projectPath: text,
    preset: Type.Optional(Type.String({ pattern: '^[A-Za-z0-9_-]+$' })),
    rule: StyleRule,
    findingIds: ids,
    reviewIds: ids,
    frameIds: ids,
  },
  strict,
);
export const StyleRuleProposal = Type.Object(
  {
    proposalId: text,
    mode: Type.Union([Type.Literal('apply'), Type.Literal('revert')]),
    targetPath: text,
    beforeSha256: Type.String({ pattern: '^[a-f0-9]{64}$' }),
    patch: Type.String({ maxLength: 16384 }),
    reversalPatch: Type.String({ maxLength: 16384 }),
    affectedSubsystems: ids,
    supportingFindingIds: ids,
  },
  strict,
);
export type StyleRuleProposal = Static<typeof StyleRuleProposal>;
