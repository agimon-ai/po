import { Type, type Static } from 'typebox';

export const ScaffoldWorkflowPresetSchema = Type.Union([
  Type.Literal('dag'),
  Type.Literal('child-review'),
  Type.Literal('dynamic-fanout'),
]);
export type ScaffoldWorkflowPreset = Static<typeof ScaffoldWorkflowPresetSchema>;

export const ScaffoldWorkflowSchema = Type.Object(
  {
    path: Type.String({ minLength: 1 }),
    force: Type.Optional(Type.Boolean()),
    preset: Type.Optional(ScaffoldWorkflowPresetSchema),
    /** A stored set beside the repository, such as `org` or `personal`; `path` is then a plain file name. */
    source: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  },
  { additionalProperties: false },
);
