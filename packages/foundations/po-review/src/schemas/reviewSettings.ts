import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import { Type } from 'typebox';

import type { ReviewSettingsRegistry } from '../services/reviewSettingsRegistry/type';
export const PO_REVIEW_SETTINGS_REGISTRY_CONTRACT = defineServiceContract<ReviewSettingsRegistry>()(
  'po/review-settings-registry',
  {
    scope: 'host',
    description: 'Register review features and their model selection limits for the Reviews settings page.',
  },
);

const text = Type.String({ minLength: 1, maxLength: 512, pattern: '\\S' });
const id = Type.String({ pattern: '^(?!constructor$|prototype$)[a-z0-9][a-z0-9-]{0,63}$' });
const interactionCoverage = Type.Optional(Type.Union([Type.Literal('supported'), Type.Literal('unsupported')]));
const trigger = Type.Union([Type.Literal('artifact'), Type.Literal('on-demand')]);
const providerModel = Type.String({
  maxLength: 256,
  pattern: '^[a-zA-Z0-9][a-zA-Z0-9._-]*[/][a-zA-Z0-9._:+-]+(?:[/][a-zA-Z0-9._:+-]+)*$',
});
const modelTier = Type.Union([Type.Literal('fast'), Type.Literal('standard'), Type.Literal('strong')]);
const model = Type.Union([modelTier, providerModel]);
const revision = Type.String({ pattern: '^[a-f0-9]{64}$' });
export const ReviewSettingsDescriptorSchema = Type.Object(
  {
    id,
    order: Type.Integer(),
    icon: Type.Union([Type.Literal('target'), Type.Literal('code'), Type.Literal('shield'), Type.Literal('image')]),
    fallback: Type.Optional(Type.Boolean()),
    maxFallbackModels: Type.Optional(Type.Integer({ minimum: 1, maximum: 2 })),
    requiresInput: Type.Optional(Type.Literal('image')),
    triggers: Type.Optional(Type.Array(trigger, { uniqueItems: true, minItems: 1, maxItems: 2 })),
    defaultTrigger: Type.Optional(trigger),
    label: text,
    labelKey: Type.Optional(text),
    description: text,
    descriptionKey: Type.Optional(text),
    defaultEnabled: Type.Boolean(),
    selection: Type.Union([Type.Literal('single'), Type.Literal('multiple')]),
    maxModels: Type.Integer({ minimum: 1, maximum: 3 }),
    supportsWorkspace: Type.Boolean(),
    modelsHelpText: Type.Optional(text),
    modelsHelpTextKey: Type.Optional(text),
  },
  { additionalProperties: false },
);
export const ReviewSettingsWriteSchema = Type.Object(
  {
    expectedDraftPolicyRevision: Type.Optional(revision),
    expectedHash: Type.String({ maxLength: 256 }),
    changes: Type.Array(
      Type.Object(
        {
          id,
          enabled: Type.Optional(Type.Union([Type.Boolean(), Type.Null()])),
          models: Type.Optional(Type.Union([Type.Array(model, { maxItems: 3, uniqueItems: true }), Type.Null()])),
          fallbackModels: Type.Optional(
            Type.Union([Type.Array(model, { maxItems: 2, uniqueItems: true }), Type.Null()]),
          ),
          trigger: Type.Optional(Type.Union([trigger, Type.Null()])),
        },
        { additionalProperties: false, minProperties: 2 },
      ),
      { minItems: 1, maxItems: 128 },
    ),
  },
  { additionalProperties: false },
);

export const ReviewSettingsPreviewRequestSchema = Type.Object(
  {
    enabled: Type.Boolean(),
    trigger,
    models: Type.Array(model, { maxItems: 1, uniqueItems: true }),
    fallbackModels: Type.Array(model, { maxItems: 2, uniqueItems: true }),
  },
  { additionalProperties: false },
);
export const ReviewSettingsPreviewSchema = Type.Object(
  {
    interactionCoverage,
    normalizedDraft: ReviewSettingsPreviewRequestSchema,
    resolvedDestinations: Type.Array(model, { maxItems: 3, uniqueItems: true }),
    draftPolicyRevision: revision,
  },
  { additionalProperties: false },
);
const origin = Type.Union([Type.Literal('host'), Type.Literal('workspace'), Type.Literal('default')]);
const effective = Type.Object({
  enabled: Type.Boolean(),
  models: Type.Array(model),
  trigger: Type.Optional(trigger),
  fallbackModels: Type.Optional(Type.Array(model)),
  origins: Type.Object({
    trigger: Type.Optional(origin),
    fallbackModels: Type.Optional(origin),
    enabled: origin,
    models: origin,
  }),
});
export const ReviewSettingsStateSchema = Type.Object({
  scope: Type.Union([Type.Literal('host'), Type.Literal('workspace')]),
  writable: Type.Boolean(),
  hash: Type.String(),
  registryRevision: Type.Integer(),
  features: Type.Array(
    Type.Object({
      interactionCoverage,
      resolvedDestinations: Type.Optional(Type.Array(model, { maxItems: 3 })),
      consentStatus: Type.Optional(
        Type.Union([Type.Literal('disabled'), Type.Literal('confirmed'), Type.Literal('needs-confirmation')]),
      ),
      descriptor: ReviewSettingsDescriptorSchema,
      local: Type.Object({
        trigger: Type.Optional(trigger),
        fallbackModels: Type.Optional(Type.Array(model)),
        enabled: Type.Optional(Type.Boolean()),
        models: Type.Optional(Type.Array(model)),
      }),
      effective,
      inherited: effective,
    }),
  ),
});
