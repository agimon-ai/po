import { Type, type Static } from 'typebox';

export const CODEMODE_PACKAGE = '@agimon-ai/po-codemode';
export const CodemodePackageConfigSchema = Type.Object(
  {
    llmModel: Type.Optional(Type.String({ pattern: '^[^/\\s]+/\\S+$', maxLength: 256 })),
    deniedImports: Type.Optional(
      Type.Array(
        Type.String({
          pattern: '^node:(?!(?:fs|fs/promises|path)$)[a-z][a-z0-9_]*(?:/[a-z0-9_.-]+)*$',
          maxLength: 128,
        }),
        { maxItems: 200 },
      ),
    ),
  },
  { additionalProperties: false },
);
export type CodemodePackageConfig = Static<typeof CodemodePackageConfigSchema>;
