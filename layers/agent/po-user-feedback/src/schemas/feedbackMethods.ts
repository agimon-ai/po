import { definePoPluginMethod } from '@agimon-ai/po-core/pluginProtocol';
import { Type } from 'typebox';

import { FEEDBACK_SNAPSHOT_PAGE, MAX_WIRE_TEXT_LENGTH } from '../constants/feedback';
import { MAX_OPTIONS, MAX_QUESTIONS } from '../constants/questionnaire';
import { feedbackMethodService } from '../types/feedbackActivity';
import { FeedbackEscalationSchema, QuestionSchema } from './questionnaire';

const Address = { service: feedbackMethodService, scope: 'session', direction: 'client-to-server' } as const;
const HostAddress = { ...Address, scope: 'host' } as const;
const Id = Type.String({ minLength: 1, maxLength: 200 });
const Revision = Type.Integer({ minimum: 1 });

export const FeedbackWithdrawParametersSchema = Type.Object({ id: Id }, { additionalProperties: false });
const Text = Type.String({ maxLength: MAX_WIRE_TEXT_LENGTH });

/**
 * The card's answers, shaped like `QuestionAnswer`. The server rebuilds each one against the stored questions
 * (`readAnswerEnvelope`), so `question` and `preview` are accepted but never trusted.
 */
export const FeedbackAnswersSchema = Type.Array(
  Type.Object(
    {
      questionIndex: Type.Integer({ minimum: 0, maximum: MAX_QUESTIONS - 1 }),
      kind: Type.Union([Type.Literal('option'), Type.Literal('custom'), Type.Literal('multi')]),
      answer: Type.Optional(Type.Union([Text, Type.Null()])),
      selected: Type.Optional(Type.Array(Text, { maxItems: MAX_OPTIONS })),
      notes: Type.Optional(Text),
      question: Type.Optional(Text),
      preview: Type.Optional(Text),
    },
    { additionalProperties: false },
  ),
  { minItems: 1, maxItems: MAX_QUESTIONS },
);

const Reply = Type.Union([
  Type.Object({ ok: Type.Literal(true) }),
  Type.Object({ ok: Type.Literal(false), message: Type.String() }),
]);

const Card = Type.Object({
  id: Id,
  revision: Revision,
  toolCallId: Type.Optional(Id),
  origin: Type.Optional(Type.Union([Type.Literal('idle'), Type.Literal('unanchored'), Type.Literal('tool-candidate')])),
  escalation: Type.Optional(FeedbackEscalationSchema),
  questions: Type.Array(QuestionSchema, { minItems: 1, maxItems: MAX_QUESTIONS }),
  createdAt: Type.Integer({ minimum: 0 }),
  expiresAt: Type.Integer({ minimum: 0 }),
  lasting: Type.Optional(Type.Literal(true)),
  sessionId: Type.Optional(Id),
  sessionName: Type.Optional(Type.String({ maxLength: 200 })),
  workspaceName: Type.Optional(Type.String({ maxLength: 200 })),
});

/** Home reads bounded pages of every session's pending questions without mounting or waking any session. */
export const feedbackSnapshotMethod = definePoPluginMethod({
  ...HostAddress,
  method: 'snapshot',
  input: Type.Union([
    Type.Object({ offset: Type.Integer({ minimum: 0 }) }, { additionalProperties: false }),
    Type.Object(
      { sessionId: Id, id: Id, expectedRevision: Type.Integer({ minimum: 1 }) },
      { additionalProperties: false },
    ),
  ]),
  output: Type.Object({
    cards: Type.Array(Card, { maxItems: FEEDBACK_SNAPSHOT_PAGE }),
    nextOffset: Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]),
  }),
});

export const feedbackGlobalAnswerMethod = definePoPluginMethod({
  ...HostAddress,
  method: 'answer',
  input: Type.Object(
    { sessionId: Id, id: Id, revision: Revision, answers: FeedbackAnswersSchema },
    { additionalProperties: false },
  ),
  output: Reply,
});

export const feedbackGlobalDeclineMethod = definePoPluginMethod({
  ...HostAddress,
  method: 'decline',
  input: Type.Object({ sessionId: Id, id: Id, revision: Revision }, { additionalProperties: false }),
  output: Reply,
});

/** The person's answer to one of this session's pending questions, naming the revision the card showed. */
export const feedbackAnswerMethod = definePoPluginMethod({
  ...Address,
  method: 'answer',
  input: Type.Object({ id: Id, revision: Revision, answers: FeedbackAnswersSchema }, { additionalProperties: false }),
  output: Reply,
});

export const feedbackDeclineMethod = definePoPluginMethod({
  ...Address,
  method: 'decline',
  input: Type.Object({ id: Id, revision: Revision }, { additionalProperties: false }),
  output: Reply,
});

export const feedbackGlobalDismissMethod = definePoPluginMethod({
  ...HostAddress,
  method: 'dismiss',
  input: feedbackGlobalDeclineMethod.input,
  output: Reply,
});

export const feedbackDismissMethod = definePoPluginMethod({
  ...Address,
  method: 'dismiss',
  input: feedbackDeclineMethod.input,
  output: Reply,
});
