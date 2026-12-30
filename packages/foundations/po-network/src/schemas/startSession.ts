import { ExecutionPlacementSchema } from '@agimon-ai/po-core/sharedModels';
import { BRIEF_MAX } from '@agimon-ai/po-session';
import { Type } from 'typebox';

/**
 * A host with Goal keeps the brief as the started session's goal, whose objective holds this many characters.
 * The service checks the trimmed brief, so the schema carries no length of its own.
 */

/** Input shared by start_session and the Session code-mode namespace. */
export const StartSessionParamsSchema = Type.Object(
  {
    name: Type.String({ minLength: 1, description: 'The session name the person sees.' }),
    brief: Type.String({
      minLength: 1,
      description: `The first prompt: goal, context, and what done looks like. At most ${BRIEF_MAX} characters: put long detail in a file and name it.`,
    }),
    placement: Type.Optional(ExecutionPlacementSchema),
    attemptId: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 256,
        pattern: '^[A-Za-z0-9._:@-]+$',
        description:
          'Required for host or auto. Reuse this unique ID with identical input to reconcile a pending start.',
      }),
    ),
    workspaceId: Type.Optional(
      Type.String({
        minLength: 1,
        description: 'Home coordinators only: an admitted workspace without its own coordinator.',
      }),
    ),
  },
  { additionalProperties: false },
);
export const DECISION_BOUNDARY_MAX = 2_000;

/** Input shared by set_decision_boundary and sessions.setDecisionBoundary. Target workspace is always host-derived. */
export const SetDecisionBoundaryParamsSchema = Type.Object(
  {
    decisionBoundary: Type.Union([
      Type.String({
        maxLength: DECISION_BOUNDARY_MAX,
        description: `Plain-text description of which decisions belong to your workspace seat (max ${DECISION_BOUNDARY_MAX} chars), or empty/null to clear.`,
      }),
      Type.Null(),
    ]),
    expectedRevision: Type.Optional(
      Type.Integer({
        minimum: 0,
        description: 'Optional current decisionBoundaryRevision for optimistic concurrency.',
      }),
    ),
  },
  { additionalProperties: false },
);
