import { Schema } from 'effect';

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
export const WakeScheduleParametersSchema = Schema.Struct({
  inMinutes: Schema.Int.check(
    Schema.isBetween({ minimum: SELF_WAKE_MIN_DELAY_MS / MINUTE_MS, maximum: SELF_WAKE_MAX_DELAY_MS / MINUTE_MS }),
  ).annotate({ description: 'Minutes from now, 5 to 10080 (7 days).' }),
  prompt: Schema.String.check(Schema.isBetweenCodePoints(1, SELF_WAKE_MAX_PROMPT)).annotate({
    description: 'What to do when woken, written to your future self. Private to this session.',
  }),
});
export type WakeScheduleParameters = typeof WakeScheduleParametersSchema.Type;

export const WakeThinkingLevelSchema = Schema.Literals(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const modelName = Schema.String.check(Schema.isBetweenCodePoints(3, 256));
/** A tier or provider/model-id, optionally with a reasoning level. */
const model = modelName.check(Schema.isPattern(/^(?:fast|standard|strong|[^/\s]+(?:\/[^/\s]+)+)$/u));
/** Host-wide evaluator overrides stored under wake.evaluator. */
export const WakeEvaluatorSettingsSchema = Schema.Struct({
  models: Schema.optional(Schema.Array(model).check(Schema.isMinLength(1), Schema.isUnique())),
  enabled: Schema.optional(Schema.Boolean),
  steeringPacketEnabled: Schema.optional(Schema.Boolean),
  model: Schema.optional(modelName),
  thinkingLevel: Schema.optional(WakeThinkingLevelSchema),
  maxTurns: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: EVALUATOR_MIN_MAX_TURNS, maximum: EVALUATOR_MAX_MAX_TURNS })),
  ),
  timeoutMs: Schema.optional(
    Schema.Finite.check(Schema.isBetween({ minimum: EVALUATOR_MIN_TIMEOUT_MS, maximum: EVALUATOR_MAX_TIMEOUT_MS })),
  ),
});
