import { defineServiceContract, defineServerEvent, defineServerQuery } from '@agimon-ai/po-core/serverPlugin';
import { type Static, Type } from 'typebox';

export const InlineAgentSchema = Type.Object(
  {
    systemPrompt: Type.String({ minLength: 1 }),
    tools: Type.Optional(
      Type.Array(Type.String({ minLength: 1 }), {
        minItems: 1,
        description: 'Tool names to limit this agent to. Omit for the same tools as a named agent.',
      }),
    ),
  },
  { additionalProperties: false },
);
export type InlineAgent = Static<typeof InlineAgentSchema>;

/** Shared contract for an optional delegated-run provider. */
export const PO_DELEGATION_SERVICE = 'po/delegation';
/** Live lifecycle of a session-owned, awaited inline Team run. */
export const PO_TEAM_INLINE_RUN_EVENT = defineServerEvent<TeamInlineRunEvent>('po/team/inline-run');
export const TeamInlineRunEventSchema = Type.Object(
  {
    sessionId: Type.String({ minLength: 1 }),
    runId: Type.String({ minLength: 1 }),
    status: Type.Union([
      Type.Literal('running'),
      Type.Literal('completed'),
      Type.Literal('failed'),
      Type.Literal('stopped'),
    ]),
    /** What the run was asked, hashed, on `running`: a rerun of the same workflow step continues it only when equal. */
    promptHash: Type.Optional(Type.String({ minLength: 1 })),
  },
  { additionalProperties: false },
);
export type TeamInlineRunEvent = Static<typeof TeamInlineRunEventSchema>;
/**
 * Asked by bail, synchronously and in the team.run caller's async context, before an awaited inline run starts: the
 * run an earlier execution of the calling workflow step started for the same prompt hash, which continues instead of
 * a fresh run. Listeners of other sessions, and callers outside a workflow step, answer undefined.
 */
export const PO_TEAM_INLINE_RESUME_QUERY = defineServerQuery<{ sessionId: string; promptHash: string }, string>(
  'po/team/inline-resume',
);

export const PO_DELEGATION_REQUESTED_EVENT = defineServerEvent<DelegationRequest>('po/delegation/requested');
export const PO_DELEGATION_ACCEPTED_EVENT = defineServerEvent<DelegationAccepted>('po/delegation/accepted');
export const PO_DELEGATION_STARTED_EVENT = defineServerEvent<DelegationStarted>('po/delegation/started');
export const PO_DELEGATION_UPDATED_EVENT = defineServerEvent<DelegationUpdate>('po/delegation/updated');
export const PO_DELEGATION_FINISHED_EVENT = defineServerEvent<DelegationResult>('po/delegation/finished');
export const PO_DELEGATION_CANCELLED_EVENT = defineServerEvent<DelegationCancel>('po/delegation/cancelled');

export const DelegationRequestSchema = Type.Object(
  {
    requestId: Type.String({ minLength: 1 }),
    taskId: Type.Union([Type.String(), Type.Number()]),
    agent: Type.String({ minLength: 1 }),
    inlineAgent: Type.Optional(InlineAgentSchema),
    prompt: Type.String({ minLength: 1 }),
    cwd: Type.String({ minLength: 1 }),
    model: Type.Optional(Type.String({ minLength: 1 })),
    strictModel: Type.Optional(Type.Boolean()),
    context: Type.Optional(Type.Union([Type.Literal('fresh'), Type.Literal('fork')])),
    timeoutMs: Type.Optional(Type.Integer({ minimum: 1 })),
    artifacts: Type.Optional(Type.Boolean()),
    runMode: Type.Optional(Type.Union([Type.Literal('foreground'), Type.Literal('detached')])),
    teamTask: Type.Optional(
      Type.Object(
        { id: Type.String({ minLength: 1 }), subject: Type.String({ minLength: 1 }) },
        { additionalProperties: false },
      ),
    ),
    /** The requester consumes the result itself; the run is never announced to the main agent. */
    internal: Type.Optional(Type.Boolean()),
    purpose: Type.Optional(Type.Literal('background-review')),
  },
  { additionalProperties: false },
);
export type DelegationRequest = Static<typeof DelegationRequestSchema>;

export const DelegationAcceptedSchema = Type.Object(
  { requestId: Type.String({ minLength: 1 }) },
  { additionalProperties: false },
);
export type DelegationAccepted = Static<typeof DelegationAcceptedSchema>;

export const DelegationStartedSchema = Type.Object(
  {
    requestId: Type.String({ minLength: 1 }),
    runId: Type.String({ minLength: 1 }),
    identity: Type.Optional(Type.String({ minLength: 1 })),
  },
  { additionalProperties: false },
);
export type DelegationStarted = Static<typeof DelegationStartedSchema>;

export const DelegationUpdateSchema = Type.Object(
  {
    requestId: Type.String({ minLength: 1 }),
    runId: Type.String({ minLength: 1 }),
    status: Type.Optional(Type.String({ minLength: 1 })),
    currentTool: Type.Optional(Type.String({ minLength: 1 })),
    toolCount: Type.Optional(Type.Integer({ minimum: 0 })),
    durationMs: Type.Optional(Type.Integer({ minimum: 0 })),
    tokens: Type.Optional(Type.Integer({ minimum: 0 })),
  },
  { additionalProperties: false },
);
export type DelegationUpdate = Static<typeof DelegationUpdateSchema>;

export const DelegationStatusSchema = Type.Union([
  Type.Literal('completed'),
  Type.Literal('failed'),
  Type.Literal('timed_out'),
  Type.Literal('cancelled'),
  Type.Literal('interrupted'),
  Type.Literal('turn_budget_exhausted'),
  Type.Literal('tool_budget_exhausted'),
  Type.Literal('acceptance_failed'),
  Type.Literal('invalid_request'),
  Type.Literal('unavailable_context'),
]);
export type DelegationStatus = Static<typeof DelegationStatusSchema>;

export const DelegationResultSchema = Type.Object(
  {
    requestId: Type.String({ minLength: 1 }),
    runId: Type.String({ minLength: 1 }),
    status: DelegationStatusSchema,
    model: Type.Optional(Type.String({ minLength: 1 })),
    output: Type.Optional(Type.String()),
    error: Type.Optional(Type.String()),
    outputPath: Type.Optional(Type.String({ minLength: 1 })),
    sessionFile: Type.Optional(Type.String({ minLength: 1 })),
    durationMs: Type.Optional(Type.Integer({ minimum: 0 })),
    toolCount: Type.Optional(Type.Integer({ minimum: 0 })),
    tokens: Type.Optional(Type.Integer({ minimum: 0 })),
    /** The executor already woke the main agent with this result, so the requester need not wake it again. */
    announced: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);
export type DelegationResult = Static<typeof DelegationResultSchema>;

export const DelegationCancelSchema = Type.Object(
  { requestId: Type.String({ minLength: 1 }), reason: Type.Optional(Type.String({ minLength: 1 })) },
  { additionalProperties: false },
);
export type DelegationCancel = Static<typeof DelegationCancelSchema>;

export interface PoDelegationService {
  readonly sessionId: string;
  readonly generation: string;
  request(request: DelegationRequest): Promise<void>;
  /** Acceptance starts cancellation; only a terminal result confirms the outcome. */
  cancel(
    request: DelegationCancel,
  ): void | { status: 'accepted' | 'unknown' } | { status: 'settled'; result: DelegationResult };
  lookup?(requestId: string): DelegationResult | undefined;
}

export const PO_DELEGATION_CONTRACT = defineServiceContract<PoDelegationService>()(PO_DELEGATION_SERVICE, {
  scope: 'session',
  description: 'Request and cancel delegated runs handed to another agent from this session.',
});
