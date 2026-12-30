import { Type, type Static } from 'typebox';

import {
  EVALUATOR_MAX_MAX_TURNS,
  EVALUATOR_MAX_TIMEOUT_MS,
  EVALUATOR_MIN_MAX_TURNS,
  EVALUATOR_MIN_TIMEOUT_MS,
  SELF_WAKE_MAX_DELAY_MS,
  SELF_WAKE_MAX_PROMPT,
  SELF_WAKE_MIN_DELAY_MS,
} from '../constants/wake';

const MINUTE_MS = 60_000;

/** `wake.schedule` input. */
export const WakeScheduleParametersSchema = Type.Object(
  {
    inMinutes: Type.Integer({
      minimum: SELF_WAKE_MIN_DELAY_MS / MINUTE_MS,
      maximum: SELF_WAKE_MAX_DELAY_MS / MINUTE_MS,
      description: 'Minutes from now, 5 to 10080 (7 days).',
    }),
    prompt: Type.String({
      minLength: 1,
      maxLength: SELF_WAKE_MAX_PROMPT,
      description: 'What to do when woken, written to your future self. Private to this session.',
    }),
  },
  { additionalProperties: false },
);

export type WakeScheduleParameters = Static<typeof WakeScheduleParametersSchema>;

/** Supported reasoning levels for wake planner and evaluator overrides. */
export const WakeThinkingLevelSchema = Type.Union([
  Type.Literal('off'),
  Type.Literal('minimal'),
  Type.Literal('low'),
  Type.Literal('medium'),
  Type.Literal('high'),
  Type.Literal('xhigh'),
  Type.Literal('max'),
]);

/** A tier name (`fast`, `standard`, `strong`) or `provider/model-id`, optionally with `:level`. */
const WakeModelList = Type.Array(
  Type.String({ minLength: 3, maxLength: 256, pattern: '^(?:fast|standard|strong|[^/\\s]+/[^/\\s]+(?:/[^/\\s]+)*)$' }),
  { uniqueItems: true },
);
/** Host-wide wake evaluator overrides, stored under `wake.evaluator` in the host config.yaml (legacy: `po_wake_settings`). */
export const WakeEvaluatorSettingsSchema = Type.Object(
  {
    models: Type.Optional(Type.Array(WakeModelList.items, { uniqueItems: true, minItems: 1 })),
    enabled: Type.Optional(Type.Boolean()),
    steeringPacketEnabled: Type.Optional(Type.Boolean()),
    model: Type.Optional(Type.String({ minLength: 3, maxLength: 256 })),
    thinkingLevel: Type.Optional(WakeThinkingLevelSchema),
    maxTurns: Type.Optional(Type.Integer({ minimum: EVALUATOR_MIN_MAX_TURNS, maximum: EVALUATOR_MAX_MAX_TURNS })),
    timeoutMs: Type.Optional(Type.Number({ minimum: EVALUATOR_MIN_TIMEOUT_MS, maximum: EVALUATOR_MAX_TIMEOUT_MS })),
  },
  { additionalProperties: false },
);
