import { type Static, Type } from 'typebox';

import { DEFAULT_EXPIRES_MINUTES, MAX_EXPIRES_MINUTES, MIN_EXPIRES_MINUTES } from '../constants/feedback';
import {
  MAX_QUESTIONS,
  MIN_OPTIONS,
  MAX_OPTIONS,
  MAX_HEADER_LENGTH,
  MAX_LABEL_LENGTH,
} from '../constants/questionnaire';

export const OptionSchema = Type.Object(
  {
    label: Type.String({
      maxLength: MAX_LABEL_LENGTH,
      description: 'MAX 60 CHARACTERS, hard limit. Concise option label shown to the user, ideally 1-5 words.',
    }),
    description: Type.String({
      description: 'Explanation of what the option means and its important trade-offs.',
    }),
    preview: Type.Optional(
      Type.String({ description: 'Optional markdown preview rendered while this option is focused.' }),
    ),
  },
  { additionalProperties: false },
);

export const QuestionSchema = Type.Object(
  {
    question: Type.String({ description: 'The complete, clear question to ask the user.' }),
    header: Type.String({
      maxLength: MAX_HEADER_LENGTH,
      description: 'MAX 16 CHARACTERS, short label used when navigating several questions.',
    }),
    options: Type.Array(OptionSchema, {
      minItems: MIN_OPTIONS,
      maxItems: MAX_OPTIONS,
      description: 'The 2-4 choices offered for this question.',
    }),
    multiSelect: Type.Optional(
      Type.Boolean({ description: 'Allow more than one option to be selected.', default: false }),
    ),
  },
  { additionalProperties: false },
);

export const QuestionParamsSchema = Type.Object(
  {
    questions: Type.Array(QuestionSchema, {
      minItems: 1,
      maxItems: MAX_QUESTIONS,
      description: 'Questions to ask the user (1-4 questions).',
    }),
    // Clamped, not refused, so a slightly wrong number still asks; a non-number is refused by the schema.
    expiresInMinutes: Type.Optional(
      Type.Number({
        description: `Minutes the person has to answer before the question expires (default ${DEFAULT_EXPIRES_MINUTES}, ${MIN_EXPIRES_MINUTES} to ${MAX_EXPIRES_MINUTES}). Only used where questions are kept as cards.`,
      }),
    ),
  },
  { additionalProperties: false },
);

const DecisionText = Type.String({ minLength: 1, maxLength: 300, pattern: '[^ ]' });
/** A request for guidance only. No approval request id, grant or execution token is accepted. */
export const FeedbackEscalationSchema = Type.Object(
  {
    taskId: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
    dispatchKey: DecisionText,
    dormantSeatWorkspaceId: DecisionText,
    action: DecisionText,
    impact: DecisionText,
    evidenceRefs: Type.Array(DecisionText, { minItems: 1, maxItems: 5 }),
    expiresAt: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  },
  { additionalProperties: false },
);
export type FeedbackEscalation = Static<typeof FeedbackEscalationSchema>;
export const FeedbackParamsSchema = Type.Object(
  {
    ...QuestionParamsSchema.properties,
    escalation: Type.Optional(FeedbackEscalationSchema),
  },
  { additionalProperties: false },
);
export type FeedbackParams = Static<typeof FeedbackParamsSchema>;

export type OptionData = Static<typeof OptionSchema>;
export type QuestionData = Static<typeof QuestionSchema>;
export type QuestionParams = Static<typeof QuestionParamsSchema>;

const BLOCKER_TEXT = { maxLength: 300 } as const;

/** Optional decision packet that lets the person decide a blocker from the card without reading the transcript. */
export const FeedbackBlockerSchema = Type.Object(
  {
    action: Type.String({
      minLength: 1,
      ...BLOCKER_TEXT,
      description: 'What is blocked, such as the change you need.',
    }),
    impact: Type.Optional(Type.String(BLOCKER_TEXT)),
    tried: Type.Optional(Type.Array(Type.String(BLOCKER_TEXT), { maxItems: 5 })),
    evidence: Type.Optional(Type.String(BLOCKER_TEXT)),
    decision: Type.String({ minLength: 1, ...BLOCKER_TEXT, description: 'The decision the person must make.' }),
  },
  { additionalProperties: false },
);

export type FeedbackBlocker = Static<typeof FeedbackBlockerSchema>;

/** The objective a blocker holds up. The blocker ends when this objective does. */
export const BlockerObjectiveSchema = Type.Object(
  {
    ownerType: Type.Union([Type.Literal('organization'), Type.Literal('workspace'), Type.Literal('position')]),
    ownerId: Type.String({ minLength: 1, maxLength: 200 }),
    objectiveId: Type.String({ minLength: 1, maxLength: 200 }),
    revision: Type.Integer({ minimum: 1 }),
  },
  { additionalProperties: false },
);
