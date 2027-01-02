import { RecordFromPattern, StringKey, Type, type Static, type TSchema } from 'typebox';

import type { PoHttpContract } from './apiContracts';
import { PO_WIRE_HOST_SCOPE } from './pluginProtocol';

export const Text = Type.String();
export const Optional = Type.Optional;
export const Strings = Type.Array(Text);
export const Flag = Type.Boolean();
export const NumberValue = Type.Number();
export const ApiErrorSchema = Type.Object({ error: Text, hash: Optional(Text) });
export const ApiOkSchema = Type.Object({ ok: Type.Literal(true) });
export const Json = Type.Unknown({
  description: 'Value whose schema is supplied by the selected runtime contribution.',
});

export const SessionRoleBodySchema = Type.Object(
  {
    coordinator: Type.Boolean(),
    assistant: Optional(Type.Boolean()),
    expectedCoordinatorSessionIds: Optional(Type.Array(Type.String({ minLength: 1 }), { uniqueItems: true })),
  },
  { additionalProperties: false },
);

export const SessionRecoveryKindSchema = Type.Union([
  Type.Literal('profile'),
  Type.Literal('preset'),
  Type.Literal('domain'),
  Type.Literal('mode'),
  Type.Literal('model'),
]);

export const SessionRecoveryChangeSchema = Type.Object(
  {
    kind: SessionRecoveryKindSchema,
    missing: Type.String({ minLength: 1, pattern: '\\S' }),
    replacement: Type.Union([Type.String({ minLength: 1, pattern: '\\S' }), Type.Null()]),
  },
  { additionalProperties: false },
);

export const SessionRecoveryApplySchema = Type.Object(
  {
    action: Type.Literal('apply'),
    changes: Type.Array(SessionRecoveryChangeSchema, { minItems: 1 }),
  },
  { additionalProperties: false },
);

export const SessionRecoveryRequestSchema = Type.Union([
  Type.Object({ action: Type.Literal('check') }, { additionalProperties: false }),
  SessionRecoveryApplySchema,
]);

export const SessionRecoveryBlockerSchema = Type.Object(
  {
    kind: SessionRecoveryKindSchema,
    missing: Text,
    choices: Strings,
    allowNone: Flag,
  },
  { additionalProperties: false },
);

export const SessionRecoveryCheckResponseSchema = Type.Object(
  {
    blockers: Type.Array(SessionRecoveryBlockerSchema),
  },
  { additionalProperties: false },
);

/** Common JSON response construction; status and payload remain explicit at the declaration. */
export function jsonApiResponses(schema: object | boolean, status = 200): PoHttpContract['responses'] {
  return {
    [status]: { description: 'Successful response', contentType: 'application/json', schema },
    '400': { description: 'Invalid request', schema: ApiErrorSchema },
    '401': { description: 'Authentication required', schema: ApiErrorSchema },
    '403': { description: 'Request is not authorized', schema: ApiErrorSchema },
    '404': { description: 'Resource or capability unavailable', schema: ApiErrorSchema },
    '409': { description: 'Conflicting state', schema: ApiErrorSchema },
    '422': { description: 'Invalid operation', schema: ApiErrorSchema },
    '500': { description: 'Host operation failed', schema: ApiErrorSchema },
    '502': { description: 'Provider failed', schema: ApiErrorSchema },
    '503': { description: 'Service unavailable', schema: ApiErrorSchema },
  };
}
const LocaleCatalogs = Optional(RecordFromPattern(StringKey, RecordFromPattern(StringKey, Text)));
export const WebCompositionSchema = Type.Object({
  id: Text,
  scope: Type.Union([Type.Literal(PO_WIRE_HOST_SCOPE), Type.Literal('workspace'), Type.Literal('session')]),
  revision: NumberValue,
  manifestUrl: Text,
  rawAssetBaseUrl: Text,
  verifiedAssetBaseUrl: Text,
  localeCatalogs: LocaleCatalogs,
  pluginEntries: Type.Array(Type.Tuple([Text, Text])),
  assetPaths: Strings,
  stylePaths: Strings,
  channels: Strings,
});
export const NativeCompositionSchema = Type.Object({
  id: Text,
  scope: Type.Union([Type.Literal(PO_WIRE_HOST_SCOPE), Type.Literal('workspace'), Type.Literal('session')]),
  revision: NumberValue,
  manifestUrl: Text,
  rawAssetBaseUrl: Text,
  localeCatalogs: LocaleCatalogs,
  pluginEntries: Type.Array(Type.Tuple([Text, Text])),
  uiEntry: Optional(Text),
  channels: Strings,
  plugins: Strings,
});
/** A configured template id and the mount whose compositions offer it. */
export const TemplateDecisionSchema = Type.Object({
  id: Optional(Text),
  mount: Type.Union([
    Type.Object({ scope: Type.Literal(PO_WIRE_HOST_SCOPE) }),
    Type.Object({ scope: Type.Literal('workspace'), workspaceId: Text }),
  ]),
});
export const SessionSummarySchema = Type.Object({
  id: Text,
  workspaceId: Optional(Text),
  webComposition: Optional(WebCompositionSchema),
  nativeComposition: Optional(NativeCompositionSchema),
  name: Text,
  cwd: Text,
  createdAt: Text,
  updatedAt: Text,
  phase: Type.Union([Type.Literal('idle'), Type.Literal('turn'), Type.Literal('compaction'), Type.Literal('retry')]),
  phaseSince: Text,
  attach: Type.Literal('attached'),
  pendingMessageCount: NumberValue,
  everPrompted: Flag,
  awaitingInput: Flag,
  lastSettledAt: Optional(Text),
  git: Optional(Type.Object({ branch: Text, dirty: Flag })),
  profile: Optional(Type.Object({ name: Text, displayName: Optional(Text), iconVersion: Optional(Text) })),
  parentSessionId: Optional(Text),
  sessionProvenance: Optional(Text),
  /** The run and job a workflow step session works on. Absent on older hosts and other sessions. */
  workflowStep: Optional(
    Type.Object({ runId: Text, workflow: Text, job: Text, step: Text, parentJob: Optional(Text) }),
  ),
  interaction: Optional(Type.Union([Type.Literal('interactive'), Type.Literal('unattended')])),
  /** Who an assistant is: its persona name and the org chart position it fills. Absent on older hosts. */
  identity: Optional(
    Type.Object({
      personaName: Optional(Text),
      position: Optional(Type.Object({ id: Text, title: Text })),
    }),
  ),
  /** The line the session's extension published about background work it runs. */
  activity: Optional(Type.Object({ label: Text, attention: Optional(Flag), since: Optional(Text) })),
  /** Independent Voice presence for the owning session; never alters running/phase/activity priority. */
  voicePresence: Optional(
    Type.Object({
      mode: Type.Union([Type.Literal('live'), Type.Literal('daily')]),
      state: Type.Union([Type.Literal('connecting'), Type.Literal('active'), Type.Literal('muted')]),
    }),
  ),
  /** Tool calls waiting for the person's approval. */
  pendingApprovalCount: Optional(Type.Integer({ minimum: 1 })),
  /** Per-source asks waiting for the person (for example review escalations). */
  pendingAsks: Optional(RecordFromPattern(StringKey, Type.Integer({ minimum: 1 }))),
  /** Unfinished workflow runs of this session. Absent on older hosts and when there are none. */
  workflows: Optional(
    Type.Array(
      Type.Object({
        runId: Text,
        name: Text,
        state: Type.Union((['running', 'paused', 'waiting'] as const).map((state) => Type.Literal(state))),
        job: Optional(Text),
      }),
    ),
  ),
  pendingSetups: Optional(
    Type.Array(
      Type.Object({
        id: Text,
        name: Text,
        createdAt: Text,
        cwd: Optional(Text),
        setupKind: Optional(Type.Union([Type.Literal('managed-worktree'), Type.Literal('existing-directory')])),
        status: Optional(
          Type.Union([Type.Literal('provisioning'), Type.Literal('failed'), Type.Literal('interrupted')]),
        ),
        errorCode: Optional(
          Type.Union([Type.Literal('SESSION_WORKTREE_PROVISION_FAILED'), Type.Literal('SESSION_UNAVAILABLE')]),
        ),
      }),
    ),
  ),
  groups: Optional(Strings),
  /** Host-owned bot marker and its revision; absent for an ordinary session. */
  bot: Optional(
    Type.Object({
      wakePeriodMs: Optional(Type.Number()),
      wakeMinPeriodMs: Optional(Type.Number()),
      wakeMaxPeriodMs: Optional(Type.Number()),
    }),
  ),
  botRevision: Optional(Type.Integer({ minimum: 0 })),
  /** Authoritative session-owned work; null is unknown, absent is an older host. */
  backgroundWorkActive: Optional(Type.Union([Flag, Type.Null()])),
  backgroundJobs: Optional(Type.Array(Type.Object({ name: Text, since: NumberValue }))),
  /** Present and true for a recorded session the server has not reopened yet. */
  dormant: Optional(Flag),
});
export const WorkspaceSchema = Type.Object({
  kind: Optional(Type.Literal('session')),
  instructions: Optional(Text),
  id: Text,
  root: Text,
  name: Optional(Text),
  available: Optional(Flag),
  sandbox: Optional(Text),
  /**
   * The sandbox's state, live: `starting` while it starts or sessions move in, `running` once the host is linked,
   * `stopping` while it is switched off, `failed` when a start or a switch failed, `unavailable` when its provider
   * cannot run it. On a workspace without `sandbox`, `unavailable` means the sandbox provider cannot run it now, so
   * it cannot be switched on; absent means nothing stands in the way.
   */
  sandboxState: Optional(
    Type.Union([
      Type.Literal('starting'),
      Type.Literal('running'),
      Type.Literal('stopping'),
      Type.Literal('unavailable'),
      Type.Literal('failed'),
    ]),
  ),
  /** A plain sentence for `failed` or `unavailable`, such as 'Docker is not running.'. */
  sandboxReason: Optional(Text),
});
const CoordinatorSeat = Type.Union([
  Type.Object({ status: Type.Union([Type.Literal('live'), Type.Literal('dormant')]), sessionId: Text, name: Text }),
  Type.Object({ status: Type.Union([Type.Literal('unassigned'), Type.Literal('not-visible')]) }),
]);
const ReportingOutcome = Type.Object({
  workspaceId: Text,
  status: Type.Union([Type.Literal('active'), Type.Literal('suspended'), Type.Literal('implicit-home')]),
  coordinatorWorkspaceId: Optional(Text),
});
const WorkspaceCoordinationReviewSchema = Type.Object({
  coordinatorWorkspaceId: Text,
  root: Text,
  declaration: Optional(Type.Object({ coordinator: Text, members: Strings })),
  pinnedMemberIds: Strings,
  proposedMemberIds: Strings,
  unresolvedError: Optional(Text),
  unavailableWorkspaceIds: Strings,
  approvePreview: Type.Array(ReportingOutcome),
  clearPreview: Type.Array(ReportingOutcome),
  permittedActions: Type.Object({ approve: Flag, clear: Flag }),
  reviewToken: Text,
});
export const WorkspaceDecisionBoundaryAuthorSchema = Type.Union([
  Type.Object({ kind: Type.Literal('owner') }),
  Type.Object({ kind: Type.Literal('member'), sessionId: Optional(Text) }),
]);
export type WorkspaceDecisionBoundaryAuthorApi = Static<typeof WorkspaceDecisionBoundaryAuthorSchema>;

export const WorkspaceDelegationAuthorityStatusSchema = Type.Union([
  Type.Literal('none'),
  Type.Literal('active'),
  Type.Literal('unavailable'),
  Type.Literal('suspended'),
]);
export type WorkspaceDelegationAuthorityStatusApi = Static<typeof WorkspaceDelegationAuthorityStatusSchema>;

export const WorkspaceDelegationAuthoritySchema = Type.Object({
  workspaceId: Type.Union([Text, Type.Null()]),
  status: WorkspaceDelegationAuthorityStatusSchema,
  epoch: Type.Integer({ minimum: 0 }),
  coordinationRevision: Type.Integer({ minimum: 0 }),
  eligibleWorkspaceIds: Strings,
  reviewToken: Optional(Text),
});
export type WorkspaceDelegationAuthorityApi = Static<typeof WorkspaceDelegationAuthoritySchema>;

const Count = Type.Integer({ minimum: 0 });
const ProgressWindow = Type.Object({ completedTasks: Count, verifiedRoutineCredits: Count });
const AssistantActionRefSchema = Type.Union([
  Type.Object({
    kind: Type.Union([Type.Literal('approval'), Type.Literal('user_feedback'), Type.Literal('blocker')]),
    sessionId: Text,
    id: Text,
    expectedRevision: Count,
    title: Text,
    /** Short facts the requester labelled, such as a destination. Display only; the opened request is authoritative. */
    details: Optional(Type.Array(Type.Object({ label: Text, value: Text }), { maxItems: 2 })),
    canResolve: Flag,
  }),
  Type.Object({ kind: Type.Literal('delegation'), sessionId: Text, taskId: Text }),
  Type.Object({ kind: Type.Literal('measurement_unavailable'), positionId: Text, count: Count }),
]);
export type AssistantActionRef = Static<typeof AssistantActionRefSchema>;
const AssistantProgressSchema = Type.Object({
  asOf: Type.Number(),
  timeZone: Text,
  coverage: Type.Union([Type.Literal('complete'), Type.Literal('partial'), Type.Literal('unavailable')]),
  today: ProgressWindow,
  thisWeek: ProgressWindow,
  outstanding: Type.Object({
    inProgress: Count,
    awaitingReturn: Count,
    overdue: Count,
    actionableBlockers: Count,
    delegationSummaries: Type.Array(Type.Object({ taskId: Text, state: Text, title: Text })),
    actionRefs: Type.Array(AssistantActionRefSchema),
  }),
});
export type AssistantProgress = Static<typeof AssistantProgressSchema>;

export const WorkspaceCoordinationSchema = Type.Object({
  revision: Type.Integer({ minimum: 0 }),
  homeSeat: CoordinatorSeat,
  workspaces: Type.Array(
    Type.Object({
      id: Text,
      name: Optional(Text),
      kind: Optional(Type.Literal('session')),
      available: Flag,
      seat: CoordinatorSeat,
      /** Positions in this workspace. A holder the viewer may not see is reported as filled, without its session. */
      positions: Optional(
        Type.Array(
          Type.Object({
            id: Text,
            title: Text,
            filled: Flag,
            holderSessionId: Optional(Text),
            progress: Optional(AssistantProgressSchema),
            /** A lead speaks for its workspace. Absent on older hosts, which send no reporting lines. */
            role: Optional(Type.Union([Type.Literal('lead'), Type.Literal('member')])),
            /** The position this one explicitly reports to. Absent means the workspace structure applies. */
            reportsTo: Optional(Text),
            /** It has an explicit supervisor that this viewer may not see. */
            supervisorHidden: Optional(Flag),
            /** The line is paused, so its work goes straight to the owner. */
            lineSuspended: Optional(Flag),
            /** Positions that report to this one directly. */
            team: Type.Integer({ minimum: 0 }),
            /** For the host owner only. Absent when it has no objective, or its numbers cannot be read. */
            result: Optional(
              Type.Object({
                health: Type.Union([
                  Type.Literal('blocked'),
                  Type.Literal('falling'),
                  Type.Literal('unknown'),
                  Type.Literal('steady'),
                ]),
                objective: Optional(
                  Type.Object({
                    measure: Text,
                    unit: Text,
                    target: Type.Number(),
                    /** Absent while unknown, never zero. */
                    value: Optional(Type.Number()),
                  }),
                ),
                more: Optional(Type.Integer({ minimum: 1 })),
                measurementUnavailable: Optional(Count),
              }),
            ),
          }),
        ),
      ),
      reporting: Type.Object({
        status: Type.Union([
          Type.Literal('approved'),
          Type.Literal('suspended'),
          Type.Literal('implicit-home'),
          Type.Literal('sandboxed'),
          Type.Literal('unavailable'),
        ]),
        coordinatorWorkspaceId: Optional(Text),
      }),
      declarationError: Optional(Text),
      decisionBoundary: Optional(Text),
      decisionBoundaryRevision: Optional(Type.Integer({ minimum: 0 })),
      decisionBoundaryAuthor: Optional(WorkspaceDecisionBoundaryAuthorSchema),
      decisionBoundaryToken: Optional(Text),
      delegationAuthority: Optional(WorkspaceDelegationAuthoritySchema),
      isDelegationAuthorityNominee: Optional(Flag),
    }),
  ),
  reviews: Type.Array(WorkspaceCoordinationReviewSchema),
});
export type WorkspaceCoordination = Static<typeof WorkspaceCoordinationSchema>;
export const WORKSPACE_COORDINATION_REVISION = 'host:workspace-coordination';

const ProfileOrganizationUpstreamSchema = Type.Object({
  status: Type.Union([
    Type.Literal('approved'),
    Type.Literal('suspended'),
    Type.Literal('implicit-home'),
    Type.Literal('sandboxed'),
    Type.Literal('unavailable'),
    Type.Literal('workspace-coordinator'),
    Type.Literal('none'),
  ]),
  workspaceId: Optional(Text),
  workspaceName: Optional(Text),
  sessionId: Optional(Text),
  sessionName: Optional(Text),
  /** True when the upstream seat occupant is a host-confirmed bot; false when an ordinary coordinator session. */
  bot: Optional(Flag),
});

const ProfileOrganizationAssistantSchema = Type.Object({
  progress: Optional(AssistantProgressSchema),
  sessionId: Text,
  name: Text,
  state: Type.Union([Type.Literal('live'), Type.Literal('dormant')]),
  coordinator: Flag,
  reporting: ProfileOrganizationUpstreamSchema,
  coordinates: Type.Array(
    Type.Object({
      workspaceId: Text,
      workspaceName: Optional(Text),
      sessionId: Optional(Text),
      sessionName: Optional(Text),
      bot: Optional(Flag),
    }),
  ),
});

export const ProfileOrganizationSchema = Type.Object({
  revision: Type.Integer({ minimum: 0 }),
  profile: Type.Object({
    name: Text,
    origin: Type.Union([Type.Literal('personal'), Type.Literal('repository'), Type.Literal('plugin')]),
    sourceId: Text,
  }),
  scope: Type.Union([Type.Literal('host'), Type.Literal('workspace')]),
  workspaceId: Optional(Text),
  coverage: Type.Union([Type.Literal('complete'), Type.Literal('partial')]),
  /** State-neutral count of authorized bots omitted because they lack full applied profile source identity. */
  unattributedBots: Type.Integer({ minimum: 0 }),
  workspaces: Type.Array(
    Type.Object({
      workspaceId: Text,
      workspaceName: Optional(Text),
      kind: Optional(Type.Literal('session')),
      available: Flag,
      bots: Type.Array(ProfileOrganizationAssistantSchema),
    }),
  ),
});
export type ProfileOrganizationView = Static<typeof ProfileOrganizationSchema>;

export const SavedSession = Type.Object({
  id: Text,
  name: Optional(Text),
  firstMessage: Text,
  createdAt: Text,
  updatedAt: Text,
});
export const query = (
  name: string,
  schema: TSchema = Text,
  required = false,
): NonNullable<PoHttpContract['parameters']>[number] => ({ name, in: 'query', required, schema });
export const body = (schema: TSchema): NonNullable<PoHttpContract['body']> => ({
  contentType: 'application/json',
  required: true,
  schema,
});
export const host = (
  id: string,
  path: string,
  method: PoHttpContract['method'],
  result: TSchema,
  extra: Partial<PoHttpContract> = {},
): PoHttpContract => ({
  id,
  path,
  method,
  scope: 'host',
  authentication: 'owner',
  description: id,
  responses: jsonApiResponses(result),
  ...extra,
});
