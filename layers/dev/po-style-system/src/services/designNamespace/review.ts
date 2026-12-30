import { Type } from 'typebox';
import { Value } from 'typebox/value';

const text = Type.String({ minLength: 1, maxLength: 4096 });
const optional = Type.Optional(text);
const strings = Type.Array(text, { maxItems: 128 });
const strict = { additionalProperties: false };
const interactions = Type.Union([
  Type.Literal('off'),
  Type.Literal('safe-auto'),
  Type.Literal('declared-fixture'),
  Type.Object(
    {
      steps: Type.Array(
        Type.Object(
          {
            action: Type.Union(['click', 'toggle', 'press', 'type', 'key', 'hover'].map((v) => Type.Literal(v))),
            selector: optional,
            role: optional,
            accessibleName: optional,
            value: optional,
          },
          strict,
        ),
        { maxItems: 7 },
      ),
    },
    strict,
  ),
]);
const schemas = {
  interactions,
  review: Type.Object(
    {
      artifactId: optional,
      targetPath: optional,
      storyPath: optional,
      storyExport: optional,
      componentName: optional,
      appPath: optional,
      storyName: optional,
      interactions: Type.Optional(interactions),
      darkMode: Type.Optional(Type.Boolean()),
      width: Type.Optional(Type.Integer()),
      height: Type.Optional(Type.Integer()),
      subsystems: Type.Optional(strings),
      force: Type.Optional(Type.Boolean()),
    },
    strict,
  ),
  reviewStatus: Type.Object({ artifactId: optional, reviewId: optional }, { ...strict, minProperties: 1 }),
  reviewPending: Type.Object({ limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })) }, strict),
  reviewDisposition: Type.Object(
    {
      reviewId: text,
      reviewRevision: Type.Integer({ minimum: 1 }),
      findingId: text,
      status: Type.Union(['addressed', 'unresolved', 'blocked'].map((v) => Type.Literal(v))),
      reason: optional,
      replacementArtifactId: optional,
      replacementFrameId: optional,
    },
    strict,
  ),
  requestTargetApproval: Type.Object(
    { artifactId: text, summary: text, impact: text, checkReportPath: optional },
    strict,
  ),
  applyStyleRuleProposal: Type.Object(
    {
      proposalId: text,
      mode: Type.Union([Type.Literal('apply'), Type.Literal('revert')]),
      targetPath: text,
      beforeSha256: Type.String({ pattern: '^[a-f0-9]{64}$' }),
      patch: Type.String(),
      reversalPatch: Type.String(),
      affectedSubsystems: strings,
      supportingFindingIds: strings,
    },
    strict,
  ),
};
export function validateReviewInput(name: keyof typeof schemas, input: unknown) {
  if (!Value.Check(schemas[name], input)) throw new Error('Invalid design.' + name + ' input.');
  return structuredClone(input) as Record<string, unknown>;
}
export const REVIEW_DECLARATIONS = `
 review(input:{artifactId?:string;targetPath?:string;storyPath?:string;storyExport?:string;componentName?:string;appPath?:string;storyName?:string;interactions?:'off'|'safe-auto'|'declared-fixture'|{steps:Record<string,string>[]};darkMode?:boolean;width?:number;height?:number;subsystems?:string[];force?:boolean}):Promise<{status:string;reviewId?:string;reason?:string}>;
 reviewStatus(input:{artifactId?:string;reviewId?:string}):Promise<{status:string;reviewId?:string;artifactId?:string;revision?:number;humanApproval?:'not-granted';findings?:{findingId:string;ruleId:string;frameId?:string;message:string;severity:string;fixHint?:string}[];attempts?:{model:string;turn:number;state:string}[];coverage?:string;incompleteEvidence?:(string|{kind:string;impact:string})[];stale?:boolean;dispositions?:{findingId:string;status:string}[];targetApprovalStatus?:string}>;
 reviewPending(input?:{limit?:number}):Promise<{reviewId:string;artifactId:string;status:string;revision:number}[]|{status:"unavailable"}>;
 reviewDisposition(input:{reviewId:string;reviewRevision:number;findingId:string;status:'addressed'|'unresolved'|'blocked';reason?:string;replacementArtifactId?:string;replacementFrameId?:string}):Promise<{revision?:number;status?:string}>;
 requestTargetApproval(input:{artifactId:string;summary:string;impact:string;checkReportPath?:string}):Promise<{revisionDir:string;impact:string}|{status:"unavailable"}>;
 applyStyleRuleProposal(input:{proposalId:string;mode:'apply'|'revert';targetPath:string;beforeSha256:string;patch:string;reversalPatch:string;affectedSubsystems:string[];supportingFindingIds:string[]}):Promise<{proposalId:string;afterSha256:string}|{status:"unavailable"}>;
`;
